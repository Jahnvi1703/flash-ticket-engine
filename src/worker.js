import http from "http";
import { ticketWorker } from "./lib/bullQueue.js";
import { emailWorker } from "./lib/emailQueue.js";

const PORT = process.env.PORT || 4000;

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        status: "ok",
        service: "flash-ticket-worker",
        ticketWorkerRunning: Boolean(ticketWorker),
        emailWorkerRunning: Boolean(emailWorker),
      })
    );
  }

  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("BullMQ Ticket & Email Workers Active");
});

server.listen(PORT, () => {
  console.log(`[WORKER SERVICE] Health server listening on port ${PORT}`);
});

// Graceful shutdown so Render deploys don't interrupt active DB writes or email sends
const shutdown = async () => {
  console.log("[WORKER SERVICE] Shutting down gracefully...");
  await Promise.all([
    ticketWorker ? ticketWorker.close() : Promise.resolve(),
    emailWorker ? emailWorker.close() : Promise.resolve(),
  ]);
  server.close(() => process.exit(0));
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);