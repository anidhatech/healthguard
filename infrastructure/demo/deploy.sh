#!/usr/bin/env bash
# Builds the three images for the server's processor, pushes them to the
# private registry and restarts the stack on the server. Run from a machine with
# Docker, the AWS CLI, jq and Terraform, after `terraform apply` and `push-env.sh`.
#
#   infrastructure/demo/deploy.sh            build, push and release the current commit
#   infrastructure/demo/deploy.sh --no-build release images that are already pushed
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
tf() { terraform -chdir="$here/terraform" output -raw "$1"; }

region="$(tf region)"
registry="$(tf registry)"
instance="$(tf instance_id)"
site="$(tf site_address)"
tag="$(git -C "$root" rev-parse --short HEAD)"

if [ -n "$(git -C "$root" status --porcelain --untracked-files=no)" ]; then
  echo "There are uncommitted changes; the release is named after commit $tag without them." >&2
fi

if [ "${1:-}" != "--no-build" ]; then
  aws ecr get-login-password --region "$region" |
    docker login --username AWS --password-stdin "$registry" > /dev/null
  for target in tools api web; do
    if aws ecr describe-images --region "$region" --repository-name "healthguard/$target" \
      --image-ids "imageTag=$tag" > /dev/null 2>&1; then
      echo "Already in the registry: $target ($tag)"
      continue
    fi
    echo "Building $target ($tag)"
    docker build --platform linux/arm64 --target "$target" \
      --file "$root/infrastructure/docker/Dockerfile" \
      --tag "$registry/healthguard/$target:$tag" "$root"
    docker push --quiet "$registry/healthguard/$target:$tag"
    # The pushed image is not needed here again; the tools image alone is several GB.
    docker rmi "$registry/healthguard/$target:$tag" > /dev/null
  done
fi

b64() { base64 < "$1" | tr -d '\n'; }
commands="$(jq -n \
  --arg compose "$(b64 "$here/compose.yaml")" \
  --arg caddy "$(b64 "$here/Caddyfile")" \
  --arg script "$(b64 "$here/remote-release.sh")" \
  --arg run "bash /opt/healthguard/remote-release.sh '$region' '$registry' '$tag' '$site'" \
  '{commands: [
     "set -euo pipefail",
     "mkdir -p /opt/healthguard",
     ("echo " + $compose + " | base64 -d > /opt/healthguard/compose.yaml"),
     ("echo " + $caddy + " | base64 -d > /opt/healthguard/Caddyfile"),
     ("echo " + $script + " | base64 -d > /opt/healthguard/remote-release.sh"),
     $run
   ], executionTimeout: ["900"]}')"

id="$(aws ssm send-command --region "$region" --instance-ids "$instance" \
  --document-name AWS-RunShellScript --comment "HealthGuard release $tag" \
  --parameters "$commands" --query Command.CommandId --output text)"
echo "Releasing $tag on $instance (command $id)"

aws ssm wait command-executed --region "$region" --command-id "$id" --instance-id "$instance" || true
aws ssm get-command-invocation --region "$region" --command-id "$id" --instance-id "$instance" \
  --query '{status: Status, output: StandardOutputContent, error: StandardErrorContent}' --output json |
  jq -r '"Status: \(.status)\n\(.output)\(if .error != "" then "\n" + .error else "" end)"'

status="$(aws ssm get-command-invocation --region "$region" --command-id "$id" \
  --instance-id "$instance" --query Status --output text)"
[ "$status" = "Success" ] || exit 1
echo "Released. https://$site"
