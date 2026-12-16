import { Queue, Worker } from "bullmq";
import Redis from "ioredis";
import prisma from "./prisma.js";
import redis from "./redis.js"; // Reuse primary non-blocking client for queue producer
import { emailQueue } from "./emailQueue.js";
import { soldOutEvents } from "./l1Cache.js";

const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";

const redisOptions = {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  family: 4,
  connectTimeout: 20000,
};

// Producer Queue always loads (used by API routes to enqueue jobs)
export const ticketQueue = new Queue("flash-ticket-persistence", {
  connection: redis,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: "exponential",
      delay: 1000,
    },
    removeOnComplete: true,
    removeOnFail: 100, // Retains the last 100 exhausted jobs in BullMQ's failed set (DLQ)
  },
});

// Only initialize the blocking Redis socket and Worker when RUN_WORKER !== "false"
export let ticketWorker = null;

if (process.env.RUN_WORKER === "true") {
  const workerRedis = new Redis(redisUrl, redisOptions);
  workerRedis.on("error", (err) =>
    console.error("[BULLMQ WORKER REDIS ERROR]", err.message)
  );

  ticketWorker = new Worker(
    "flash-ticket-persistence",
    async (job) => {
      const { eventId, customerId, userEmail } = job.data;
      const parsedEventId = Number(eventId);
      const parsedCustomerId = Number(customerId);

      // 1. Transactionally decrement seats (with > 0 guard) and create the ticket record
      const savedEvent = await prisma.$transaction(
        async (tx) => {
          const decremented = await tx.event.updateMany({
            where: {
              id: parsedEventId,
              availSeats: { gt: 0 },
            },
            data: { availSeats: { decrement: 1 } },
          });

          if (decremented.count === 0) {
            throw new Error(
              `MySQL invariant violation: No seats available for event ${parsedEventId}`
            );
          }

          const eventDetails = await tx.event.findUnique({
            where: { id: parsedEventId },
            select: { name: true, price: true },
          });

          await tx.ticket.create({
            data: {
              name: eventDetails.name,
              price: eventDetails.price,
              customerId: parsedCustomerId,
              eventId: parsedEventId,
            },
          });

          return eventDetails;
        },
        {
          maxWait: 10000,
          timeout: 20000,
        }
      );

      if (process.env.NODE_ENV !== "production") {
        console.log(
          `[WORKER] Successfully persisted ticket for ${userEmail} (Event: ${parsedEventId})`
        );
      }

    // 2. Dispatch asynchronous confirmation email (deduplicated per ticket job)
      try {
        await emailQueue.add(
          "booking-confirmation",
          {
            email: userEmail,
            eventName: savedEvent.name,
          },
          {
            jobId: `confirm-email-${String(job.id).replace(/:/g, "_")}`,
          }
        );
      } catch (emailErr) {
        console.error(
          `[EMAIL QUEUE ERROR] Could not dispatch email for ${userEmail}:`,
          emailErr.message
        );
      }
    },
    {
      connection: workerRedis,
      concurrency: 1,        // Sequential writes eliminate MySQL row-lock deadlocks
      lockDuration: 60000,   // Prevents lock expiry over remote network latency
      stalledInterval: 60000,
      drainDelay: 30,        // Saves Upstash free-tier Redis commands when queue is idle
    }
  );

  // Dead-Letter Reconciliation: restores Redis & L1 seat state only when all retries are exhausted
  ticketWorker.on("failed", async (job, err) => {
    if (!job) return;

    const maxAttempts = job.opts?.attempts || 1;
    const isDeadLetter = job.attemptsMade >= maxAttempts;

    if (!isDeadLetter) {
      console.warn(
        `[WORKER RETRY ${job.attemptsMade}/${maxAttempts}] Job ${job.id} failed (${err.message}). Retrying...`
      );
      return;
    }

    const { eventId, customerId, idempotencyKey } = job.data;
    const parsedEventId = Number(eventId);

    try {
      // Atomic lock guarantees we never refund a seat twice for the same dead-letter job
      const refundLock = await redis.set(
        `dlq:refunded:${job.id}`,
        "1",
        "NX",
        "EX",
        604800 // 7 days
      );

      if (refundLock === "OK") {
        const restoredSeats = await redis.incr(
          `event:${parsedEventId}:availSeats`
        );
        soldOutEvents.delete(parsedEventId);

        // Clear cached 202 idempotency response so the customer can cleanly retry
        if (idempotencyKey && customerId) {
          await redis.del(`idemp:${customerId}:${idempotencyKey}`);
        }

        console.error(
          `[DLQ RECONCILED] Job ${job.id} exhausted ${maxAttempts} attempts and moved to DLQ. ` +
            `Restored 1 seat for event:${parsedEventId} (availSeats=${restoredSeats}). Reason: ${err.message}`
        );
      }
    } catch (reconcileErr) {
      console.error(
        `[DLQ CRITICAL] Failed to compensate seat for dead-letter job ${job.id}:`,
        reconcileErr.message
      );
    }
  });

  ticketWorker.on("error", (err) => {
    console.error("[BULLMQ WORKER ERROR]", err.message);
  });
}