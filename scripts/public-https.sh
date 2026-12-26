#!/usr/bin/env bash
# For Linux servers with a DNS name and ports 80/443 available.
set -euo pipefail
cd "$(dirname "$0")/.."
host="${1:-}"
action="${2:-check}"
if [[ ! "$host" =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z][a-zA-Z0-9-]{1,62}$ || ${#host} -gt 253 ]]; then
    echo "Supply a DNS hostname only, without https://, path or port." >&2
    exit 2
fi
if [[ ! "$action" =~ ^(check|up|logs|stop)$ ]]; then
    echo "Expected check, up, logs or stop" >&2
    exit 2
fi
engine=(docker)
if ! docker info >/dev/null 2>&1; then engine=(sudo docker); fi
settings="${XDG_CONFIG_HOME:-$HOME/.config}/tomato-live/evaluation.env"
port=8080
unset DEPLOY_PORT WEBHOOK_SECRET
if [[ -f "$settings" ]]; then
    port=$(node --env-file="$settings" -p "process.env.DEPLOY_PORT || 8080")
fi
[[ "$port" =~ ^[0-9]{1,5}$ ]] && ((10#$port>0 && 10#$port<=65535)) || exit 2
# Pass only public settings to Compose, even when sudo resets the environment.
envfile=$(mktemp)
trap 'rm -f "$envfile"' EXIT
printf 'PUBLIC_HOST=%s\nAPI_PORT=%s\n' "$host" "$port" > "$envfile"
unset PUBLIC_HOST API_PORT
proxy() {
    "${engine[@]}" compose --project-name tomato-live-https --env-file "$envfile" \
        -f compose.https.yaml "$@"
}
case "$action" in
    logs) proxy logs --tail 60; exit 0 ;;
    stop) proxy down; exit 0 ;;
esac
proxy config --quiet
proxy run --rm --no-deps proxy caddy validate --config /etc/caddy/Caddyfile
node scripts/deploy-smoke.mjs "http://127.0.0.1:$port"
if [[ "$action" == check ]]; then
    echo "Local checks passed. No public listener started."
    exit 0
fi
proxy up -d --force-recreate
# Verify TLS locally with the real hostname, even without NAT loopback.
for attempt in {1..60}; do
    if curl -fsS --max-time 4 --noproxy '*' --resolve "$host:443:127.0.0.1" \
        "https://$host/ready" 2>/dev/null | grep -q '"ready"'; then
        echo "Local TLS passed. Verify https://$host/docs from another network."
        exit 0
    fi
    sleep 2
done
echo "TLS readiness timed out. Proxy is still running. Inspect logs and DNS." >&2
proxy logs --tail 30
exit 1
