# Surge-aware dispatch

When nearby supply is scarce, the worker changes which due order gets the
next opportunity to reserve a rider. It always uses the usual nearest-slot
query for that order. Pricing and rider capacity stay unchanged.

## Decision and limits

- Consumers in one worker share a demand sample for 100 ms. Sample up to
  128 oldest due jobs. Count READY orders per restaurant without a pending
  or assigned offer. At least three such orders are required.
- Count free slots within the smaller of 1 km and the configured radius.
  Ignore positions at least 60 seconds old. Pending and assigned offers
  consume slots. This estimate does not account for individual order
  cooldowns or uncommitted reservations.
- If demand exceeds that supply, subtract one second from the sorting time
  of first attempts at that restaurant. Keep the original due time as a
  hard eligibility gate. Older work retains precedence beyond the one-second
  advantage. Retries and expiry jobs never receive a boost.
- An example is a restaurant with three waiting orders and two free slots.
  Its first attempt outranks a regular order due half a second earlier.
  A regular order due two seconds earlier wins. The boost is relative,
  not an extra sleep or a guarantee about completion time.
- A sample can miss a short burst. Sampling errors fall back to ordinary
  due-time ordering. The worker still checks actual availability, freshness,
  the full radius and previous expiries in the reservation transaction.
  Slot locks and partial unique indexes still arbitrate competing workers.
  The offer acceptance window remains 30 seconds.

## Verification

Run with the updated worker in a dedicated evaluation deployment and the
default 5 km dispatch radius. Allow old riders to go offline first.

```bash
bash scripts/benchmark.sh 20 --surge
```

One shop receives the wave and the fleet moves about 1.55 km from pickup.
The test requires a successful delivery audit and at least one prioritized
offer. Each such OFFER_CREATED event records details.surge with restaurant_id,
waiting, free_slots and priority_ms. The audit also counts distinct planned
batches. These counts show decisions taken, not time saved. See
test/integration/surge.test.mjs for deterministic queue ordering tests.
The ordinary 200- and 300-order benchmarks retain their existing workloads.
