# Software Requirements Specification

## 1. Overview

Tomato Live is a backend system for food delivery operations
within a single city, designed to support 50,000 orders per day.

The system coordinates order management, payment verification,
delivery partner dispatch, real-time tracking, and AI-assisted
customer support.

## 2. Actors

| Actor | Responsibilities |
|---|---|
| Customer | Create orders, track deliveries and access support |
| Restaurant | Accept orders and update preparation status |
| Rider | Report location, accept offers and complete deliveries |
| Admin | Monitor operations and investigate delivery issues |
| Payment Provider | Send signed payment notifications |

## 3. Functional Requirements

### FR-01 — Authentication and Authorization

- Authenticate application actors using JWT.
- Implement role-based access control.
- Verify resource ownership.
- Validate incoming request data.
- Return consistent error responses.

### FR-02 — Order Management

- Support order creation using an Idempotency-Key header.
- Prevent duplicate orders for identical customer requests
  using the same idempotency key.
- Reject conflicting reuse of an idempotency key.
- Support order retrieval.
- Enforce legal order status transitions.
- Support cancellation according to the defined policy.

### FR-03 — Payment Processing

- Accept signed payment webhook events.
- Verify HMAC-SHA256 signatures against the raw request body.
- Validate event timestamps and payment amounts.
- Reject invalid and replayed payment events.
- Process each successful payment exactly once in business terms.
- Prevent acceptance of unpaid orders.

### FR-04 — Rider Location Management

- Accept rider location updates every five seconds.
- Validate geographical coordinates.
- Maintain the latest rider location.
- Support efficient geographical radius searches.
- Treat riders without valid location updates for 60 seconds
  as offline.

### FR-05 — Asynchronous Dispatch

- Schedule dispatch when an order enters READY.
- Process dispatch through a background worker and durable queue.
- Select the nearest eligible rider within the configured radius.
- Reserve rider capacity when creating an offer.
- Allow 30 seconds for offer acceptance.
- Expire unanswered offers and release reserved capacity.
- Attempt assignment to another eligible rider after expiration.
- Retry pending dispatch when no eligible rider is available.
- Prevent duplicate active assignments.
- Prevent rider capacity violations.

### FR-06 — Real-Time Tracking

- Allow customers to subscribe to their own orders.
- Provide an initial order snapshot.
- Stream rider location and order status changes.
- Calculate and update delivery ETA.
- Handle stale location information.
- Support client reconnection.

### FR-07 — AI Customer Support

- Answer customer questions using authorized order data.
- Retrieve order information through controlled tool calls.
- Explain delivery delays using available evidence.
- Classify operational delay reasons.
- Prevent unsupported order status and ETA claims.
- Provide a deterministic fallback when AI services are unavailable.

### FR-08 — Evaluation Support

- Provide the required evaluation actor generation endpoint.
- Control evaluation functionality through environment configuration.
- Provide rider offer retrieval.
- Preserve the required API contract and response field names.
- Expose OpenAPI documentation at /docs.

## 4. Required API Contract

| Method | Endpoint |
|---|---|
| POST | `/api/orders` |
| POST | `/api/orders/:id/status` |
| GET | `/api/orders/:id` |
| GET | `/api/orders/:id/track` |
| POST | `/api/riders/:id/location` |
| GET | `/api/riders/:id/offers` |
| POST | `/api/riders/:id/offers/:offerId/accept` |
| POST | `/api/eval/actors` |
| POST | `/api/payments/webhook` |
| POST | `/api/support/ask` |
| GET | `/docs` |

## 5. Non-Functional Requirements

### NFR-01 — Performance

- Support the stated workload of 50,000 daily orders.
- Process the evaluation workload of 300 orders and
  100 riders within a two-minute simulation.
- Target p95 dispatch latency below two seconds when
  eligible riders are available.
- Target p95 ordinary API latency below 250 milliseconds
  under the evaluation workload.
- Target p95 tracking propagation below one second after
  receiving a location update.

### NFR-02 — Reliability

- Preserve committed order and payment information.
- Recover unfinished dispatch jobs after worker failures.
- Support safe retries of background operations.
- Maintain correctness during concurrent requests.

### NFR-03 — Security

- Authenticate and authorize protected operations.
- Restrict access to private order information.
- Validate external payment notifications.
- Keep credentials and secrets outside version control.
- Apply appropriate rate limits.

### NFR-04 — Maintainability

- Separate application responsibilities into clear modules.
- Maintain automated tests.
- Provide documented API contracts.
- Maintain reproducible development and deployment environments.

### NFR-05 — Observability

- Provide structured application logs.
- Associate requests with unique identifiers.
- Expose application health information.
- Monitor dispatch latency, failures and queue depth.

## 6. System Invariants

| ID | Invariant |
|---|---|
| INV-01 | An order has at most one active rider assignment. |
| INV-02 | Active deliveries plus reserved slots never exceed rider capacity. |
| INV-03 | An unpaid order cannot transition to ACCEPTED. |
| INV-04 | A customer and idempotency key produce at most one order. |
| INV-05 | An expired offer cannot be accepted. |
| INV-06 | Every order status transition follows the state machine. |
| INV-07 | Customers cannot access another customer's private order data. |
| INV-08 | A payment event cannot produce duplicate payment effects. |
| INV-09 | An order has at most one pending offer at a time. |
| INV-10 | AI responses must not invent order information. |

## 7. Order Lifecycle

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED : Payment verified and restaurant accepts
    ACCEPTED --> READY : Preparation completed
    READY --> PICKED_UP : Assigned rider collects order
    PICKED_UP --> DELIVERED : Delivery completed

    PLACED --> CANCELLED
    ACCEPTED --> CANCELLED

    DELIVERED --> [*]
    CANCELLED --> [*]
```

## 8. Initial Business Rules and Assumptions

The following decisions apply where the competition brief
leaves behaviour unspecified.

- The initial rider search radius is configurable and defaults
  to five kilometres.
- Rider eligibility requires a fresh location and remaining capacity.
- Pending offers reserve rider capacity.
- Payment confirmation enables restaurant acceptance.
- Cancellation is permitted during PLACED and ACCEPTED.
- Monetary amounts are represented using integer minor units.
- Orders awaiting rider availability remain eligible for retry.
- An assigned rider becoming offline is flagged for operational review.
- Conflicting reuse of an idempotency key returns HTTP 409.
- Delivery offer acceptance and physical pickup are separate events.

These assumptions may be revised following additional
contract clarification.

## 9. Additional Features

- Route-aware batching of two compatible deliveries.
- Surge-aware dispatch.
- Rate limiting.
- Automated concurrency integration tests.
- A simulator supporting at least 200 orders and 100 moving riders.

## 10. Acceptance Criteria

The implementation must demonstrate the following outcomes.

- Concurrent duplicate order requests produce one order.
- Invalid order transitions are rejected.
- Unauthorized resource access is rejected.
- Forged and replayed payment events are rejected.
- Offline riders are excluded from new dispatch decisions.
- Expired offers cannot be accepted.
- Concurrent dispatch produces zero duplicate assignments.
- Rider capacity is never exceeded.
- Waiting orders are reconsidered when capacity becomes available.
- Customers receive authorized tracking updates and ETA information.
- AI support answers are grounded in verified order data.
- The deployed API satisfies the required evaluation contract.