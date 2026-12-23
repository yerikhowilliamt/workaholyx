#!/usr/bin/env bash
# Local smoke test of the production stack (compose.yml with compose.local.yml), before any host
# exists. It builds both images for the native platform, starts the stack as the project
# workaholyx-ec2-smoke in the deploy order (PostgreSQL, migrate, then the rest), checks the static
# settings of compose.yml, routing, published ports, health, the API's own routes, startup
# failures, request IDs, probe logging, the environment the API and worker get, worker memory,
# graceful stop, database durability, one run of backup.sh (the AWS CLI replaced by a shim that
# uploads to MinIO), a rollback (the previous release's API and worker on the head schema, then the
# API checks again) and the additive-migration check, and on every exit removes that project with
# its volumes.
# Needs docker with Compose v2, jq, curl and git, and a login to ghcr.io (a token with only the
# read:packages scope: `docker login ghcr.io`), because the previous release's image is pulled from
# the private registry; binds host ports 80, 443 and 127.0.0.1:3000 while it runs. Exits 0 only if
# every check passed.
# Runs under bash 3.2 (macOS) and bash 5.
set -euo pipefail

readonly PROJECT=workaholyx-ec2-smoke
readonly API_IMAGE=workaholyx-api:smoke
readonly MIGRATE_IMAGE=workaholyx-migrate:smoke
# The release a rollback returns to: its commit, and the digest of its API image (the one the publish
# job printed). Update both after every release; linux/arm64 only, like every published image.
readonly PREVIOUS_RELEASE=32f1b10ed79491ce42503bea53378cbd41d7a82b
readonly PREVIOUS_API_IMAGE=ghcr.io/yerikhowilliamt/workaholyx-api@sha256:b6e961d8cb5b2257b860a4741d01974b14fa89d5edd457992fab9a309a69463c
DEPLOY_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$DEPLOY_DIR/.." && pwd)
readonly DEPLOY_DIR REPO_ROOT

# Caddy's {http.request.uuid} is a UUIDv4; the API generates only UUIDv7.
readonly UUID_V4='^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
readonly UUID_V7='^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
readonly CLIENT_ID=client-supplied-id-0001
readonly OPERATIONS_BUCKET=workaholyx-operations-smoke
readonly SMOKE_DB_PASSWORD=smokeDbPasswordNotSecret0001
# The compact UTC form backup.sh puts in an object key, read from the database clock.
readonly DB_NOW_SQL="SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYYMMDD\"T\"HH24MISS.US\"Z\"')"
readonly BACKUP_KEY='^([0-9]{8}T[0-9]{6}\.[0-9]{6}Z)--([0-9]{8}T[0-9]{6}\.[0-9]{6}Z)\.dump$'
readonly WORKER_HEALTHCHECK='["CMD-SHELL","test -n \"$(find /tmp/workaholyx-worker-ready -mmin -0.5)\""]'
# Fake emailed-token key ring: version 1, base64url of "workaholyx-smoke-token-key-1-not-a-secret".
readonly TOKEN_KEYS=1:d29ya2Fob2x5eC1zbW9rZS10b2tlbi1rZXktMS1ub3QtYS1zZWNyZXQ
# The same key with base64 padding, which the API refuses.
readonly BAD_TOKEN_KEYS=${TOKEN_KEYS}==
readonly MIGRATIONS_SQL="SELECT count(*) || ' ' || coalesce(md5(string_agg(id || ':' || finished_at::text, ',' ORDER BY id)), '-') FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL"

failures=0
owns_project=0
tmp=""
status=""
override=""

section() { printf '\n== %s\n' "$*"; }
pass() { printf 'PASS  %s\n' "$*"; }
fail() {
  printf 'FAIL  %s\n' "$*"
  failures=$((failures + 1))
}
die() {
  printf 'ERROR %s\n' "$*" >&2
  exit 1
}
# check <description> <command...>: prints PASS or FAIL; a failed check does not stop the run.
check() {
  local description=$1
  shift
  if "$@"; then pass "$description"; else fail "$description"; fi
}
matches() { [[ $1 =~ $2 ]]; }

compose() {
  docker compose -p "$PROJECT" -f "$DEPLOY_DIR/compose.yml" -f "$DEPLOY_DIR/compose.local.yml" \
    ${override:+-f "$override"} --env-file "$tmp/smoke.env" "$@"
}

cleanup() {
  local code=$? name
  set +e
  if [ "$owns_project" = 1 ]; then
    section "Teardown"
    # down -v deletes volumes, so it only ever runs for the smoke project's own name.
    name=$(compose config --format json 2>/dev/null | jq -r '.name')
    if [ "$name" = "$PROJECT" ]; then
      compose down -v --remove-orphans
    else
      printf 'ERROR not removing anything: the project name is "%s", not %s\n' "$name" "$PROJECT" >&2
      code=1
    fi
  fi
  if [ -n "$tmp" ]; then rm -rf "$tmp"; fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# request <name> <curl arguments...>: sets $status; headers and body go to $tmp/<name>.headers and .body.
request() {
  local name=$1
  shift
  status=$(curl -sS --max-time 10 --cacert "$tmp/root.crt" \
    --resolve localhost:443:127.0.0.1 --resolve localhost:80:127.0.0.1 \
    -D "$tmp/$name.headers" -o "$tmp/$name.body" -w '%{http_code}' "$@") || status="curl exit $?"
}
# header <name> <field>: the field's value in that response, empty when absent.
header() { { grep -i "^$2:" "$tmp/$1.headers" || true; } | tail -n 1 | cut -d ' ' -f 2- | tr -d '\r'; }
# Info-level request completion lines in the API log, one compact JSON object per line.
api_info_lines() {
  compose logs --no-color --no-log-prefix api 2>/dev/null |
    jq -cR 'fromjson? | select(type == "object" and .event == "http.request" and .level >= 30)'
}
api_info_count() { api_info_lines | wc -l | tr -d ' '; }
psql_query() { compose exec -T postgres psql -U workaholyx -d workaholyx -Atc "$1"; }
container_state() { docker inspect --format '{{.State.ExitCode}} {{.State.OOMKilled}}' "$1"; }
up_wait() {
  local timeout=$1
  shift
  if ! compose up -d --quiet-pull --wait --wait-timeout "$timeout" "$@"; then
    compose ps -a
    compose logs --no-color --tail 30
    die "the services did not become healthy: $*"
  fi
}
run_migrate() {
  if ! compose --profile migrate run --rm -T --no-deps migrate >"$1" 2>&1; then
    cat "$1"
    die "migrate failed"
  fi
  cat "$1"
}

section "Preconditions"
for tool in docker jq curl git; do
  command -v "$tool" >/dev/null || die "$tool is required"
done
docker compose version
projects=$(docker compose ls --all --format json | jq -r '.[].Name')
if printf '%s\n' "$projects" | grep -qx 'workaholyx-ec2'; then
  die "the production project workaholyx-ec2 exists on this machine; never run the smoke test there"
fi
leftovers=$(
  docker ps -aq --filter "label=com.docker.compose.project=$PROJECT"
  docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT"
  docker network ls -q --filter "label=com.docker.compose.project=$PROJECT"
)
if [ -n "$leftovers" ]; then
  die "$PROJECT from an earlier run still exists; inspect it, then remove it with: docker compose -p $PROJECT down -v --remove-orphans"
fi
if ! pull_output=$(docker pull --quiet "$PREVIOUS_API_IMAGE" 2>&1); then
  printf '%s\n' "$pull_output" | tail -n 3 >&2
  die "cannot pull $PREVIOUS_API_IMAGE (the docker error is above): for an unauthorized answer run docker login ghcr.io with a token that has the read:packages scope; the image is linux/arm64 only"
fi
tmp=$(mktemp -d "${TMPDIR:-/tmp}/workaholyx-smoke.XXXXXX")

section "Build images for the native platform ($(docker version --format '{{.Server.Arch}}'))"
build() {
  local tag=$1 log="$tmp/build-${1%%:*}.log" started=$SECONDS
  shift
  if ! docker buildx build --load -f "$REPO_ROOT/apps/api/Dockerfile" -t "$tag" "$@" "$REPO_ROOT" >"$log" 2>&1; then
    tail -n 30 "$log"
    die "building $tag failed (last 30 lines above)"
  fi
  printf 'built %s in %ss: %s\n' "$tag" "$((SECONDS - started))" "$(docker image inspect --format '{{.Id}}' "$tag")"
}
build "$API_IMAGE"
build "$MIGRATE_IMAGE" --target migrate

# Fake values. RELEASE_SHA and the digests only satisfy compose.yml's interpolation:
# compose.local.yml replaces both image references.
release_sha=$(git -C "$REPO_ROOT" rev-parse HEAD)
api_digest=$(docker image inspect --format '{{.Id}}' "$API_IMAGE")
migrate_digest=$(docker image inspect --format '{{.Id}}' "$MIGRATE_IMAGE")
cat >"$tmp/smoke.env" <<EOF
RELEASE_SHA=$release_sha
API_DIGEST=$api_digest
MIGRATE_DIGEST=$migrate_digest
POSTGRES_PASSWORD=$SMOKE_DB_PASSWORD
SITE_ADDRESS=localhost
S3_REGION=us-east-1
S3_BUCKET_ATTACHMENTS=workaholyx-attachments-smoke
S3_BUCKET_OPERATIONS=$OPERATIONS_BUCKET
EMAILED_TOKEN_KEYS=$TOKEN_KEYS
EOF
name=$(compose config --format json | jq -r '.name')
[ "$name" = "$PROJECT" ] || die "the effective project name is $name, not $PROJECT"
compose config --quiet
owns_project=1

section "K0 static settings of compose.yml (production file alone; names and numbers only)"
# The model holds the fake password and key, so it stays in a variable and is never printed.
static=$(docker compose -p "$PROJECT" -f "$DEPLOY_DIR/compose.yml" --env-file "$tmp/smoke.env" \
  --profile migrate config --format json)
model() { jq -r "$1" <<<"$static"; }
names=$(model '[.services | to_entries[] | select(.key == "api" or .key == "worker" or .key == "migrate")
  | "\(.key)=\(.value.environment | keys | join(","))"] | sort | join(" ")')
check "environment names: $names" [ "$names" = "api=DATABASE_URL,EMAILED_TOKEN_KEYS,NODE_ENV,PUBLIC_ORIGIN,S3_BUCKET_ATTACHMENTS,S3_BUCKET_OPERATIONS,S3_REGION,TRUSTED_PROXY_ADDRESSES migrate=DATABASE_URL worker=DATABASE_URL,EMAILED_TOKEN_KEYS,NODE_ENV,PUBLIC_ORIGIN,S3_BUCKET_ATTACHMENTS,S3_BUCKET_OPERATIONS,S3_REGION" ]
origins=$(model '[.services.api.environment.PUBLIC_ORIGIN, .services.worker.environment.PUBLIC_ORIGIN] | join(" ")')
check "PUBLIC_ORIGIN of api and worker: $origins" [ "$origins" = "https://localhost https://localhost" ]
same=$(model '[.services.api.environment.EMAILED_TOKEN_KEYS, .services.worker.environment.EMAILED_TOKEN_KEYS]
  | map(. == "'"$TOKEN_KEYS"'") | join(" ")')
check "EMAILED_TOKEN_KEYS of api and worker equal the env file's (not printed): $same" [ "$same" = "true true" ]
members=$(model '[.services | to_entries[] | .key as $service | (.value.networks // {} | keys[]) | "\(.):\($service)"]
  | sort | join(" ")')
check "network members: $members" [ "$members" = "db:api db:migrate db:postgres db:worker edge:api edge:caddy egress:worker" ]
edge=$(model '"caddy \(.services.caddy.networks.edge.ipv4_address) in \(.networks.edge.ipam.config[0].subnet), dynamic \(.networks.edge.ipam.config[0].ip_range), db internal \(.networks.db.internal)"')
check "$edge" [ "$edge" = "caddy 10.250.0.10 in 10.250.0.0/24, dynamic 10.250.0.128/25, db internal true" ]
# bootstrap-host.sh drops traffic from Caddy's address to the instance metadata address; a Caddy that
# moves without it would reach the instance role again.
blocked=$(sed -n 's/^readonly CADDY_ADDRESS=//p' "$DEPLOY_DIR/bootstrap-host.sh")
caddy_address=$(model '.services.caddy.networks.edge.ipv4_address')
check "the metadata rule of bootstrap-host.sh names Caddy's address: $blocked, compose.yml $caddy_address" \
  [ "$blocked" = "$caddy_address" ]
# With raw sockets Caddy could send from another edge address and pass that rule.
caddy_cap_drop=$(model '.services.caddy.cap_drop // [] | join(",")')
check "caddy drops NET_RAW: cap_drop $caddy_cap_drop" [ "$caddy_cap_drop" = NET_RAW ]
# The unit must add the rule before Docker restarts containers at boot, chain and jump included.
unit_lines=$(sed -n '/^readonly METADATA_UNIT=/,/^WantedBy=docker.service"$/p' "$DEPLOY_DIR/bootstrap-host.sh" |
  grep -E '^(Before|After|Requires|ExecStart)=' | tr '\n' '|' || true)
# shellcheck disable=SC2016 # the unit text names the variable, not its value
expected_unit_lines='Before=docker.service|ExecStart=/bin/sh -c '"'"'iptables -w -N DOCKER-USER 2>/dev/null || true'"'"'|ExecStart=/bin/sh -c '"'"'iptables -w -C FORWARD -j DOCKER-USER 2>/dev/null || iptables -w -I FORWARD -j DOCKER-USER'"'"'|ExecStart=/bin/sh -c '"'"'iptables -w -C $METADATA_RULE 2>/dev/null || iptables -w -I $METADATA_RULE'"'"'|'
check "the metadata unit runs before Docker and creates the chain, the FORWARD jump and the rule" \
  [ "$unit_lines" = "$expected_unit_lines" ]
hardened=$(model '[.services | to_entries[] | select(.value.read_only == true) | "\(.key):\(.value.tmpfs | join(","))"] | sort | join(" ")')
check "read-only root with a /tmp tmpfs: $hardened" [ "$hardened" = "api:/tmp:size=16m,mode=1777 worker:/tmp:size=16m,mode=1777" ]
limits=$(model '[.services | to_entries[] | "\(.key)=\(.value.mem_limit)"] | sort | join(" ")')
check "memory limits in bytes: $limits" [ "$limits" = "api=402653184 caddy=134217728 migrate=402653184 postgres=536870912 worker=268435456" ]
logging=$(model '[.services[] | .logging | "\(.driver) \(.options["max-size"]) \(.options["max-file"])"] | unique | join(" | ")')
check "logging of every service: $logging" [ "$logging" = "json-file 10m 3" ]

section "Start in the deploy order: PostgreSQL, migrate, then caddy, api and worker"
up_wait 120 postgres
run_migrate "$tmp/migrate-1.log"
up_wait 180 caddy api worker
compose ps -a
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$tmp/root.crt" >/dev/null 2>&1 && break
  sleep 1
done
[ -s "$tmp/root.crt" ] || die "Caddy's local root certificate did not appear"
echo "curl trusts Caddy's local root certificate (copied from the caddy-data volume)"

section "K1 /health/live through Caddy"
request live https://localhost/health/live
body=$(cat "$tmp/live.body")
check "GET https://localhost/health/live: $status $body" [ "$status $body" = '200 {"status":"up"}' ]
request live-head -I https://localhost/health/live
check "HEAD https://localhost/health/live: $status" [ "$status" = 200 ]
# CAP_NET_RAW is bit 13 of the effective set; a value that is not 16 hex digits fails.
capeff=$(compose exec -T caddy sed -n 's/^CapEff:[[:space:]]*//p' /proc/1/status || true)
without_net_raw() { matches "$1" '^[0-9a-f]{16}$' && [ $((0x$1 & 0x2000)) = 0 ]; }
check "Caddy runs without CAP_NET_RAW: CapEff $capeff" without_net_raw "$capeff"

section "K2 everything else: 404 from Caddy, never reaching the API"
before=$(api_info_count)
# The last three are not /health/live but clean to it, or match it ignoring case.
for target in "GET /health/ready" "GET /" "GET /smoke-unknown-path" "POST /auth/login" \
  "POST /auth/register" "GET /me" "POST /me/google-link/start" "POST /health/live" \
  "GET /HEALTH/LIVE" "GET /health//live" "GET /health/ready/..%2flive"; do
  request blocked -X "${target%% *}" "https://localhost${target#* }"
  server=$(header blocked server)
  request_id=$(header blocked x-request-id)
  # The API sets X-Request-Id on every response, so its absence means the API never answered.
  check "$target: $status, Server: $server, X-Request-Id: ${request_id:-none}" \
    [ "$status $server ${request_id:-none}" = "404 Caddy none" ]
done
# Control: an unknown path sent to the API directly writes exactly one info line, after the lines
# the requests above would have written had they reached the API.
curl -sS --max-time 10 -o /dev/null http://127.0.0.1:3000/smoke-control-path
after=$before
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  after=$(api_info_count)
  [ "$after" -gt "$before" ] && break
  sleep 1
done
echo "control line: $(api_info_lines | tail -n 1)"
check "API info request lines: $before before, $after after the requests above and the control (expected +1)" \
  [ "$after" = $((before + 1)) ]

section "K3 HTTP redirects to HTTPS"
request redirect http://localhost/health/live
location=$(header redirect location)
check "GET http://localhost/health/live: $status to $location" [ "$status $location" = "308 https://localhost/health/live" ]

section "K4 published ports"
compose ps
for target in "caddy 80" "caddy 443" "api 3000" "postgres 5432"; do
  # shellcheck disable=SC2086 # service and port are two arguments
  printf 'docker compose port %s: %s\n' "$target" "$(compose port $target 2>&1 || true)"
done
ps_json=$(compose ps --format json | jq -s 'flatten')
published=$(jq -r '[.[] | .Service as $s | (.Publishers // [])[] | select(.PublishedPort > 0)
  | "\($s):\(.PublishedPort)->\(.TargetPort)"] | unique | join(" ")' <<<"$ps_json")
check "published ports: $published" [ "$published" = "api:3000->3000 caddy:443->443 caddy:80->80" ]
api_hosts=$(jq -r '[.[] | select(.Service == "api") | (.Publishers // [])[] | select(.PublishedPort > 0)
  | .URL] | unique | join(" ")' <<<"$ps_json")
check "api is published on $api_hosts only" [ "$api_hosts" = 127.0.0.1 ]
# Docker's port bindings are the host's only way in; a TCP probe of 127.0.0.1:5432 would not tell
# this PostgreSQL from one installed on the host. For an unpublished port `port` prints ":0"
# (Engine 29) or fails with "no port 5432/tcp ..." (Engine 25); the bindings are {} either way.
unpublished() { [ "$1" = "{}" ] && { [ "$2" = ":0" ] || [[ $2 == *"no port 5432"* ]]; }; }
postgres_port=$(compose port postgres 5432 2>&1 || true)
bindings=$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$(compose ps -q postgres)")
check "PostgreSQL is unreachable from the host: port bindings $bindings, docker compose port postgres 5432: $postgres_port" \
  unpublished "$bindings" "$postgres_port"

section "K5 /health/ready on 127.0.0.1:3000"
request ready http://127.0.0.1:3000/health/ready
# No REDIS_URL here, as on the host: realtime is not_configured.
ready=$(jq -c '{status, database: .checks.database.status, storage: .checks.storage.status, realtime: .checks.realtime.status}' "$tmp/ready.body" 2>/dev/null || true)
check "GET http://127.0.0.1:3000/health/ready: $status $ready" \
  [ "$status $ready" = '200 {"status":"ready","database":"up","storage":"up","realtime":"not_configured"}' ]

# own_routes <label>: the API's own routes on 127.0.0.1:3000, run for the head image (K11) and again for
# the previous release (K17), with the same expectations.
own_routes() {
  local label=$1
  # envelope <name>: status, code and the sorted field paths of that response's JSON body (an error
  # that names no field has field null, which is left out).
  envelope() { jq -c '{status, code, fields: ([.errors[]?.field | strings] | sort)}' "$tmp/$1.body" 2>/dev/null || true; }
  request login -X POST -H 'Content-Type: application/json' --data '{}' http://127.0.0.1:3000/auth/login
  check "[$label] POST /auth/login {}: $status $(envelope login)" \
    [ "$status $(envelope login)" = '400 {"status":400,"code":"VALIDATION_ERROR","fields":["body.email","body.password"]}' ]
  # The origin check compares with PUBLIC_ORIGIN, so these two show the value the API received.
  request own-origin -X POST -H 'Origin: https://localhost' -H 'Content-Type: application/json' --data '{}' \
    http://127.0.0.1:3000/auth/login
  check "[$label] POST /auth/login from Origin https://localhost (PUBLIC_ORIGIN): $status" [ "$status" = 400 ]
  request other-origin -X POST -H 'Origin: https://smoke-other-origin.invalid' -H 'Content-Type: application/json' \
    --data '{}' http://127.0.0.1:3000/auth/login
  check "[$label] POST /auth/login from another origin: $status $(envelope other-origin)" \
    [ "$status $(envelope other-origin)" = '403 {"status":403,"code":"FORBIDDEN","fields":[]}' ]
  request me http://127.0.0.1:3000/me
  check "[$label] GET /me without a session: $status $(envelope me)" \
    [ "$status $(envelope me)" = '401 {"status":401,"code":"UNAUTHENTICATED","fields":[]}' ]
  # No GOOGLE_CLIENT_ID in this environment: the Google routes are off.
  request google -X POST -H 'Content-Type: application/json' --data '{}' http://127.0.0.1:3000/auth/google
  check "[$label] POST /auth/google without GOOGLE_CLIENT_ID: $status $(envelope google)" \
    [ "$status $(envelope google)" = '404 {"status":404,"code":"NOT_FOUND","fields":[]}' ]
}

section "K11 the API's own routes on 127.0.0.1:3000"
own_routes "head"

section "K12 jose loads in the runtime image"
# jose is an ES module that the compiled CommonJS loads with require(); the API would not start
# without it, and this names the cause directly.
verifier=$(compose exec -T api node -e \
  "process.stdout.write(typeof require('./dist/modules/identity/google-id-token.js').verifyGoogleIdToken)" \
  2>/dev/null || true)
check "the compiled Google verifier loads: verifyGoogleIdToken is a $verifier" [ "$verifier" = function ]

section "K13 the worker sends no email in this environment"
disabled=$(compose logs --no-color --no-log-prefix worker 2>/dev/null |
  jq -cR 'fromjson? | select(type == "object" and .event == "email.disabled")' | wc -l | tr -d ' ')
check "email.disabled lines in the worker log (no SMTP_URL): $disabled" [ "$disabled" = 1 ]

section "K14 and K15 a startup failure stops the API and the worker with a JSON log line only"
# bounded <stdout file> <stderr file> <command...>: runs the command and sets $code to its exit
# code; a command still running after 60 s is stopped and reported.
bounded() {
  local out=$1 err=$2 pid waited=0
  shift 2
  "$@" >"$out" 2>"$err" &
  pid=$!
  while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt 60 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    code="still running after 60 s"
  else
    code=0
    wait "$pid" || code=$?
  fi
}
# Straight from the image with no network, so stdout and stderr stay apart: a startup error must
# reach stdout as JSON, never Node's own output with the stack and the cause on stderr.
readonly UNREACHABLE_DB=postgresql://workaholyx:smokeUnreachableNotSecret@127.0.0.1:1/workaholyx
# start_failing <check name> <entry> <key ring> <problem prefix> <text that must not appear>
start_failing() {
  local base="$tmp/$1-$2" lines other stderr leaked
  bounded "$base.out" "$base.err" docker run --rm --network none -e "DATABASE_URL=$UNREACHABLE_DB" \
    -e S3_REGION=us-east-1 -e S3_BUCKET_ATTACHMENTS=workaholyx-attachments-smoke \
    -e "S3_BUCKET_OPERATIONS=$OPERATIONS_BUCKET" -e PUBLIC_ORIGIN=https://localhost -e "EMAILED_TOKEN_KEYS=$3" "$API_IMAGE" node "dist/$2.js"
  lines=$(jq -cR --arg prefix "$4" 'fromjson? | select(type == "object" and .msg == "startup.failed")
    | select(.problem | startswith($prefix))' "$base.out" | wc -l | tr -d ' ')
  other=$(jq -cR 'fromjson? // "not json" | select(type != "object")' "$base.out" | wc -l | tr -d ' ')
  stderr=$(wc -l <"$base.err" | tr -d ' ')
  leaked=$(cat "$base.out" "$base.err" | grep -cF "$5" || true)
  check "$1 dist/$2.js: exit $code, startup.failed lines \"$4...\" $lines, lines that are not JSON $other, stderr lines $stderr, secret text $leaked" \
    [ "$code $((lines > 0)) $other $stderr $leaked" = "1 1 0 0 0" ]
}
for entry in main worker; do
  # K14: the padded key ring; the message names the variable, never a part of the key.
  start_failing K14 "$entry" "$BAD_TOKEN_KEYS" "Invalid environment: EMAILED_TOKEN_KEYS (invalid: " \
    "${TOKEN_KEYS:10:20}"
  # K15: a valid key ring and no database.
  start_failing K15 "$entry" "$TOKEN_KEYS" "Cannot connect to the database: " smokeUnreachableNotSecret
done

section "K6 the API adopts Caddy's request ID"
request id-caddy https://localhost/health/live
request_id=$(header id-caddy x-request-id)
check "through Caddy: X-Request-Id $request_id is Caddy's UUIDv4" matches "$request_id" "$UUID_V4"
request id-client -H "X-Request-Id: $CLIENT_ID" https://localhost/health/live
request_id=$(header id-client x-request-id)
check "through Caddy with X-Request-Id $CLIENT_ID: replaced by Caddy's $request_id" matches "$request_id" "$UUID_V4"
request id-direct -H "X-Request-Id: $CLIENT_ID" http://127.0.0.1:3000/health/live
request_id=$(header id-direct x-request-id)
check "directly on 127.0.0.1:3000 (untrusted peer): $CLIENT_ID not adopted, the API's own UUIDv7 $request_id" \
  matches "$request_id" "$UUID_V7"

section "K7 no info line for successful probes"
api_id=$(compose ps -q api)
health_runs=$(docker inspect "$api_id" | jq '.[0].State.Health.Log | length')
probe_lines=$(api_info_lines | jq -c 'select(.route == "/health/live" or .route == "/health/ready")' | wc -l | tr -d ' ')
check "$probe_lines info lines for /health/live and /health/ready after the probes above and the healthcheck ($health_runs recent results kept)" \
  [ "$probe_lines" = 0 ]

section "K8 all services healthy, worker heartbeat"
states=$(compose ps -a --format json | jq -s -r 'flatten
  | map("\(.Service)=\(if .State == "exited" then "exited(\(.ExitCode))" else .Health end)") | sort | join(" ")')
check "$states" [ "$states" = "api=healthy caddy=healthy minio-init=exited(0) minio=healthy postgres=healthy worker=healthy" ]
worker_id=$(compose ps -q worker)
healthcheck=$(docker inspect --format '{{json .Config.Healthcheck.Test}}' "$worker_id")
check "worker healthcheck: $healthcheck" [ "$healthcheck" = "$WORKER_HEALTHCHECK" ]
first=$(compose exec -T worker stat -c %Y /tmp/workaholyx-worker-ready)
latest=$first
for attempt in $(seq 1 20); do
  sleep 1
  latest=$(compose exec -T worker stat -c %Y /tmp/workaholyx-worker-ready)
  [ "$latest" -gt "$first" ] && break
done
last_exit=$(docker inspect "$worker_id" | jq '.[0].State.Health.Log[-1].ExitCode')
check "readiness file refreshed (mtime $first to $latest), last worker healthcheck exit $last_exit" \
  [ "$((latest > first)) $last_exit" = "1 0" ]
worker_memory=$(docker stats --no-stream --format '{{.MemUsage}} ({{.MemPerc}})' "$worker_id")
echo "worker memory after start: $worker_memory (docker stats --no-stream --format '{{.MemUsage}} ({{.MemPerc}})' <worker>)"
check "worker memory against its 256 MiB limit: $worker_memory" matches "$worker_memory" '^[0-9.]+[KMG]i?B / 256MiB \('
echo "memory (informational; limits are initial values):"
# shellcheck disable=SC2046 # one argument per container ID
docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}' $(compose ps -q)
# The api healthcheck must be able to fail: with PostgreSQL stopped, readiness answers 503 and the
# configured test command exits 1. The 503 also shows the api was still running for the exec.
api_test=$(docker inspect --format '{{index .Config.Healthcheck.Test 3}}' "$api_id")
compose stop postgres
request ready-down http://127.0.0.1:3000/health/ready
api_check=0
docker exec "$api_id" node -e "$api_test" || api_check=$?
check "PostgreSQL stopped: /health/ready $status, api healthcheck command exit $api_check" \
  [ "$status $api_check" = "503 1" ]
up_wait 180 postgres caddy api worker

section "K10 (first part) migrations applied"
migrations=$(psql_query "$MIGRATIONS_SQL")
folders=$(find "$REPO_ROOT/apps/api/prisma/migrations" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
check "_prisma_migrations: ${migrations%% *} applied rows for $folders migration folders (fingerprint ${migrations#* })" \
  [ "${migrations%% *}" = "$folders" ]

section "K9 docker compose stop"
started=$SECONDS
compose stop
elapsed=$((SECONDS - started))
for service in caddy api worker postgres minio; do
  printf '%s: exit code and OOM-killed: %s\n' "$service" "$(container_state "$(compose ps -aq "$service")")"
done
stopped="$(container_state "$api_id"), $(container_state "$worker_id"), $([ "$elapsed" -lt 30 ] && echo in time || echo late)"
check "api and worker exit 0, not OOM-killed, whole stop ${elapsed}s within the 30 s grace period: $stopped" \
  [ "$stopped" = "0 false, 0 false, in time" ]

section "K10 a second start keeps the database"
postgres_before=$(compose ps -aq postgres)
# Recreated with fresh anonymous volumes: the data can only come from the named volume.
up_wait 120 --force-recreate --renew-anon-volumes postgres
postgres_after=$(compose ps -q postgres)
check "PostgreSQL container recreated: ${postgres_before:0:12} to ${postgres_after:0:12}" [ "$postgres_before" != "$postgres_after" ]
run_migrate "$tmp/migrate-2.log"
check "the second migrate applied nothing" grep -q 'No pending migrations to apply' "$tmp/migrate-2.log"
up_wait 180 caddy api worker
again=$(psql_query "$MIGRATIONS_SQL")
check "_prisma_migrations unchanged: $migrations to $again" [ "$again" = "$migrations" ]

section "K16 backup.sh against this stack, with the AWS CLI replaced by a shim that uploads to MinIO"
minio_id=$(compose ps -q minio)
postgres_id=$(compose ps -q postgres)
# mc_local <mc arguments...>: mc inside the MinIO container, with the smoke stack's fake credentials.
mc_local() {
  docker exec -i -e MC_HOST_local=http://smoke-minio-user:smoke-minio-password-not-secret@localhost:9000 \
    "$minio_id" mc "$@"
}
mkdir "$tmp/bin" "$tmp/backup-tmp"
shim_log=$tmp/aws-shim.log
: >"$shim_log"
# Records every call (arguments, the source file and its mode while it exists), fails on demand,
# refuses a put with If-None-Match: * to a key that exists (what S3 answers with 412; this shim, not
# MinIO or S3, decides here), otherwise copies the file into the MinIO container and uploads it to
# the same key. Not `mc pipe`:
# it buffers a stream of unknown size and the 256 MiB limit of this MinIO kills it (exit 137, no
# message) now and then, right after MinIO restarts; `mc cp` of a file of known size does not. The
# copied file keeps the mode 600 of the dump and belongs to root there, so mc runs as root.
cat >"$tmp/bin/aws" <<'SHIM'
#!/usr/bin/env bash
set -euo pipefail
[ "${1:-} ${2:-}" = "s3api put-object" ] || { printf 'unexpected call: %s\n' "$*" >&2; exit 2; }
args=$*
shift 2
bucket="" key="" body="" condition=""
while [ $# -gt 0 ]; do
  case $1 in
    --bucket) bucket=$2 ;;
    --key) key=$2 ;;
    --body) body=$2 ;;
    --if-none-match) condition=$2 ;;
  esac
  shift 2
done
{ printf 'args %s\n' "$args"; printf 'src %s\n' "$body"; printf 'mode %s\n' "$(ls -ln "$body")"; printf 'condition %s\n' "$condition"; } >>"$AWS_SHIM_LOG"
[ -z "${AWS_SHIM_FAIL:-}" ] || exit 1
mc_run() {
  docker exec -u 0 -e MC_HOST_local=http://smoke-minio-user:smoke-minio-password-not-secret@localhost:9000 \
    "$AWS_SHIM_MINIO" mc --quiet "$@"
}
if [ "$condition" = '*' ] && mc_run stat "local/$bucket/$key" >/dev/null 2>&1; then exit 1; fi
docker cp "$body" "$AWS_SHIM_MINIO:/tmp/backup-upload.bin"
mc_run cp /tmp/backup-upload.bin "local/$bucket/$key"
SHIM
chmod +x "$tmp/bin/aws"
# run_backup <env file> <fail: any text makes the shim's upload fail, empty lets it succeed> [backup.sh
# arguments...]: runs backup.sh with the shim first on PATH and its own TMPDIR; sets $code, and the
# output goes to $tmp/backup.out.
run_backup() {
  local env_file=$1 fail=$2
  shift 2
  code=0
  PATH="$tmp/bin:$PATH" TMPDIR="$tmp/backup-tmp" AWS_SHIM_LOG="$shim_log" AWS_SHIM_MINIO="$minio_id" \
    AWS_SHIM_FAIL="$fail" "$DEPLOY_DIR/backup.sh" --project "$PROJECT" --env-file "$env_file" "$@" \
    >"$tmp/backup.out" 2>&1 || code=$?
}
shim_calls() { grep -c '^args ' "$shim_log" || true; }
backup_keys() { mc_local ls --json --recursive "local/$OPERATIONS_BUCKET/backups/" | jq -r '.key'; }

before=$(psql_query "$DB_NOW_SQL")
run_backup "$tmp/smoke.env" ""
after=$(psql_query "$DB_NOW_SQL")
cat "$tmp/backup.out"
check "backup.sh exits 0 with the shim" [ "$code" = 0 ]
keys=$(backup_keys)
name=${keys##*/}
check "exactly one object under backups/: $name" [ "$(printf '%s' "$keys" | grep -c .)" = 1 ]
started="" finished=""
if [[ $name =~ $BACKUP_KEY ]]; then
  started=${BASH_REMATCH[1]}
  finished=${BASH_REMATCH[2]}
fi
check "key <startedAt>--<finishedAt>.dump in compact UTC with microseconds" [ -n "$started" ]
ordered=bad
if [ -n "$started" ] && ! [[ $started < $before ]] && [[ $started < $finished ]] && ! [[ $after < $finished ]]; then
  ordered=ok
fi
check "database clock: $before <= startedAt $started < finishedAt $finished <= $after" [ "$ordered" = ok ]
restore_list=$(mc_local cat "local/$OPERATIONS_BUCKET/backups/$name" | docker exec -i "$postgres_id" pg_restore --list 2>&1 || true)
check "the dump restores: pg_restore --list names _prisma_migrations" grep -q '_prisma_migrations' <<<"$restore_list"
source_file=$(sed -n 's/^src //p' "$shim_log" | tail -n 1)
gone=bad
if [ -n "$source_file" ] && ! [ -e "$source_file" ]; then gone=ok; fi
check "the temporary file is gone: $(basename "$source_file")" [ "$gone" = ok ]
check "the temporary directory is empty" [ -z "$(ls -A "$tmp/backup-tmp")" ]
check "the upload is a put-object that names If-None-Match: *, so S3 refuses an overwrite of the key" \
  [ "$(sed -n 's/^condition //p' "$shim_log" | tail -n 1)" = '*' ]
mode=$(sed -n 's/^mode //p' "$shim_log" | tail -n 1)
check "the temporary file was mode 600 while it existed: ${mode%% *}" [ "${mode%% *}" = "-rw-------" ]
check "the database password is in neither the output nor the shim's arguments" \
  [ "$(cat "$tmp/backup.out" "$shim_log" | grep -cF "$SMOKE_DB_PASSWORD" || true)" = 0 ]

calls=$(shim_calls)
run_backup "$tmp/smoke.env" fail
failed=bad
if [ "$code" != 0 ] && [ "$(shim_calls)" = $((calls + 1)) ] && [ -z "$(ls -A "$tmp/backup-tmp")" ] &&
  [ "$(backup_keys | grep -c .)" = 1 ]; then
  failed=ok
fi
check "a failing upload: exit $code (not 0), the shim was called, no temporary file left, still one object" \
  [ "$failed" = ok ]
grep -v '^S3_BUCKET_OPERATIONS=' "$tmp/smoke.env" >"$tmp/no-bucket.env"
calls=$(shim_calls)
run_backup "$tmp/no-bucket.env" ""
refused=bad
if [ "$code" != 0 ] && grep -q 'S3_BUCKET_OPERATIONS' "$tmp/backup.out" && [ "$(shim_calls)" = "$calls" ]; then
  refused=ok
fi
check "an env file without S3_BUCKET_OPERATIONS: exit $code, the variable named, nothing uploaded" [ "$refused" = ok ]

timer=$DEPLOY_DIR/workaholyx-backup.timer
scheduled=bad
if grep -Fxq 'OnCalendar=*-*-* 00/8:00:00 UTC' "$timer" && grep -Fxq 'Persistent=true' "$timer"; then scheduled=ok; fi
check "the timer runs at 00, 08 and 16 UTC and is persistent" [ "$scheduled" = ok ]
if command -v systemd-analyze >/dev/null; then
  check "systemd-analyze accepts the calendar" systemd-analyze calendar '*-*-* 00/8:00:00 UTC'
fi
check "the service ends a hung run after an hour (a oneshot has no limit by default)" \
  grep -Fxq 'TimeoutStartSec=1h' "$DEPLOY_DIR/workaholyx-backup.service"

# The timer's catch-up run after a reboot can start before PostgreSQL is healthy.
compose stop postgres >/dev/null
calls=$(shim_calls)
objects=$(backup_keys | grep -c .)
run_backup "$tmp/smoke.env" "" --wait 3
gave_up=bad
if [ "$code" != 0 ] && grep -q 'no healthy postgres container' "$tmp/backup.out" && [ "$(shim_calls)" = "$calls" ] &&
  [ -z "$(ls -A "$tmp/backup-tmp")" ]; then
  gave_up=ok
fi
check "PostgreSQL stopped, --wait 3: exit $code (not 0), 'no healthy postgres container', nothing uploaded, no temporary file" \
  [ "$gave_up" = ok ]
( run_backup "$tmp/smoke.env" "" --wait 90; echo "$code" >"$tmp/backup.code" ) &
waiting=$!
sleep 5
compose start postgres >/dev/null
wait "$waiting"
caught_up=bad
if [ "$(cat "$tmp/backup.code")" = 0 ] && [ "$(backup_keys | grep -c .)" = $((objects + 1)) ]; then caught_up=ok; fi
check "PostgreSQL started 5 s into --wait 90: the run waited for it, exit $(cat "$tmp/backup.code"), one more object" \
  [ "$caught_up" = ok ]
# A container that runs but is not healthy is no source: a stand-in with the same labels in another
# project, whose healthcheck always fails, removes itself when stopped.
unhealthy_id=$(docker run -d --rm --stop-timeout 1 --network none \
  --label com.docker.compose.project=workaholyx-smoke-unhealthy --label com.docker.compose.service=postgres \
  --health-cmd 'exit 1' --health-interval 1s --entrypoint sleep \
  "$(docker inspect --format '{{.Image}}' "$postgres_id")" 600)
calls=$(shim_calls)
run_backup "$tmp/smoke.env" "" --project workaholyx-smoke-unhealthy --wait 4
docker stop "$unhealthy_id" >/dev/null
ignored=bad
if [ "$code" != 0 ] && grep -q 'no healthy postgres container' "$tmp/backup.out" && [ "$(shim_calls)" = "$calls" ]; then
  ignored=ok
fi
check "a running container whose healthcheck fails is not used: exit $code, 'no healthy postgres container', nothing uploaded" \
  [ "$ignored" = ok ]

section "K17 rollback: the previous release's API and worker on the head schema"
# compose.yml pins the head images; this file puts the previous release's API image under both
# services. The database keeps every head migration (K10). This is the state every deploy passes
# through, between the migration and the start of the new release. The operator's rollback (the
# runbook's rollback step) is allowed only across identical migrations and runs the earlier release's
# own migrate, so it never reaches this state; this section runs no migrate of the previous release.
cat >"$tmp/previous.yml" <<EOF
services:
  api:
    image: $PREVIOUS_API_IMAGE
  worker:
    image: $PREVIOUS_API_IMAGE
EOF
override=$tmp/previous.yml
up_wait 180 postgres caddy api worker
previous_id=$(docker image inspect --format '{{.Id}}' "$PREVIOUS_API_IMAGE")
for service in api worker; do
  container=$(compose ps -q "$service")
  revision=$(docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$container")
  check "$service runs the previous release's image: revision ${revision:0:12}, image ${previous_id:7:12}" \
    [ "$revision $(docker inspect --format '{{.Image}}' "$container")" = "$PREVIOUS_RELEASE $previous_id" ]
done
check "the database still holds every head migration: $(psql_query "$MIGRATIONS_SQL")" \
  [ "$(psql_query "$MIGRATIONS_SQL")" = "$again" ]
states=$(compose ps -a --format json | jq -s -r 'flatten
  | map(select(.Service == "api" or .Service == "worker") | "\(.Service)=\(.Health)") | sort | join(" ")')
check "$states" [ "$states" = "api=healthy worker=healthy" ]
request live-previous https://localhost/health/live
check "GET https://localhost/health/live: $status" [ "$status" = 200 ]
request ready-previous http://127.0.0.1:3000/health/ready
ready=$(jq -c '{status, database: .checks.database.status, storage: .checks.storage.status}' "$tmp/ready-previous.body" 2>/dev/null || true)
check "GET http://127.0.0.1:3000/health/ready: $status $ready" \
  [ "$status $ready" = '200 {"status":"ready","database":"up","storage":"up"}' ]
own_routes "previous release"

section "K18 every migration since the previous release is additive"
check "check-migrations.sh $PREVIOUS_RELEASE" "$DEPLOY_DIR/check-migrations.sh" "$PREVIOUS_RELEASE"

section "Result"
if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "all checks passed"
