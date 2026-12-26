# Two-order routes

The worker still offers each READY order to the nearest eligible rider.
When a rider accepts a second order, the API looks for a compatible accepted
order before either pickup. It does not delay the first offer to wait for a pair.
Incompatible orders retain independent assignments within the rider's capacity.

Both pickups must have identical coordinates. Using PostGIS geography distances,
let A and B be the distances from pickup to each drop and G the gap between
drops. Choose the shorter path, min(A,B) + G, with order UUID breaking ties.
Require G <= 1500 m and total distance <= 1.25 times max(A,B). These are
tunable design choices for the competition. Distances are geodesic estimates.
The suggested sequence does not constrain legal status updates.

Accept and rider status writes lock the rider row before the order row.
The second acceptance sees the first committed assignment and writes two
BATCH_PLANNED events with the same batch UUID in its transaction. An order
already paired cannot join another batch. The existing unique indexes and
foreign keys remain responsible for assignment and capacity.

GET /api/riders/{id}/batches requires that rider's bearer token. It returns
a batches array with batch_id, pickup, distance_m and two ordered stops.
The route disappears after either delivery. Tracking and support use the
remaining route for ETA without sending the partner's address or order ID.
After a delivery the remaining order uses its own direct estimate.

## Repeatable demo

On a running evaluation deployment with the updated API, run the command
below from the host. Use synthetic data only. It creates a rider with two
slots, signs both payments, accepts both offers, verifies the shorter route
and delivers both orders. The original --flow test remains separate.

```bash
node --env-file="$HOME/.config/tomato-live/evaluation.env" scripts/deploy-smoke.mjs http://127.0.0.1:8080 --batch
```
