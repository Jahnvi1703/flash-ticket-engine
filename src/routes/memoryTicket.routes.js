import express from "express";
import { redisConnection } from "../lib/redis.js";
import { ticketQueue } from "../lib/bullQueue.js";
import { requireAuth, restrictTo } from "../middlewares/auth.js";
import { soldOutEvents } from "../lib/l1Cache.js";

const router = express.Router();

const PROFILE_STEPS = process.env.PROFILE_STEPS === "true";
const IDEMPOTENCY_TTL_SECONDS = 86400; // 24 hours
const QUEUED_RESPONSE_BODY = JSON.stringify({
  success: true,
  status: "queued",
});

router.post("/", requireAuth, restrictTo("CUSTOMER"), async (req, res) => {
  const tStart = PROFILE_STEPS ? performance.now() : 0;

  try {
    const { eventId } = req.body;
    const parsedEvnId = Number(eventId);

    if (!parsedEvnId || isNaN(parsedEvnId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid event ID format" });
    }

    const rawIdempKey = req.headers["idempotency-key"];
    const idempotencyKey =
      typeof rawIdempKey === "string" ? rawIdempKey.trim() : "";

    // =========================================================================
    // TIER 1: L1 IN-PROCESS MEMORY GATE (0.01ms - Zero Network Calls)
    // =========================================================================
    if (soldOutEvents.has(parsedEvnId)) {
      if (PROFILE_STEPS) {
        console.log(
          `[L1 HIT] Total: ${(performance.now() - tStart).toFixed(3)}ms`
        );
      }
      return res.status(409).json({ success: false, status: "sold_out" });
    }

    const seatKey = `event:${parsedEvnId}:availSeats`;
    const idempKey = idempotencyKey
      ? `idemp:${req.user.id}:${idempotencyKey}`
      : "";

    // =========================================================================
    // TIER 2: SINGLE ATOMIC REDIS CALL (Idempotency Check + Seat Decrement + Lock)
    // =========================================================================
    const tRedis = PROFILE_STEPS ? performance.now() : 0;
    const [statusCode, cachedPayload] =
      await redisConnection.reserveTicketAtomic(
        seatKey,
        idempKey,
        QUEUED_RESPONSE_BODY,
        IDEMPOTENCY_TTL_SECONDS
      );
    const redisMs = PROFILE_STEPS
      ? (performance.now() - tRedis).toFixed(2)
      : 0;

    // 2 = Idempotent Replay (no seat decremented, no duplicate BullMQ job)
    if (statusCode === 2) {
      res.setHeader("X-Idempotent-Replay", "true");
      res.setHeader("Content-Type", "application/json");
      return res.status(202).send(cachedPayload);
    }

    if (statusCode === -2) {
      return res.status(500).json({
        success: false,
        message: "Event inventory not initialized in memory",
      });
    }

    // 0 = Sold Out -> Latch local L1 gate
    if (statusCode === 0) {
      soldOutEvents.add(parsedEvnId);
      if (PROFILE_STEPS) {
        console.log(
          `[L2 SOLD OUT -> L1 LATCHED] Redis: ${redisMs}ms | Total: ${(
            performance.now() - tStart
          ).toFixed(2)}ms`
        );
      }
      return res.status(409).json({ success: false, status: "sold_out" });
    }

    // =========================================================================
    // TIER 3: BULLMQ ASYNCHRONOUS PERSISTENCE (With Rollback Compensation)
    // =========================================================================
    const tQueue = PROFILE_STEPS ? performance.now() : 0;
    const safeJobId = idempotencyKey
      ? `ticket-${req.user.id}-${idempotencyKey.replace(/:/g, "_")}`
      : undefined;

    try {
      await ticketQueue.add(
        "persist-ticket",
        {
          eventId: parsedEvnId,
          customerId: req.user.id,
          userEmail: req.user.email,
          idempotencyKey: idempotencyKey || undefined,
        },
        safeJobId ? { jobId: safeJobId } : undefined
      );
    } catch (queueErr) {
      // If enqueue fails after Redis reserved the seat, compensate immediately
      await redisConnection.incr(seatKey).catch(() => {});
      if (idempKey) {
        await redisConnection.del(idempKey).catch(() => {});
      }
      soldOutEvents.delete(parsedEvnId);
      throw queueErr;
    }

    const queueMs = PROFILE_STEPS
      ? (performance.now() - tQueue).toFixed(2)
      : 0;

    if (PROFILE_STEPS) {
      console.log(
        `[BOOKING WIN] Redis: ${redisMs}ms | BullMQ: ${queueMs}ms | Total: ${(
          performance.now() - tStart
        ).toFixed(2)}ms`
      );
    }

    res.setHeader("Content-Type", "application/json");
    return res.status(202).send(QUEUED_RESPONSE_BODY);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

export default router;