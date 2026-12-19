#!/usr/bin/env bash
# Deploys one release on the EC2 host: sudo ./deploy.sh [--dry-run] <full commit SHA>, run in an SSM
# session. compose.yml, Caddyfile and this script sit in /srv/workaholyx, copied from that same release
# (docs/deployment.md §3). It reads the parameters with the instance role, pulls both images by their
# SHA tag and pins the digests it pulled, renders app.env (mode 0600, never printed; secrets are
# checked for their form first, without printing them), starts
# PostgreSQL, runs migrate and stops if it fails, then starts caddy, api and worker, waits until they
# are healthy, prints the services and appends the release to releases.log.
# --dry-run prints every step without running anything; it needs neither root, AWS nor Docker.
set -euo pipefail

readonly DEPLOY_DIR=/srv/workaholyx
readonly REGION=ap-southeast-1
readonly PARAMETERS=/workaholyx/ec2
readonly REGISTRY=ghcr.io
readonly REGISTRY_USER=yerikhowilliamt
readonly API_IMAGE=ghcr.io/yerikhowilliamt/workaholyx-api
readonly MIGRATE_IMAGE=ghcr.io/yerikhowilliamt/workaholyx-migrate
# Seconds each up --wait may take; PostgreSQL's start period alone is 60 s.
readonly WAIT_TIMEOUT=300

die() {
  printf 'ERROR %s\n' "$*" >&2
  exit 1
}
usage() {
  printf 'usage: deploy.sh [--dry-run] <40-character commit SHA>\n' >&2
  exit 2
}

dry_run=0
sha=""
for arg in "$@"; do
  case $arg in
    --dry-run) dry_run=1 ;;
    -*) usage ;;
    *)
      [ -z "$sha" ] || usage
      sha=$arg
      ;;
  esac
done
[ -n "$sha" ] || usage
# CI tags both images with the full SHA as git prints it, so nothing else names a release.
if ! [[ $sha =~ ^[0-9a-f]{40}$ ]]; then
  printf 'ERROR %s is not a full 40-character lowercase commit SHA\n' "$sha" >&2
  exit 2
fi

n=0
# step <title> <line>...: numbers the step and prints what it runs.
step() {
  n=$((n + 1))
  printf '\n== %d. %s\n' "$n" "$1"
  shift
  local line
  for line in "$@"; do printf '   %s\n' "$line"; done
}
# live <command...>: runs the command, except in a dry run.
live() {
  [ "$dry_run" = 1 ] || "$@"
}
compose() {
  docker compose --env-file app.env "$@"
}
# compose_step <title> <arguments...>: a step that is one docker compose command.
compose_step() {
  local title=$1
  shift
  step "$title" "docker compose --env-file app.env $*"
  live compose "$@"
}
# param <name>: prints the decrypted value; callers capture it, so it never reaches the terminal.
param() {
  aws ssm get-parameter --region "$REGION" --with-decryption --name "$PARAMETERS/$1" \
    --query Parameter.Value --output text
}

# token_keys_problem <value>: the first problem of an emailed-token key ring, naming the entry's
# position only; nothing when the value is valid. The API's rules: comma-separated
# <version>:<key>, a version 1 to 32767 without sign or leading zero and never repeated, a key of
# 32 to 64 bytes as unpadded base64url. Stricter than the API: no spaces, since app.env holds the
# value unquoted. Builtins only, so the value never appears in a process's arguments.
token_keys_problem() {
  local value=$1 rest entry version key n=0 seen=,
  [[ $value =~ ^[A-Za-z0-9_:,-]*$ ]] || {
    printf 'holds a character other than letters, digits, "-", "_", ":" and ","'
    return
  }
  rest=$value,
  while [ -n "$rest" ]; do
    entry=${rest%%,*}
    rest=${rest#*,}
    n=$((n + 1))
    if [ -z "$entry" ]; then
      printf 'entry %d is empty' "$n"
      return
    fi
    if ! [[ $entry =~ ^([1-9][0-9]{0,4}):([A-Za-z0-9_-]+)$ ]] || [ "${BASH_REMATCH[1]}" -gt 32767 ]; then
      printf 'entry %d is not <version>:<key> with a version 1 to 32767, no sign or leading zero' "$n"
      return
    fi
    version=${BASH_REMATCH[1]}
    key=${BASH_REMATCH[2]}
    # 32 to 64 bytes are 43 to 86 characters, never one more than a multiple of 4, and the unused
    # low bits of the last character are zero: the text is exactly what encoding gives back.
    if [ "${#key}" -lt 43 ] || [ "${#key}" -gt 86 ] || [ $((${#key} % 4)) = 1 ] ||
      { [ $((${#key} % 4)) = 2 ] && ! [[ ${key: -1} =~ [AQgw] ]]; } ||
      { [ $((${#key} % 4)) = 3 ] && ! [[ ${key: -1} =~ [AEIMQUYcgkosw048] ]]; }; then
      printf 'entry %d key is not unpadded base64url of 32 to 64 bytes' "$n"
      return
    fi
    case $seen in *",$version,"*)
      printf 'entry %d repeats the version of an earlier entry' "$n"
      return
      ;;
    esac
    seen=$seen$version,
  done
}

check_host() {
  [ "$(id -u)" = 0 ] || die "run as root: sudo $0 $sha"
  local tool
  for tool in aws curl docker getent; do
    command -v "$tool" >/dev/null || die "$tool is missing (bootstrap-host.sh installs Docker)"
  done
  docker compose version >/dev/null || die "the Docker Compose plugin is missing (run bootstrap-host.sh)"
  cd "$DEPLOY_DIR" || die "$DEPLOY_DIR is missing (run bootstrap-host.sh)"
  [ -f compose.yml ] && [ -f Caddyfile ] || die "copy compose.yml and Caddyfile of this release to $DEPLOY_DIR"
  umask 077
}

read_parameters() {
  password=$(param database-password)
  site_address=$(param site-address)
  bucket=$(param attachments-bucket)
  operations_bucket=$(param operations-bucket)
  token_keys=$(param emailed-token-keys)
  # compose.yml puts the password into DATABASE_URL without URL encoding.
  [[ $password =~ ^[A-Za-z0-9]{32,}$ ]] ||
    die "$PARAMETERS/database-password must be letters and digits only, at least 32 characters"
  [[ $site_address =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] ||
    die "$PARAMETERS/site-address must be a lowercase host name"
  [[ $bucket =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] ||
    die "$PARAMETERS/attachments-bucket must be an S3 bucket name"
  [[ $operations_bucket =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] ||
    die "$PARAMETERS/operations-bucket must be an S3 bucket name"
  local problem
  problem=$(token_keys_problem "$token_keys")
  [ -z "$problem" ] || die "$PARAMETERS/emailed-token-keys: $problem (the value is not printed)"
}

# Caddy requests its certificate as soon as it starts; a name that does not point here yet fails the
# HTTP challenge and counts against the ACME rate limits.
check_dns() {
  local token address resolved
  token=$(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' \
    http://169.254.169.254/latest/api/token)
  address=$(curl -fsS -H "X-aws-ec2-metadata-token: $token" \
    http://169.254.169.254/latest/meta-data/public-ipv4)
  resolved=$({ getent ahostsv4 "$site_address" || true; } | awk '{ print $1 }' | sort -u | paste -sd ' ' -)
  [ "$resolved" = "$address" ] ||
    die "$site_address resolves to '${resolved:-nothing}', not this host's address $address; fix the DNS record first"
}

# digest <repository> <tag>: the registry digest of the image pulled under that tag.
digest() {
  local found
  found=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$1:$2" |
    sed -n "s|^$1@||p" | head -n 1)
  [[ $found =~ ^sha256:[0-9a-f]{64}$ ]] || die "no registry digest for $1:$2"
  printf '%s\n' "$found"
}

pull_images() {
  # The token goes through stdin; logging out removes it from root's Docker config again.
  param ghcr-token | docker login "$REGISTRY" --username "$REGISTRY_USER" --password-stdin >/dev/null
  trap 'docker logout "$REGISTRY" >/dev/null' EXIT
  docker pull --quiet "$API_IMAGE:$sha" >/dev/null
  docker pull --quiet "$MIGRATE_IMAGE:$sha" >/dev/null
  docker logout "$REGISTRY" >/dev/null
  trap - EXIT
  api_digest=$(digest "$API_IMAGE" "$sha")
  migrate_digest=$(digest "$MIGRATE_IMAGE" "$sha")
  printf '   pulled %s@%s\n   pulled %s@%s\n' "$API_IMAGE" "$api_digest" "$MIGRATE_IMAGE" "$migrate_digest"
}

render_env() {
  local tmp
  tmp=$(mktemp .app.env.XXXXXX)
  # printf is a shell builtin, so no secret ever appears in a process's arguments.
  printf '%s\n' \
    "RELEASE_SHA=$sha" \
    "API_DIGEST=$api_digest" \
    "MIGRATE_DIGEST=$migrate_digest" \
    "POSTGRES_PASSWORD=$password" \
    "SITE_ADDRESS=$site_address" \
    "S3_REGION=$REGION" \
    "S3_BUCKET_ATTACHMENTS=$bucket" \
    "S3_BUCKET_OPERATIONS=$operations_bucket" \
    "EMAILED_TOKEN_KEYS=$token_keys" >"$tmp"
  chmod 0600 "$tmp"
  # config without --quiet would print the password and the token keys.
  docker compose --env-file "$tmp" config --quiet || {
    rm -f "$tmp"
    die "compose.yml does not accept the rendered values; app.env is unchanged"
  }
  mv -f "$tmp" app.env
}

record_release() {
  printf '%s %s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$sha" "$api_digest" "$migrate_digest" >>releases.log
}

[ "$dry_run" = 0 ] || printf 'Dry run for %s: nothing is run.\n' "$sha"

step "Check the host" \
  "root; aws, curl, docker, getent and the Compose plugin present; $DEPLOY_DIR holds compose.yml and Caddyfile"
live check_host

step "Read the parameters with the instance role (values are never printed)" \
  "aws ssm get-parameter --region $REGION --with-decryption --name $PARAMETERS/database-password" \
  "aws ssm get-parameter --region $REGION --with-decryption --name $PARAMETERS/site-address" \
  "aws ssm get-parameter --region $REGION --with-decryption --name $PARAMETERS/attachments-bucket" \
  "aws ssm get-parameter --region $REGION --with-decryption --name $PARAMETERS/operations-bucket" \
  "aws ssm get-parameter --region $REGION --with-decryption --name $PARAMETERS/emailed-token-keys" \
  "check: password letters and digits only, at least 32; lowercase host name; two S3 bucket names;" \
  "  token keys <version>:<unpadded base64url key of 32 to 64 bytes>, comma-separated, versions unique"
live read_parameters

step "Check that the site address resolves to this host only" \
  "getent ahostsv4 <site address> = public-ipv4 from the instance metadata (IMDSv2)"
live check_dns

step "Pull both images by their SHA tag and read their digests" \
  "aws ssm get-parameter ... --name $PARAMETERS/ghcr-token | docker login $REGISTRY --username $REGISTRY_USER --password-stdin" \
  "docker pull $API_IMAGE:$sha" \
  "docker pull $MIGRATE_IMAGE:$sha" \
  "docker logout $REGISTRY"
live pull_images

step "Render app.env (mode 0600, never printed) and validate it" \
  "RELEASE_SHA, API_DIGEST, MIGRATE_DIGEST, POSTGRES_PASSWORD, SITE_ADDRESS, S3_REGION, S3_BUCKET_ATTACHMENTS," \
  "S3_BUCKET_OPERATIONS, EMAILED_TOKEN_KEYS" \
  "docker compose --env-file <new file> config --quiet, then the file replaces app.env"
live render_env

compose_step "Start PostgreSQL and wait until it is healthy" \
  up -d --wait --wait-timeout "$WAIT_TIMEOUT" postgres
compose_step "Apply pending migrations; if migrate fails the script stops and caddy, api and worker stay as they are" \
  --profile migrate run --rm -T --no-deps migrate
compose_step "Start caddy, api and worker and wait until they are healthy" \
  up -d --wait --wait-timeout "$WAIT_TIMEOUT" caddy api worker
compose_step "Show the services" ps

step "Record the release" \
  "append '<UTC time> $sha <api digest> <migrate digest>' to $DEPLOY_DIR/releases.log"
live record_release

if [ "$dry_run" = 1 ]; then
  printf '\nDry run complete: nothing was changed.\n'
else
  printf '\nDeployed %s.\n' "$sha"
fi
