# ⚡ Flash Ticket Engine

A high-concurrency event ticketing backend built with **Node.js, Express, MySQL (Prisma), Redis (Lua), and BullMQ**. Engineered to prevent overselling, absorb flash-sale traffic spikes, and maintain inventory consistency under heavy concurrent load without exhausting relational database connection pools.

---

## 🏗️ System Architecture

```text
Incoming POST /api/tickets (with optional Idempotency-Key)
       │
       ▼
┌──────────────────────────────────────────────────────────┐
│ 1. Idempotency Guard (Redis SET EX NX)                   │
│    └─ Replays cached 202 response on client retries      │
└──────────────────────────┬───────────────────────────────┘
                           ▼
┌──────────────────────────────────────────────────────────┐
│ 2. Tier 1: L1 In-Process Sold-Out Gate (Node.js Set)     │
│    └─ Rejects sold-out events in <0.05ms (0 network I/O) │
└──────────────────────────┬───────────────────────────────┘
                           ▼
┌──────────────────────────────────────────────────────────┐
│ 3. Tier 2: L2 Atomic Redis Lua Script (EVALSHA)          │
│    └─ Single-threaded check-and-decrement in Redis RAM   │
└──────────────────────────┬───────────────────────────────┘
                           ▼
┌──────────────────────────────────────────────────────────┐
│ 4. Tier 3: Async BullMQ Persistence + DLQ Reconciliation │
│    ├─ Immediately returns HTTP 202 Accepted to client    │
│    ├─ Worker commits MySQL ACID transaction sequentially │
│    └─ Terminal DLQ failure restores Redis + L1 inventory │
└──────────────────────────────────────────────────────────┘
```

### Key Engineering Decisions
* **Zero-Overselling Guarantee:** Inventory validation and decrementing execute inside an atomic **Redis Lua script** (`EVALSHA`), eliminating read-then-write race conditions across concurrent requests.
* **L1 Negative Caching:** Once Redis reports `0` remaining seats, the event ID is latched in an in-memory Node.js `Set`, rejecting subsequent bursts with `409 Conflict` without network round-trips.
* **Retry-Safe `Idempotency-Key` Middleware:** User-scoped Redis locks (`SET EX NX`) prevent duplicate seat deductions on client network retries and return `X-Idempotent-Replay: true`.
* **Dead-Letter Queue (DLQ) Reconciliation:** If a BullMQ persistence job exhausts its exponential-backoff retries, a terminal `failed` listener atomically refunds the Redis seat counter, re-opens the L1 gate, and clears the user's idempotency lock so inventory never leaks.
* **Single-Flight Read Caching:** `GET /api/events` deduplicates concurrent cache misses in memory (preventing cache stampedes), applies randomized TTL jitter (`60–74s`), and fails open to MySQL if Redis is unreachable.

---

## 📊 Load Test Benchmark (`k6`)

Tested against the live cloud deployment (**0.1 vCPU container** + remote MySQL & Redis) under a **5,000-request flash-sale burst across 200 concurrent Virtual Users**:

| Metric | Result |
| :--- | :--- |
| **Total Requests (`iterations`)** | `5,000` |
| **Concurrency (`VUs`)** | `200` |
| **Throughput** | **`215.24 req/s`** |
| **Checks Succeeded (`202` / `409`)** | **`100.00%` (5,000 / 5,000)** |
| **HTTP Failure Rate** | **`0.00%`** |
| **Median Latency (`p50`)** | `681.10 ms` |
| **95th Percentile Latency (`p95`)** | `1.63 s` |
| **Inventory Integrity (`500` seeded seats)** | **Exactly `500` tickets persisted (`0` oversold)** |

---

## 🔌 API Endpoints

### Auth
* `POST /api/auth/register` — Register a `CUSTOMER` or `ORGANIZER` account.
* `POST /api/auth/login` — Authenticate and receive a signed JWT.

### Events
* `POST /api/events` — **[ORGANIZER]** Create an event in MySQL, eagerly seed `event:<id>:availSeats` in Redis, and invalidate the listing cache.
* `GET /api/events` — **[AUTH]** Fetch all events with Single-Flight Cache-Aside and fail-open MySQL fallback.
* `GET /api/events/:id` — **[AUTH]** Retrieve single event details.
* `PATCH /api/events/:id` — **[ORGANIZER]** Update event metadata or seat allocation, sync Redis inventory, re-open L1 gate if seats increase, and queue async email notifications.

### Tickets
* `POST /api/memoryTickets` — **[CUSTOMER]** High-concurrency booking endpoint (`Idempotency-Key` supported $\rightarrow$ L1 Gate $\rightarrow$ Redis Lua $\rightarrow$ `202 Accepted` $\rightarrow$ BullMQ MySQL Worker).

---

## 🚀 Local Setup

```bash
# 1. Clone repository & install dependencies
git clone [https://github.com/](https://github.com/)<Jahnvi1703>/flash-ticket-engine.git
cd flash-ticket-engine
npm install

# 2. Configure environment variables (.env)
PORT=5000
NODE_ENV=development
DATABASE_URL="mysql://<user>:<password>@<host>:<port>/<db>"
REDIS_URL="redis://<user>:<password>@<host>:<port>"
JWT_SECRET="your-secret-key"
RESEND_API_KEY="re_xxxxxxxxx"

# 3. Sync Prisma schema & start server
npx prisma db push
npx prisma generate
npm run dev
```

