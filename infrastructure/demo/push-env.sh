#!/usr/bin/env bash
# Stores every line of infrastructure/demo/.env.demo as an encrypted parameter
# under /healthguard/demo/env/ in the AWS Parameter Store. Values are passed to
# the AWS CLI through a temporary file, so they never appear in the process list
# or in the terminal. Run it again after changing a value, then deploy.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
file="${1:-$here/.env.demo}"
region="${AWS_REGION:-ap-south-1}"
prefix="/healthguard/demo/env"

[ -f "$file" ] || { echo "No $file. Copy env.demo.example to .env.demo and fill it in." >&2; exit 1; }

missing=0
count=0
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in ''|'#'*) continue ;; esac
  name="${line%%=*}"
  value="${line#*=}"
  if ! [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
    echo "Skipping a line that is not NAME=value" >&2
    continue
  fi
  if [ -z "$value" ]; then
    echo "Empty: $name" >&2
    missing=1
    continue
  fi
  tmp="$(mktemp)"
  chmod 600 "$tmp"
  printf '%s' "$value" > "$tmp"
  aws ssm put-parameter --region "$region" --name "$prefix/$name" --type SecureString \
    --value "file://$tmp" --overwrite --output text --query Version > /dev/null
  rm -f "$tmp"
  echo "Stored $name"
  count=$((count + 1))
done < "$file"

echo "$count settings stored under $prefix in $region."
if [ "$missing" -ne 0 ]; then
  echo "Some settings are empty and were not stored. Fill them in and run this again." >&2
  exit 1
fi
