# Tomato Live architecture

[Run the demo](README.md#run-locally) · [Database schema](migrations/001_core.sql) · [Benchmark evidence](docs/benchmark-results.md)

The API records a restaurant's READY transition and a queue entry in one transaction. A separate worker matches riders. If the worker is down, the order stays queued and the API can still acknowledge the write.

## Deployment and data flow

```mermaid
flowchart TD
    C["Customer"] -->|HTTPS| P["Caddy"]
    O["Restaurant, rider and admin"] -->|HTTPS| P
    P --> A["Fastify API"]
    A -->|JWT and validated writes| DB[("PostgreSQL + PostGIS")]
    W["Dispatch worker"] -->|Claim due jobs and reserve slots| DB
    DB -->|Batched reads| S["SSE tracking in API"]
    S -->|SSE| P
    P -->|Order snapshots| C
    A --> T["Support tools"]
    T -->|Authorized lookup| DB
```

The API and worker run the same application image with separate entry points. The migration container runs before startup. Only the proxy needs public web ports. The host API listens on loopback and Compose keeps PostgreSQL internal.

## Data model

| Relation | Key and responsibility |
| --- | --- |
| `actors` | UUID and role identify a principal. Restaurant geography defines the pickup. |
| `rider_slots` | One row per unit of carrying capacity, keyed by rider and slot number. A role-aware foreign key requires a rider. |
| `positions` | One latest point and timestamp per rider. A GiST index supports geographic filtering. |
| `orders` | Customer, restaurant, destination, total and status. A unique customer/key pair and original JSON body distinguish retries from conflicting requests. |
| `payments` | Unique provider event and unique order. A composite reference checks that the payment matches the order total. |
| `jobs` | One due time and attempt count per queued order. The same row schedules retries and offer expiry. |
| `offers` | Each attempt links an order to an existing rider slot. Only PENDING and ASSIGNED occupy capacity. Historical rows remain queryable. |
| `order_events` | Ordered history of status, payment, offer, assignment and batch decisions. Paired batch events share a batch ID. |

## One order from checkout to delivery

```mermaid
sequenceDiagram
    participant A as API
    participant D as PostgreSQL
    participant W as Worker
    participant R as Rider
    A->>D: Create PLACED order and event
    A->>D: Record verified payment
    A->>D: Restaurant accepts paid order
    A->>D: Commit READY, event and job together
    W->>D: Claim due job and lock order
    W->>D: Reserve slot and set expiry in one transaction
    R->>A: Poll offers and accept
    A->>D: Lock, check deadline and freshness
    alt Valid offer
        A->>D: Assign, record event and delete job
        R->>A: Pick up and deliver
        A->>D: Complete offer and release slot
    else Deadline elapsed
        A-->>R: HTTP 409
        W->>D: Expire reservation and rematch when due
    end
```

Payment does not change PLACED. Restaurant acceptance requires a verified payment. A customer who owns the order, its restaurant or an admin can cancel from PLACED or ACCEPTED. An assignment leaves the order READY. Only the assigned rider can move it through PICKED_UP to DELIVERED.

## Three failure cases

### Two workers want the last slot

Four consumer loops claim due jobs with row locks and `SKIP LOCKED`. The nearest-slot query locks a free slot in the same transaction. A worker may skip a nearer locked slot. Two partial unique indexes provide the final check across all processes.

- `one_live_offer_per_order` prevents two simultaneous reservations or assignments for an order.
- `one_live_offer_per_slot` prevents two live orders from consuming the same capacity unit.

A competing commit can invalidate a candidate selected from an earlier statement snapshot. If insertion conflicts, the worker selects again under READ COMMITTED, up to three attempts in that claim. Only a successful insertion emits an offer event. With no offer, the job retries after one second. A disconnect before commit rolls back the reservation and releases the locks.

### Acceptance crosses the deadline

PostgreSQL sets the deadline 30 seconds after offer creation. The worker commits without waiting for a response. The inbox filters elapsed offers even before cleanup. The acceptance handler verifies the rider identity, locks the rider row and locks the order through an offer owned by that rider. The update requires a PENDING offer, an unexpired deadline and a fresh position. The database clock is read after lock contention. A late acceptance returns HTTP 409 and cannot replace a newer assignment. The worker marks the old offer EXPIRED and skips that rider for this order for 60 seconds after expiry.

### Many riders send positions together

At five-second intervals, 100 riders average 20 writes per second. Synchronized pings can still arrive in a burst. An upsert by rider ID keeps one current point and rejects an older statement timestamp after a concurrent write. This measures database arrival order, not device capture time. After 60 seconds of silence, filters exclude a rider without a cleanup sweep. PostGIS filters by pickup radius before ranking candidates by distance, rider ID and slot.

## Trade-offs and operational limits

- **PostgreSQL queue.** An atomic READY write avoids a second broker and a separate publish step. Polling, spatial lookups and writes share database resources. Monitor oldest due job age and database load as traffic grows.
- **Latest position.** Bounded rows per rider simplify lookups. Every movement still updates an indexed point. At higher volume, measure index write cost and database contention before moving positions to a separate store.
- **Tracking.** The API checks subscribed orders in batches every 400 ms and sends changed snapshots to their owners. Reconnection recovers current state. Intermediate GPS pings may be skipped. ETA uses approximate travel distance and speed. [Tracking details](docs/live-tracking.md)
- **Routing.** Batching suggests compatible stops, while surge changes queue order. Neither can increase slot capacity. [Batching](docs/batching.md) · [Surge](docs/surge.md)
- **Support.** Tool selection can misclassify a question. The server binds the authorized order and reports recorded facts. An unknown delay remains unknown. [Support](docs/support.md)
- **Availability.** Durable jobs survive a worker restart. The single host remains a failure point. Rate limits reset on process restart and would need shared accounting across replicas. Readiness checks the database. A full delivery smoke test separately exercises worker progress.

See [original design notes](docs/architecture.md) and [race tests](test/integration/dispatch.test.mjs).
