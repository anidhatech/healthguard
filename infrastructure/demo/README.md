# Hosted demo on AWS

One small ARM server in AWS Mumbai (`ap-south-1`) runs the whole stack with
Docker Compose: Caddy for HTTPS, the web app, the API, the worker, PostgreSQL
and Redis. It is the address the ABDM sandbox calls back and a reviewer or
auditor opens. It is sized for a demo, not for production: one server, the
database on its disk, a daily disk snapshot as the only backup.

| File                        | What it is                                                                 |
| --------------------------- | -------------------------------------------------------------------------- |
| `terraform/`                | The server, its network, fixed address, image registry, role and snapshots |
| `compose.yaml`, `Caddyfile` | The stack as it runs on the server                                         |
| `env.demo.example`          | The settings to fill in; the real file `.env.demo` is git-ignored          |
| `push-env.sh`               | Stores the settings, encrypted, in the AWS Parameter Store                 |
| `deploy.sh`                 | Builds and pushes the images, then restarts the stack on the server        |
| `remote-release.sh`         | The part of a deploy that runs on the server                               |

Rough cost: a `t4g.small` server, a 30 GB disk, one public address and a week
of snapshots come to about USD 20 a month in Mumbai. Check the AWS calculator
before relying on that figure.

## What it does not do

- **No uploads storage.** `STORAGE_DRIVER=local` writes inside a container and
  is lost on a restart. Milestone 1 uploads nothing; fix this before document
  features are used here.
- **No high availability.** A restart of the server is an outage of a minute or two.
- **No field-level encryption** of names, contact details or ABHA identifiers.
  The disk and its snapshots are encrypted; the database rows are not.
- **No web application firewall.** Caddy and the API's own rate limits are all
  that stand in front of it.

## First time

You need Terraform, the AWS CLI signed in to the account, Docker and `jq`.

1. **Create the server.**

   ```bash
   cd infrastructure/demo/terraform
   terraform init
   terraform apply
   ```

   It prints `public_ip`. Keep `terraform.tfstate`: it is the record of what exists.

2. **Point the domain at it.** Add a DNS `A` record for the site address
   (`healthguard.anidha.com` by default) with the value of `public_ip`. If the
   domain is hosted in Route 53 in the same account, set `route53_zone_id`
   and Terraform adds the record.

3. **Store the settings.**

   ```bash
   cp infrastructure/demo/env.demo.example infrastructure/demo/.env.demo
   # fill in .env.demo, then:
   infrastructure/demo/push-env.sh
   ```

   Generate new session keys for this server; do not copy a laptop's.

4. **Deploy.**

   ```bash
   infrastructure/demo/deploy.sh
   ```

   The first start takes a few minutes. Caddy gets the HTTPS certificate once
   the DNS record resolves; until then the site shows a certificate error.

5. **Create the clinic and its front-desk sign-in.** Open a shell on the server
   and run the command there, so the password it prints stays on your screen:

   ```bash
   aws ssm start-session --target "$(terraform -chdir=infrastructure/demo/terraform output -raw instance_id)"
   # then, on the server:
   sudo -i
   cd /opt/healthguard
   docker compose --env-file .env --env-file release.env run --rm \
     -e CLINIC_NAME="Sandbox Test Clinic" -e FACILITY_ID="<HIP id>" -e DESK_EMAIL="<email>" \
     tools pnpm --filter @healthguard/api db:create-clinic
   ```

   `aws ssm start-session` needs the Session Manager plugin for the AWS CLI.

6. **Tell ABDM.** Save `https://<site address>` as the callback address on the
   sandbox portal's Credentials page. ABDM then posts shared profiles to
   `/api/v3/hip/patient/share` on it.

## Every release after that

```bash
infrastructure/demo/deploy.sh
```

Migrations run before the API starts. To change a setting, edit `.env.demo`, run
`push-env.sh`, then `deploy.sh --no-build`.

Scan and share stays off (`ABDM_SHARE_INBOUND=off`) except during a test run or a
review session: set it to `on`, push, release, and set it back afterwards.

## Looking at it

```bash
# on the server, as root, in /opt/healthguard
docker compose --env-file .env --env-file release.env ps
docker compose --env-file .env --env-file release.env logs --since 10m api
```

## Restoring

Each night's snapshot is a copy of the whole disk. To go back, create a volume
from the snapshot in the same availability zone, stop the server, swap the root
volume, and start it. This has not been rehearsed; rehearse it before the data
on this server matters.

## Removing it

```bash
terraform -chdir=infrastructure/demo/terraform destroy
```

This deletes the server with its database and the image registry. Snapshots
already taken are kept until their week runs out. The parameters under
`/healthguard/demo/env/` are not Terraform's: delete them in the Parameter Store.
