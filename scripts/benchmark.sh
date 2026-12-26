#!/usr/bin/env bash
# Run from the Linux host of the evaluation Compose deployment.
set -euo pipefail
cd "$(dirname "$0")/.."
count=${1:-200}
[[ "$count" =~ ^(20|200|300)$ ]] || { echo 'Choose 20, 200 or 300 orders.' >&2; exit 2; }
mode=()
if [[ ${2:-} == --surge ]]; then
    mode=(--surge)
elif [[ -n ${2:-} ]]; then
    echo 'Expected optional --surge' >&2
    exit 2
fi
settings="${XDG_CONFIG_HOME:-$HOME/.config}/tomato-live/evaluation.env"
unset WEBHOOK_SECRET DEPLOY_PORT
port=$(node --env-file="$settings" -p 'process.env.DEPLOY_PORT || 8080')
base="http://127.0.0.1:$port"
engine=(docker)
if ! docker info >/dev/null 2>&1; then engine=(sudo docker); fi
compose=("${engine[@]}" compose -p tomato-live-deploy --env-file "$settings" -f compose.deploy.yaml)
psql_run() {
    "${compose[@]}" exec -T postgres psql -X -U tomato -d tomato_live -v ON_ERROR_STOP=1 "$@"
}
psql_run -qc 'SELECT 1' >/dev/null
curl -fsS --max-time 5 "$base/ready" >/dev/null
out=$(mktemp -d)
echo "Saving results in $out"
git rev-parse HEAD | tee "$out/revision.txt"
status=0
node --env-file="$settings" scripts/simulate.mjs "$base" "$count" "${mode[@]}" | tee "$out/client.log" || status=1
run=$(awk '/^Run / {print $2; exit}' "$out/client.log")
[[ -n "$run" ]] || exit 1
psql_run -x -v run="$run" -v expected="$count" < scripts/audit-run.sql | tee "$out/audit.log"
if ((status)) || ! grep -Eq '^audit_pass[[:space:]]*\| t$' "$out/audit.log"; then
    echo "Benchmark failed. Check the client report and API and worker logs." >&2
    exit 1
fi
if ((${#mode[@]})) && ! grep -Eq '^surge_offers[[:space:]]*\| [1-9]' "$out/audit.log"; then
    echo "No surge offers observed. Check worker version, fleet isolation and queue timing." >&2
    exit 1
fi
echo "Benchmark and database audit passed."
