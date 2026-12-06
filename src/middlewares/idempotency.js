import redis from "../lib/redis.js";

export const idempotencyGuard = async (req, res, next) => {
  const key = req.headers["idempotency-key"];

  // Pass through if no header is provided (keeps existing clients & k6 scripts working)
  if (!key) return next();

  // Scope key per user so users can never collide or inspect another user's response
  const redisKey = `idemp:${req.user.id}:${key}`;

  try {
    const acquired = await redis.set(
      redisKey,
      JSON.stringify({ status: "PROCESSING" }),
      "EX", 86400, "NX"
    );

    if (!acquired) {
      const existingRaw = await redis.get(redisKey);
      if (!existingRaw) return next();

      const existing = JSON.parse(existingRaw);

      if (existing.status === "PROCESSING"){
        return res.status(409).json({
          success: false,
          message: "Duplicate request is currently being processed. Please wait.",
        });
      }

      res.setHeader("X-Idempotent-Replay", "true");
      return res.status(existing.statusCode).json(existing.body);
    }

    // Intercept res.json to cache deterministic outcomes (2xx / 4xx)
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode < 500) {
        redis
          .set(
            redisKey,
            JSON.stringify({ status: "COMPLETED", statusCode: res.statusCode, body }),
            "EX",
            86400
          )
          .catch((err) => console.warn("[IDEMPOTENCY SAVE WARN]", err.message));
      } else {
        // Release lock on 500 errors so the client can safely retry
        redis.del(redisKey).catch(() => {});
      }
      return originalJson(body);
    };

    return next();
  } catch (err) {
    // Fail-open if Redis has a brief blip; Lua script still protects seat count
    console.warn("[IDEMPOTENCY BYPASS]", err.message);
    return next();
  }
};