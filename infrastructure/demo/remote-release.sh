#!/usr/bin/env bash
# Runs ON the server, sent there by deploy.sh through AWS Systems Manager.
# Reads the settings from the Parameter Store, pulls the release's images and
# restarts the stack. Arguments: <region> <registry> <image tag> <site address>
set -euo pipefail

region="$1"
registry="$2"
tag="$3"
site="$4"

cd /opt/healthguard
umask 077

# Settings: one NAME=value line per parameter under /healthguard/demo/env/.
aws ssm get-parameters-by-path --region "$region" --path /healthguard/demo/env/ \
  --with-decryption --recursive --output json --query 'Parameters[].[Name,Value]' |
  python3 -c '
import json, sys
rows = json.load(sys.stdin)
if not rows:
    sys.exit("No settings under /healthguard/demo/env/. Run push-env.sh first.")
for name, value in sorted(rows):
    if "\n" in value:
        sys.exit("A setting holds a line break: " + name.rsplit("/", 1)[-1])
    print(name.rsplit("/", 1)[-1] + "=" + value)
' > .env.new
mv .env.new .env

printf 'REGISTRY=%s\nIMAGE_TAG=%s\nSITE_ADDRESS=%s\n' "$registry" "$tag" "$site" > release.env

aws ecr get-login-password --region "$region" |
  docker login --username AWS --password-stdin "$registry" > /dev/null

compose() { docker compose --env-file .env --env-file release.env "$@"; }

compose pull --quiet
compose up -d --remove-orphans
docker image prune -af --filter 'until=24h' > /dev/null
compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}'
