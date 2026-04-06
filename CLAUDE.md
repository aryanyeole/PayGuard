# PayGuard — Claude Code Project Context

## What This Project Is

PayGuard is a production-grade idempotent payment processing API. It demonstrates reliability
patterns used in real financial infrastructure: idempotency keys, atomic state machines, the
Outbox pattern for event consistency, and webhook delivery with retry logic.

This project is being built as a portfolio piece to demonstrate backend engineering skills
relevant to fintech companies (Stripe, Brex, Adyen, Mercury, Rippling, etc.).

---

## Tech Stack

| Layer | Choice |
|---|---|
| Language | TypeScript (Node.js) |
| Framework | Fastify |
| Database | PostgreSQL (primary store, transactional guarantees) |
| Cache / Locks | Redis (idempotency key TTL cache, distributed locking) |
| ORM / Query Builder | Prisma |
| Testing | Vitest + Supertest |
| Containerization | Docker + Docker Compose |
| Frontend Dashboard | React + Vite + TailwindCSS |
| Observability | Pino (structured JSON logging) + Prometheus metrics |
| API Spec | OpenAPI 3.0 (openapi.yaml) |

---

## Project Structure

```
payguard/
├── src/
│   ├── api/              # Fastify route handlers (payments, webhooks, health)
│   ├── services/         # Business logic
│   │   ├── PaymentService.ts
│   │   ├── IdempotencyService.ts
│   │   └── WebhookService.ts
│   ├── db/               # Prisma schema, migrations, repository pattern
│   │   ├── schema.prisma
│   │   └── repositories/
│   ├── workers/          # Background workers
│   │   ├── OutboxWorker.ts       # Polls outbox table, publishes events
│   │   └── WebhookDispatcher.ts  # Sends webhooks with retry/backoff
│   ├── middleware/        # Fastify plugins
│   │   ├── idempotency.ts        # Idempotency-Key header handling
│   │   ├── rateLimiter.ts
│   │   └── auth.ts               # API key auth
│   ├── types/             # Shared TypeScript interfaces and enums
│   └── config.ts          # Env-based config (zod-validated)
├── tests/
│   ├── unit/
│   ├── integration/
│   └── chaos/             # Concurrent duplicate requests, fault injection tests
├── infra/
│   ├── docker-compose.yml
│   ├── docker-compose.test.yml
│   └── prometheus/
│       └── prometheus.yml
├── dashboard/             # React frontend (separate Vite app)
│   └── src/
├── docs/
│   ├── architecture.md
│   └── openapi.yaml
├── CLAUDE.md              # This file
├── .env.example
└── README.md
```

---

## Core Domain Concepts

### Payment Lifecycle States
```
PENDING → PROCESSING → COMPLETED
                    → FAILED
COMPLETED → REFUNDED
```
State transitions are validated — illegal transitions must throw, never silently pass.

### Idempotency Key Behavior
- Header: `Idempotency-Key: <uuid>`
- On first request: execute, store `(key, request_hash, response, status)` in Redis with 24h TTL
- On replay with same key + same body hash: return stored response, HTTP 200, no re-execution
- On replay with same key + DIFFERENT body: return HTTP 422 Unprocessable Entity
- Concurrent duplicates: use Redis SETNX / distributed lock so only one request executes

### Outbox Pattern
When a payment state changes, write the event into an `outbox` table in the SAME database
transaction as the payment update. A separate OutboxWorker polls this table and publishes
events. This guarantees at-least-once delivery even if the process crashes mid-operation.
Never publish events directly in the payment transaction — that is the bug this pattern solves.

### Webhook Delivery
- Webhooks are registered per merchant (URL + secret for HMAC signing)
- Events trigger webhook jobs written to a `webhook_deliveries` table
- WebhookDispatcher sends with exponential backoff + jitter (max 5 retries)
- Failed deliveries after max retries move to `status: DEAD_LETTER`
- Payloads are signed: `X-PayGuard-Signature: sha256=<hmac>`

---

## Key Conventions

### Code Style
- TypeScript strict mode is ON — no `any`, no implicit returns
- All async functions return typed Promises
- Repository pattern for all DB access — no raw Prisma calls in services
- Services are pure business logic — no HTTP request/response objects inside them
- Errors use a custom `AppError` class with `statusCode`, `code`, `message`

### Database
- All migrations via Prisma migrate — never edit DB schema manually
- Use `$transaction` for any operation touching multiple tables
- Indexes: always index foreign keys and any field used in WHERE clauses
- The `outbox` table is append-only — never UPDATE or DELETE rows, only mark as `processed`

### Testing
- Unit tests: test services in isolation with mocked repositories
- Integration tests: spin up real Postgres + Redis via Docker, test full HTTP round-trips
- Chaos tests: fire concurrent duplicate requests and assert exactly one payment is created;
  simulate DB failure mid-transaction and assert outbox consistency

### Environment Variables
All config is validated at startup via Zod in `src/config.ts`. App refuses to start if
required env vars are missing. See `.env.example` for all required variables.

---

## What We Have NOT Built Yet (Roadmap)

- [ ] Database schema + Prisma setup
- [ ] Idempotency middleware
- [ ] Payment CRUD API
- [ ] State machine validation
- [ ] Outbox table + OutboxWorker
- [ ] Webhook system
- [ ] Chaos test suite
- [ ] Prometheus metrics endpoint
- [ ] React dashboard
- [ ] OpenAPI spec
- [ ] README (final, polished)

Update this checklist as items are completed.

---

## Running Locally

```bash
# Start all infrastructure
docker compose up -d

# Run migrations
npx prisma migrate dev

# Start API in dev mode
npm run dev

# Run tests
npm test

# Run integration tests (requires Docker)
npm run test:integration
```

---

## Important Decisions Log

**Why Fastify over Express?**
Better TypeScript support, schema-based request validation built in, and higher throughput.
Signals awareness of modern Node.js ecosystem.

**Why Prisma over raw SQL?**
Type-safe queries, migration tooling, and readable schema definition. Raw SQL is used only
where Prisma's query builder is insufficient (e.g. SELECT FOR UPDATE in lock scenarios).

**Why the Outbox pattern?**
The naive approach (DB write + event publish in sequence) loses events on crash. The Outbox
pattern makes event delivery a DB concern, guaranteeing consistency without distributed
transactions. This is the approach used by Debezium, Kafka Connect, and production systems
at scale.

**Why Redis for idempotency keys instead of Postgres?**
Idempotency key lookups are on the hot path of every request. Redis gives sub-millisecond
reads and built-in TTL expiry without a cron job. The authoritative payment record lives
in Postgres — Redis is only the fast-path cache.

Why updateMany with a status guard instead of update?
Prisma's update throws if the row isn't found but has no WHERE on additional fields. updateMany with where: { id, status: expectedStatus } generates a single atomic UPDATE ... WHERE id = $1 AND status = $2. If another request already advanced the state, the update affects 0 rows and returns null — no separate read, no race condition. The service layer treats 0 rows updated as a conflict.

