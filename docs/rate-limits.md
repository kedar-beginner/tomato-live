# Request budgets

The single API process uses a separate token bucket for each protected
operation. Each starts full, refills continuously and permits bursts up to
its capacity. These are deployment choices for the evaluation workload.

| POST path | Identity | Burst | Refill per minute |
| --- | --- | ---: | ---: |
| /api/riders/:id/location | Verified rider | 30 | 30 |
| /api/orders | Verified customer | 400 | 400 |
| /api/support/ask | Verified customer | 30 | 30 |
| /api/eval/actors | Shared evaluation budget | 6000 | 6000 |

Authenticated attempts cost one token after role and rider ownership checks,
including validation failures and idempotent retries. A validated evaluation
batch costs the number of actors requested, with a minimum of ten tokens.
One batch of 100 riders, 10 restaurants and 300 customers costs 410.
No IP or forwarding header is used. An exhausted shared evaluation budget
can temporarily delay another caller. The hook stays disabled unless enabled
for evaluation.

HTTP 429 includes error.code RATE_LIMITED, an error message, a request ID,
Cache-Control no-store and Retry-After in whole seconds. Wait that long before
retrying and reuse the original Idempotency-Key on order creation. Denied
requests consume no tokens and never enter the database or call the AI provider.
Other endpoints including payments, offer acceptance, tracking and health
are outside these budgets.

Time comes from a monotonic clock. Balance checks and debits execute
synchronously. Each operation stores up to 50,000 keys, reclaims fully
refilled idle buckets on access and temporarily rejects new keys if full.
Balances reset on restart. Multiple API replicas would need shared atomic
accounting to enforce a single global limit.

## Verify against an evaluation deployment

Run from the repository with the updated API running.

```bash
node scripts/check-rate-limit.mjs http://127.0.0.1:8080
```

This creates two synthetic riders. It sends 40 concurrent pings as one
rider, checks the 429 response and verifies the second rider can still ping.
It waits for the indicated retry delay and verifies the first rider recovers.
Run separately from dispatch benchmarks and allow 65 seconds for test
riders to go offline.
