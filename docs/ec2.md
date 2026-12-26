# HTTPS on a Linux EC2 instance

Run the existing deployment first with `bash scripts/check-deployment.sh`.
Point a DNS hostname at the public IPv4 address. Allow public TCP 80 and 443,
restrict SSH to your own IP and keep 8080 and 5432 private. Reserve the
hostname for synthetic evaluation data because the evaluation endpoint
issues tokens and the competition webhook key is public.

From the repository on EC2, replace the example hostname.

```bash
host=api.example.org
bash scripts/public-https.sh "$host" check
bash scripts/public-https.sh "$host" up
```

The check validates Compose and Caddy and tests the local API. The second
command recreates only the proxy. Caddy uses the Linux host network to
reach the loopback API, redirects HTTP to HTTPS and stores certificates
in a named volume. Reapply after changing the Caddyfile. Recreating the
proxy disconnects active streams. The TLS probe uses loopback with the
real hostname, so test public access from a separate machine as well.

From a laptop with Node 24 and the competition WEBHOOK_SECRET in the local
evaluation file, run this once. It creates synthetic actors and an order.

```bash
node --env-file="$HOME/.config/tomato-live/evaluation.env" scripts/deploy-smoke.mjs https://api.example.org --flow
```

If issuance fails, inspect DNS, inbound TCP access and issuer logs.
An IP-based hostname must change if the public IP changes. Shared DNS
providers may experience outages or certificate issuance limits.

```bash
bash scripts/public-https.sh "$host" logs
```

To remove public access while retaining certificates and the backend, run
`bash scripts/public-https.sh "$host" stop`. Never delete certificate volumes
as a routine troubleshooting step.
