# Dispatch results on AWS EC2

The simulator verified **300 of 300 deliveries in 105.087 seconds** on a
Sydney t3.small (2 vCPUs, 2 GiB RAM). PostgreSQL recorded a **370.8 ms p95**
from READY to first offer. The simulated riders observed offers at **2,779 ms
p95** from the READY request. Their inbox polling interval was 2.5 seconds.

The benchmark checkout was [c6b98e5](https://github.com/kedar-beginner/tomato-live/commit/c6b98e5).
The client, API, worker and PostgreSQL/PostGIS ran on one host. Requests went
to the loopback API on port 8080, bypassing Caddy and the public network.
The checkout identifies the simulator revision. The script does not inspect
the running image's Git revision.

## Workload and audit

The standard run sent ten waves of 30 orders, ten seconds apart, across ten
restaurants sharing a pickup point. The surge run sent one wave to one
restaurant with riders about 1.55 km away, outside the local supply sampling
radius but inside the dispatch radius. Both used 100 moving riders with
two slots each. The two-minute verification window began after provisioning.

| Measure | Standard | Surge |
| --- | ---: | ---: |
| Delivered and verified within 120 s | 300/300 | 20/20 |
| Last verification | 105.087 s | 14.995 s |
| HTTP requests | 8,707 | 1,061 |
| Location pings | 2,102 | 300 |
| Client failures | 0 | 0 |
| Offers marked for surge priority | 0 | 20 |
| Distinct planned batches | 144 | 10 |
| Peak active orders per rider in audit | 2 | 2 |
| Double assignments | 0 | 0 |
| Incomplete histories | 0 | 0 |
| Invalid rider loads | 0 | 0 |
| Remaining jobs | 0 | 0 |
| SQL audit | Pass | Pass |

## Latency in milliseconds

Database measurements use order events. Client measurements include the
READY request, dispatch and the wait for the rider's next inbox poll.

| Measurement | Standard | Surge |
| --- | ---: | ---: |
| Database READY to first offer, p95 | 370.8 | 172.6 |
| Database READY to assignment, p95 | 2,715.5 | 2,324.2 |
| Client READY to observed offer, p50 / p95 / p99 | 1,759 / 2,779 / 3,329 | 1,498 / 2,374 / 2,381 |
| Client READY to acceptance, p50 / p95 / p99 | 1,773 / 2,792 / 3,345 | 1,529 / 2,390 / 2,390 |
| Client READY to acceptance, maximum | 3,801 | 2,390 |

These are individual runs with simulated travel and a client concurrency
limit of 16. The surge case demonstrates that the worker applied priority.
The different workloads cannot isolate the time saved by prioritization.
Neither run establishes sustained daily capacity or public HTTPS latency.

## Reproduce on an isolated evaluation host

Use the [deployment instructions](deployment.md) first. The simulator writes
synthetic orders and payments. Wait for previously active riders to age out
between runs. Each command prints a temporary directory containing
`revision.txt`, `client.log` and `audit.log`.

```bash
sleep 65
bash scripts/benchmark.sh 300
sleep 65
bash scripts/benchmark.sh 20 --surge
```

The [SQL audit](../scripts/audit-run.sql) selects orders by run ID.
The following IDs identify the reported runs in the original database.

- Standard — `8e9cda2a-a905-4ac5-a352-dd8a2e466ec0`
- Surge — `938e487b-5ffb-49f9-80ad-dc0888d046bb`

See the [simulator methodology](benchmark.md) for timing and audit limits
and the [surge policy](surge.md) for eligibility and ordering.
