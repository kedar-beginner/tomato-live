# System Architecture

## 1. Overview

Tomato Live uses a modular monolithic architecture with an
independently running asynchronous dispatch worker.

The HTTP API and background workers share a TypeScript
codebase and a PostgreSQL database.

The architecture prioritizes transactional correctness,
reliable dispatch, low-latency tracking and operational simplicity.

## 2. Capacity Estimation

| Metric | Estimated workload |
|---|---:|
| Orders per day | 50,000 |
| Average order creation rate | 0.58 orders/sec |
| Evaluation order volume | 300 orders in 120 seconds |
| Evaluation rider count | 100 |
| Evaluation location writes | 20 writes/sec |
| Location writes for 1,000 online riders | 200 writes/sec |
| Location writes for 5,000 online riders | 1,000 writes/sec |
| Simultaneous capacity for 100 riders at capacity 2 | 200 orders |

These figures are workload estimates. Performance characteristics
will be validated through integration tests and load simulations.

## 3. Architecture Diagram

```mermaid
flowchart TB
    C[Customer] --> API
    R[Restaurant] --> API
    D[Rider] --> API
    A[Admin] --> API

    subgraph Application[API Process]
        API[Fastify HTTP Server]
        AUTH[Authentication and Authorization]
        ORD[Order Module]
        PAY[Payment Module]
        LOC[Location Module]
        SSE[Tracking Gateway]
        AI[AI Support Module]

        API --> AUTH
        AUTH --> ORD
        AUTH --> LOC
        AUTH --> SSE
        AUTH --> AI
        API --> PAY
    end

    P[Payment Provider] --> PAY

    subgraph Database[PostgreSQL and PostGIS]
        DATA[(Business Data)]
        GEO[(Rider Locations)]
        QUEUE[(Dispatch Jobs)]
        EVENTS[(Order Events)]
    end

    ORD --> DATA
    ORD --> QUEUE
    PAY --> DATA
    LOC --> GEO

    subgraph Workers[Background Processing]
        WORKER[Dispatch Workers]
        MATCH[Rider Matching]
        RESERVE[Capacity Reservation]

        WORKER --> MATCH
        MATCH --> RESERVE
    end

    QUEUE --> WORKER
    MATCH --> GEO
    RESERVE --> DATA
    WORKER --> EVENTS

    GEO --> SSE
    EVENTS --> SSE
    SSE --> C

    AI --> DATA
    AI --> EVENTS
    AI --> LLM[LLM Provider]
```

## 4. Technology Stack

| Component | Technology |
|---|---|
| Language | TypeScript |
| Runtime | Node.js |
| HTTP framework | Fastify |
| Primary database | PostgreSQL |
| Geospatial storage | PostGIS |
| Database driver | pg |
| Job queue | PostgreSQL-backed durable queue |
| Authentication | JWT |
| Validation | JSON Schema |
| Live tracking | Server-Sent Events |
| Cross-process notifications | PostgreSQL LISTEN/NOTIFY |
| Documentation | OpenAPI and Swagger UI |
| Logging | Pino |
| Testing | Node.js test runner |
| Load testing | k6 |
| Containerization | Docker |
| Continuous integration | GitHub Actions |

## 5. Component Responsibilities

### 5.1 Authentication

- Authenticate application actors.
- Enforce role-based permissions.
- Verify resource ownership.

### 5.2 Order Management

- Create orders idempotently.
- Validate lifecycle transitions.
- Schedule dispatch atomically with READY transitions.
- Maintain order history.

### 5.3 Payment Processing

- Verify webhook signatures against the raw request body.
- Validate timestamps and payment amounts.
- Prevent duplicate payment effects.
- Record successful payments.

### 5.4 Rider and Location Management

- Maintain rider capacity and delivery slots.
- Ingest geographical coordinates.
- Maintain the latest rider location.
- Exclude stale riders from dispatch.
- Execute spatial proximity queries.

### 5.5 Dispatch

- Claim scheduled dispatch jobs.
- Identify the nearest eligible rider.
- Reserve available rider capacity.
- Create time-limited delivery offers.
- Handle expired offers and reassignment.
- Retry dispatch when capacity becomes available.

### 5.6 Tracking

- Authenticate tracking subscriptions.
- Send initial order snapshots.
- Stream committed location and status updates.
- Calculate delivery estimates.
- Handle reconnections and stale location data.

### 5.7 AI Support

- Retrieve authorized order data through controlled tools.
- Generate grounded customer responses.
- Classify delivery delays using available evidence.
- Provide deterministic fallback responses.

## 6. Asynchronous Dispatch Workflow

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant A as Order API
    participant DB as PostgreSQL
    participant W as Worker
    participant D as Rider

    R->>A: Mark order READY
    A->>DB: Begin transaction
    A->>DB: Update order status
    A->>DB: Insert dispatch job
    A->>DB: Commit transaction
    A-->>R: Order updated

    W->>DB: Claim scheduled job
    W->>DB: Find eligible riders
    W->>DB: Reserve slot and create offer
    W->>DB: Schedule expiration check

    D->>A: Retrieve pending offers
    A-->>D: Return available offers
    D->>A: Accept offer
    A->>DB: Validate and confirm assignment
    A-->>D: Assignment confirmed
```

Dispatch is never executed inside the restaurant's HTTP request.

## 7. Concurrency and Consistency

The initial transaction isolation level is Read Committed,
combined with explicit locking and database constraints.

### 7.1 Order Idempotency

A unique constraint on the customer identifier and idempotency
key prevents duplicate order creation.

Conflicting reuse of a key is rejected.

### 7.2 Rider Capacity

Each rider has a fixed number of delivery slots corresponding
to their configured capacity.

Pending offers reserve slots. Accepted offers retain their slots
until delivery completion or authorized release.

Foreign keys ensure that offers reference valid rider slots.

Partial unique indexes enforce:

- At most one active offer or assignment per order.
- At most one active offer or assignment per rider slot.

### 7.3 Concurrent Workers

Workers claim eligible work using transactional row-level
locking with FOR UPDATE SKIP LOCKED.

Order and capacity reservation operations use consistent
locking rules to prevent conflicting assignments.

Transactions remain short and avoid external network calls
while holding database locks.

### 7.4 Offer Expiration

Offers remain valid for 30 seconds.

Workers schedule expiration checks through persistent job
timestamps rather than waiting synchronously for acceptance.

The acceptance transaction independently checks the database
wall clock after acquiring the required locks.

### 7.5 Payment Deduplication

Unique provider event identifiers and order-level payment
constraints prevent duplicate payment effects.

## 8. Reliability and Failure Recovery

| Failure | Recovery strategy |
|---|---|
| API failure during READY transition | Roll back incomplete transaction |
| API failure after successful commit | Persisted dispatch job remains available |
| Worker failure during processing | Roll back incomplete work and reclaim job |
| Duplicate job execution | Idempotent operations and database constraints |
| Rider ignores an offer | Expire offer and release reserved capacity |
| No available rider | Schedule another dispatch attempt |
| Delayed expiration worker | Validate expiration independently during acceptance |
| Rider stops sending locations | Exclude from new dispatch decisions |
| Tracking connection interrupted | Reconnect and retrieve current snapshot |
| AI provider unavailable | Return verified data through a deterministic fallback |

The system targets at-least-once job processing with
idempotent business effects.

## 9. Real-Time Communication

Customer tracking uses Server-Sent Events through:

`GET /api/orders/:id/track`

The gateway delivers an initial snapshot followed by
location, status and ETA updates.

PostgreSQL LISTEN/NOTIFY provides cross-process change
notifications. Persistent database records remain the
authoritative source for reconnects and recovery.

## 10. Architecture Decisions

### ADR-001 — Modular Monolith

A modular monolith supports clear business boundaries,
shared transactions and a manageable deployment footprint.

The dispatch worker runs independently to allow separate
scaling and recovery.

### ADR-002 — PostgreSQL

PostgreSQL provides relational integrity, transactions,
row-level locking, partial unique indexes and durable storage.

### ADR-003 — PostGIS

PostGIS supports indexed geographical searches and allows
rider proximity queries to be combined with transactional
availability data.

### ADR-004 — PostgreSQL-Backed Queue

A database-backed queue allows order updates and dispatch
job creation to commit atomically.

This avoids a separate database-to-message-broker handoff
during the initial implementation.

### ADR-005 — Server-Sent Events

Customer tracking primarily requires server-to-client updates.
SSE provides a straightforward HTTP-based streaming mechanism
for this communication pattern.

## 11. Scalability Strategy

- Scale API processes independently of dispatch workers.
- Add dispatch workers as queue latency increases.
- Maintain indexed geographical searches.
- Retain one current location record per rider.
- Monitor database connections and query execution times.
- Measure queue depth and dispatch latency.
- Evaluate Redis GEO if location workloads become a bottleneck.
- Introduce a dedicated message broker when operational
  requirements justify additional infrastructure.

## 12. Validation Strategy

The architecture will be validated through:

- Unit tests for business rules.
- Integration tests against PostgreSQL and PostGIS.
- Concurrent order creation tests.
- Concurrent rider reservation tests.
- Offer expiration and acceptance race tests.
- Worker failure recovery tests.
- Payment replay tests.
- Moving-rider simulations.
- End-to-end tracking tests.
- Deployed API load tests.