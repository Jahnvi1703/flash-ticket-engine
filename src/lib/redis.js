// src/lib/redis.js
import Redis from "ioredis";

const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";

export const redisConnection = new Redis(redisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
});

redisConnection.on("connect", () => {
  console.log("[REDIS] Connected successfully");
});

redisConnection.on("error", (err) => {
  console.error("[REDIS ERROR]", err.message);
});

// =============================================================================
// UNIFIED ATOMIC SCRIPT: IDEMPOTENCY GUARD + SEAT RESERVATION (EVALSHA)
// =============================================================================
const LUA_RESERVE_TICKET_ATOMIC = `
  local seatKey = KEYS[1]
  local idempKey = KEYS[2]
  local responsePayload = ARGV[1]
  local ttlSeconds = tonumber(ARGV[2])

  -- 1. Replay guard: return cached response immediately if this key already succeeded
  if idempKey and idempKey ~= "" then
    local cached = redis.call("GET", idempKey)
    if cached then
      return {2, cached}
    end
  end

  -- 2. Verify inventory exists and has seats remaining
  local rawSeats = redis.call("GET", seatKey)
  if not rawSeats then
    return {-2, ""} -- Inventory not initialized in Redis
  end

  local seats = tonumber(rawSeats)
  if not seats or seats <= 0 then
    return {0, ""} -- Sold out (do not lock idempKey)
  end

  -- 3. Atomically decrement seat AND store idempotency response in one Redis tick
  redis.call("DECR", seatKey)
  if idempKey and idempKey ~= "" then
    redis.call("SET", idempKey, responsePayload, "EX", ttlSeconds)
  end

  return {1, ""} -- Reserved successfully
`;

// Registers redisConnection.reserveTicketAtomic(seatKey, idempKey, responsePayload, ttlSeconds)
redisConnection.defineCommand("reserveTicketAtomic", {
  numberOfKeys: 2,
  lua: LUA_RESERVE_TICKET_ATOMIC,
});

export default redisConnection;