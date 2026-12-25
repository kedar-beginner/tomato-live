#!/usr/bin/env bash
# Run as your usual WSL user from the repository. Only Docker may need sudo.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/tomato-live"
config="$config_dir/evaluation.env"
mkdir -p "$config_dir"
if [[ ! -e "$config" ]]; then
    node --input-type=module - "$config" <<'JS'
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
const key = () => randomBytes(32).toString("hex");
writeFileSync(process.argv[2], [
    "JWT_SECRET=" + key(),
    "DEPLOY_DB_PASSWORD=" + key(),
    "ENABLE_EVAL=true",
    "WEBHOOK_SECRET=whsec_aiopen_r2_test",
    "DEPLOY_PORT=8080",
    ""
].join("\n"), { flag: "wx", mode: 0o600 });
JS
fi

engine=(docker)
if ! docker info >/dev/null 2>&1; then
    engine=(sudo docker)
fi
# Keep this deployment independent of the development Compose project.
unset JWT_SECRET DEPLOY_DB_PASSWORD ENABLE_EVAL WEBHOOK_SECRET DEPLOY_PORT
unset SUPPORT_AI_URL SUPPORT_AI_MODEL SUPPORT_AI_KEY DISPATCH_RADIUS_METERS
compose=("${engine[@]}" compose --project-name tomato-live-deploy --env-file "$config" -f compose.deploy.yaml)
case "${1:-check}" in
    stop) "${compose[@]}" down; exit 0 ;;
    logs) "${compose[@]}" logs --tail 60; exit 0 ;;
    check) ;;
    *) echo 'Usage: bash scripts/check-deployment.sh [check|logs|stop]' >&2; exit 2 ;;
esac
"${compose[@]}" config --quiet
"${compose[@]}" build migrate
"${compose[@]}" up -d --no-build
"${compose[@]}" ps -a
port=$(node --env-file="$config" -p "process.env.DEPLOY_PORT || 8080")
base="http://127.0.0.1:$port"
for attempt in {1..60}; do
    if curl -fsS --max-time 3 "$base/ready" >/dev/null 2>&1; then
        node --env-file="$config" scripts/deploy-smoke.mjs "$base" --flow
        echo "Deployment checks passed. Open $base/docs"
        exit 0
    fi
    sleep 2
done
echo 'Readiness timed out. Inspect with bash scripts/check-deployment.sh logs' >&2
exit 1
