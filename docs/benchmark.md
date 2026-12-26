# Dispatch simulator

Use a dedicated evaluation deployment with synthetic data. This writes real rows,
including JWT actors, signed payments and delivery events. No records are deleted.
Run one simulation at a time. Wait at least 60 seconds after other traffic so old
riders go offline. Avoid active judging windows. The script uses a randomized
pickup area to reduce interference, but the dispatch queue is shared.

On the Linux host after `bash scripts/check-deployment.sh`, choose one command.

```bash
bash scripts/benchmark.sh 20    # quick check
bash scripts/benchmark.sh       # 200 orders, 100 moving riders
bash scripts/benchmark.sh 300   # 300 orders, 100 moving riders
```

The wrapper uses the deployment environment file and calls the loopback API.
It prints a temporary results directory containing the revision, client log
and SQL audit. Save these before cleanup. The wrapper exits nonzero on a
client error, missed deadline or failed audit. If a run fails, inspect
`bash scripts/check-deployment.sh logs` before retrying. Unfinished orders
can keep retrying and affect later runs. Use a fresh isolated test deployment
for comparable measurements.

## What the numbers mean

- The two-minute timer starts after actor provisioning. Each rider sends
  a moving position every five seconds and polls every 2.5 seconds on
  staggered schedules. Slow requests can delay ticks. The HTTP client
  limits concurrency to 16 and does not retry failed writes.
- Ten restaurants share a pickup point. Each customer places one order.
  Ten concurrent batches start ten seconds apart after the first location
  cycle. The 20-order check uses one batch. Each rider has two slots.
  Movement follows circles. A seven-second hold after pickup simulates
  carrying an order without modeling actual route travel.
- Client times start when sending READY. They include queueing and polling.
  A successful run verifies every delivery and rider ID by customer GET
  within 120 seconds. In-flight requests may finish after the deadline.
- SQL uses the run UUID in idempotency keys. It measures p95 from READY
  to the first offer and to acceptance using database event timestamps.
  The audit counts duplicate assignments and replays assignment and delivery
  events in event ID order to find peak active load for this run. It excludes
  pending reservations and unrelated traffic. Event order is a diagnostic,
  not a proof of global transaction commit order. Keep the database constraints
  and concurrent integration tests as separate checks.
- Loopback excludes internet latency and Caddy. Test HTTPS and SSE separately
  with scripts/deploy-smoke.mjs. To run only the HTTP simulator from another
  machine, supply WEBHOOK_SECRET in the environment and run
  `node scripts/simulate.mjs https://your-host.example 300`. Run the audit
  on the database host using the UUID printed by the client.

```bash
sudo docker exec -i tomato-live-deploy-postgres-1 psql -X -U tomato -d tomato_live \
  -v ON_ERROR_STOP=1 -v run="$RUN_UUID" -v expected=300 -x < scripts/audit-run.sql
```
