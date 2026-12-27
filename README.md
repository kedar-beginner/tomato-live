# Tomato Live

[![Tomato Live CI](https://github.com/kedar-beginner/tomato-live/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kedar-beginner/tomato-live/actions/workflows/ci.yml)

**[Interactive API](https://tomato.13.211.237.115.sslip.io/docs)** · [OpenAPI JSON](https://tomato.13.211.237.115.sslip.io/openapi.json) · [Run locally](#run-locally) · [Benchmark report](docs/benchmark-results.md)

Tomato Live matches ready orders to nearby riders, reserves carrying capacity and streams delivery progress to customers. A separate worker handles dispatch. PostgreSQL enforces the two rules that matter when workers race — one live offer per order and one per rider slot.

**300/300 deliveries verified in 105.087 seconds** on a two-vCPU EC2 instance with 100 moving riders. The database recorded a **370.8 ms p95** from READY to first offer. The audit found zero double assignments and zero rider capacity violations.

Built by **Kedar Kisan** for India AI Open 2026, Round 2 · Software Engineer (Backend), Build Track.

## Run locally

Use Linux or WSL2 with Git, Node.js 24, curl and a running Docker Engine with Compose. Leave port 8080 available.

```bash
git clone https://github.com/kedar-beginner/tomato-live.git
cd tomato-live
bash scripts/check-deployment.sh
```

The script builds the image, starts PostGIS, applies migrations and starts the API and worker. It then creates test actors, places an order, signs a mock payment and follows the order through dispatch, rider acceptance, live movement, support and delivery.

Look for **Deployment checks passed** and open [local Swagger UI](http://127.0.0.1:8080/docs). The migration container should exit with code 0. The API, worker and database stay running.

| Try next | What to look for |
| --- | --- |
| `curl -fsS http://127.0.0.1:8080/ready` | Database and PostGIS readiness |
| `node scripts/check-rate-limit.mjs http://127.0.0.1:8080` | One rider receives HTTP 429, a second can still ping, and the first recovers |
| `bash scripts/check-deployment.sh logs` | Recent service logs |
| `bash scripts/check-deployment.sh stop` | Stops the stack and retains the database volume |

To verify a shared pickup and two ordered stops, run this while the stack is running.

```bash
node --env-file="${XDG_CONFIG_HOME:-$HOME/.config}/tomato-live/evaluation.env" \
  scripts/deploy-smoke.mjs http://127.0.0.1:8080 --batch
```

> **Evaluation only.** The helper enables test actor creation and uses a shared mock payment key. Use synthetic data. Keep the generated environment file outside Git. For a private deployment, disable evaluation and use independent credentials. See [deployment](docs/deployment.md) and [EC2 with HTTPS](docs/ec2.md).

## How dispatch works

```mermaid
flowchart LR
    clients["Customer, restaurant and rider"] -->|HTTPS| proxy["Caddy"]
    proxy --> api["Fastify API"]
    api -->|Transactions| db[("PostgreSQL + PostGIS")]
    worker["Dispatch worker"] -->|Claim jobs and reserve slots| db
    db -->|Order and position snapshots| api
    api -->|SSE| proxy
    proxy -->|Live tracking| clients
```

1. **Place and pay.** The customer sends an `Idempotency-Key`. A unique customer/key pair protects retries. The API checks a timestamped HMAC over the original payment body, validates the amount and records payment once. The restaurant can then accept the order.
2. **Queue work.** The restaurant marks the order READY. The transaction writes the status, history and dispatch job together. The API can return while the worker searches for a rider.
3. **Reserve capacity.** Workers use `FOR UPDATE SKIP LOCKED` to claim due work. PostGIS ranks eligible riders by distance from the restaurant within a default 5 km radius. Positions expire after 60 seconds. Pending offers and accepted assignments both occupy slots.
4. **Resolve contention.** If another transaction wins a slot, the worker can reselect within the same claim, up to three attempts total. Partial unique indexes protect both the order and the slot. With no candidate, the job becomes due again in one second.
5. **Accept or expire.** The rider has 30 seconds. Acceptance checks the deadline after acquiring the lock. The job doubles as an expiry timer, so no transaction stays open while the rider decides. An expired offer remains in history and the worker can offer the order again.
6. **Deliver.** Assignment leaves the order READY until pickup. The assigned rider submits PICKED_UP and DELIVERED. Delivery releases the slot and closes the customer stream.

See the [schema](migrations/001_core.sql), [worker](src/worker.ts), [dispatch transaction](src/modules/dispatch.ts) and [acceptance logic](src/modules/offers.ts).

## API walkthrough

Use the [interactive contract](https://tomato.13.211.237.115.sslip.io/docs) for request bodies. In Swagger's **Authorize** dialog, enter the raw JWT for the relevant actor. Use integer minor units for money. The [smoke client](scripts/deploy-smoke.mjs) includes a complete signing example.

| Actor | Request | Purpose |
| --- | --- | --- |
| Evaluator | `POST /api/eval/actors` | Create synthetic customers, restaurants and riders with role-scoped tokens |
| Customer | `POST /api/orders` | Place an order with an idempotency key |
| Payment provider | `POST /api/payments/webhook` | Submit a signed payment event |
| Restaurant or assigned rider | `POST /api/orders/{id}/status` | Advance the order through permitted transitions |
| Rider | `POST /api/riders/{id}/location` | Refresh position every five seconds |
| Rider | `GET /api/riders/{id}/offers` | Read pending, unexpired offers |
| Rider | `POST /api/riders/{id}/offers/{offerId}/accept` | Accept an offer owned by this rider |
| Rider | `GET /api/riders/{id}/batches` | Inspect a shared pickup and suggested stop sequence |
| Customer | `GET /api/orders/{id}/track` | Stream order snapshots over SSE |
| Customer | `POST /api/support/ask` | Ask for tracking or a delay explanation |
| Admin | `GET /api/admin/summary` | Inspect operations across orders |

### Watch an active order

Set `CUSTOMER_TOKEN` and `ORDER_ID` for an order owned by that customer. Open the stream before pickup and send rider pings from another terminal.

```bash
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Accept: text/event-stream" \
  "http://127.0.0.1:8080/api/orders/$ORDER_ID/track"
```

The first message contains the current state. Reconnecting returns a fresh snapshot. Stale GPS data hides both position and ETA. Delivery and cancellation send a final update and close the stream. [Tracking and ETA model](docs/live-tracking.md)

### Decisions beyond nearest-rider matching

- **[Batching](docs/batching.md)** pairs compatible orders after acceptance without holding the first order for a partner. A shared pickup, a maximum 1.5 km drop gap and a detour limit govern pairing.
- **[Surge priority](docs/surge.md)** gives eligible first attempts a one-second ordering advantage when nearby demand exceeds free slots. The same distance and capacity checks still apply.
- **[Customer support](docs/support.md)** uses a local naive Bayes classifier or an optional function-calling provider to choose a tracking or delay tool. The server checks ownership and builds the answer from recorded facts. No external AI key is required for the demo.
- **[Rate limits](docs/rate-limits.md)** separate rider and customer budgets. A throttled client receives HTTP 429 with `Retry-After`.

## Performance and correctness

The design target is 50,000 orders per day in one city. These are short simulations on a Sydney EC2 t3.small with 2 GiB RAM. The load generator used the host's loopback API. The measurements exclude public network latency and do not establish sustained daily capacity.

| Measure | Standard, 10 waves | Surge, 1 wave |
| --- | ---: | ---: |
| Verified deliveries | 300/300 | 20/20 |
| Database READY to first offer, p95 | 370.8 ms | 172.6 ms |
| Database READY to assignment, p95 | 2,715.5 ms | 2,324.2 ms |
| Client READY request to observed offer, p95 | 2,779 ms | 2,374 ms |
| Planned batches | 144 | 10 |
| Surge-prioritized offers | 0 | 20 |
| Peak active orders per rider | 2 | 2 |
| Double assignments / invalid loads / remaining jobs | 0 / 0 / 0 | 0 / 0 / 0 |

The simulated rider polls every 2.5 seconds, so an offer can exist in PostgreSQL well before the rider sees it. See [run IDs and reproduction steps](docs/benchmark-results.md), [simulator assumptions](docs/benchmark.md) and the [SQL audit](scripts/audit-run.sql).

## Verification and limits

Run `npm ci`, `npm run check` and `npm test` for local checks. For integration tests, use a dedicated PostgreSQL/PostGIS database, then run `npm run db:migrate` and `npm run test:integration`. The [CI workflow](.github/workflows/ci.yml) shows the database settings and Docker verification steps.

| Failure scenario | Regression coverage |
| --- | --- |
| Concurrent creation retries or duplicate payment events | [Orders](test/integration/orders.test.mjs) · [Payments](test/integration/payments.test.mjs) |
| A worker disconnects before commit or loses a slot race | [Dispatch](test/integration/dispatch.test.mjs) |
| Acceptance waits on a lock past the deadline | [Offers](test/integration/offers.test.mjs) |
| A rider goes silent or an SSE viewer reconnects | [Locations](test/integration/locations.test.mjs) · [Tracking](test/integration/tracking.test.mjs) |

The evaluation stack runs on one host. A host outage interrupts service. Rate limits are process-local, and ETA estimates use geographic distance and a fixed speed. Running multiple API replicas would require shared rate-limit accounting for a global budget.

[Requirements](docs/requirements.md) · [Architecture](docs/architecture.md) · [Deployment](docs/deployment.md)
