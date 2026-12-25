# Single-host evaluation stack

Run from the repository on Linux or WSL with Node.js 24+, Docker Compose and curl.

```bash
bash scripts/check-deployment.sh
bash scripts/check-deployment.sh logs
bash scripts/check-deployment.sh stop
```

The first command builds one image, starts a private PostGIS database, runs the
migration job, then starts the API and the worker. A successful migration exits
with code 0. The API listens at http://127.0.0.1:8080/docs on the host. The
worker uses the same image and database but has no published port. The deployment
project has its own persistent volume. Stopping the stack retains the data.

The script generates JWT and database secrets once in
`~/.config/tomato-live/evaluation.env` (or under XDG_CONFIG_HOME). Keep the file
outside Git. Retain the database password while reusing this volume. Changing
the initial password in an environment file does not rotate an existing database
credential. The script uses the contest's shared webhook key and enables public
actor creation for evaluation only. Use synthetic orders exclusively.

## Smoke checks

```bash
node scripts/deploy-smoke.mjs http://127.0.0.1:8080
```

The default check reads health, readiness, Swagger HTML and OpenAPI.
The full check used by the deployment script also writes one test order, three
actors and payment and assignment history. It exercises the separate worker,
accepts the offer, watches GPS movement and ETA over SSE, checks support against
tracking and marks the order delivered. The records remain in the evaluation DB.
Run against an isolated evaluation stack. A competing rider can take the offer.

## Public deployment boundary

This file binds the host port to loopback. For public evaluation, place an HTTPS
reverse proxy on the same host, forward to 127.0.0.1:8080, disable response
buffering for SSE and allow idle timeouts longer than the 15-second heartbeat.
Keep the worker continuously running. The API readiness probe checks PostGIS,
so also run the full flow through the public URL to verify the worker and proxy.

For a non-evaluation installation use separate credentials, disable ENABLE_EVAL
and replace the contest webhook key. Do not use the evaluation helper there.
