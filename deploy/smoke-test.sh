#!/usr/bin/env bash
# Local smoke test of the production stack (compose.yml with compose.local.yml), before any host
# exists. It builds both images for the native platform, starts the stack as the project
# workaholyx-ec2-smoke in the deploy order (PostgreSQL, migrate, then the rest), checks routing,
# published ports, health, request IDs, probe logging, graceful stop and database durability, and on
# every exit removes that project with its volumes. Needs docker with Compose v2, jq, curl and git;
# binds host ports 80, 443 and 127.0.0.1:3000 while it runs. Exits 0 only if every check passed.
# Runs under bash 3.2 (macOS) and bash 5.
set -euo pipefail

readonly PROJECT=workaholyx-ec2-smoke
readonly API_IMAGE=workaholyx-api:smoke
readonly MIGRATE_IMAGE=workaholyx-migrate:smoke
DEPLOY_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$DEPLOY_DIR/.." && pwd)
readonly DEPLOY_DIR REPO_ROOT

# Caddy's {http.request.uuid} is a UUIDv4; the API generates only UUIDv7.
readonly UUID_V4='^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
readonly UUID_V7='^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
readonly CLIENT_ID=client-supplied-id-0001
readonly WORKER_HEALTHCHECK='["CMD-SHELL","test -n \"$(find /tmp/workaholyx-worker-ready -mmin -0.5)\""]'
readonly MIGRATIONS_SQL="SELECT count(*) || ' ' || coalesce(md5(string_agg(id || ':' || finished_at::text, ',' ORDER BY id)), '-') FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL"

failures=0
owns_project=0
tmp=""
status=""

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
    --env-file "$tmp/smoke.env" "$@"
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
POSTGRES_PASSWORD=smokeDbPasswordNotSecret0001
SITE_ADDRESS=localhost
S3_REGION=us-east-1
S3_BUCKET_ATTACHMENTS=workaholyx-attachments-smoke
EOF
name=$(compose config --format json | jq -r '.name')
[ "$name" = "$PROJECT" ] || die "the effective project name is $name, not $PROJECT"
compose config --quiet
owns_project=1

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

section "K2 everything else: 404 from Caddy, never reaching the API"
before=$(api_info_count)
# The last three are not /health/live but clean to it, or match it ignoring case.
for target in "GET /health/ready" "GET /" "GET /smoke-unknown-path" "POST /health/live" \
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
# this PostgreSQL from one installed on the host. `port` prints ":0" for an unpublished port.
postgres_port=$(compose port postgres 5432 2>&1 || true)
bindings=$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$(compose ps -q postgres)")
check "PostgreSQL is unreachable from the host: port bindings $bindings, docker compose port postgres 5432: $postgres_port" \
  [ "$bindings $postgres_port" = "{} :0" ]

section "K5 /health/ready on 127.0.0.1:3000"
request ready http://127.0.0.1:3000/health/ready
ready=$(jq -c '{status, database: .checks.database.status, storage: .checks.storage.status}' "$tmp/ready.body" 2>/dev/null || true)
check "GET http://127.0.0.1:3000/health/ready: $status $ready" \
  [ "$status $ready" = '200 {"status":"ready","database":"up","storage":"up"}' ]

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

section "Result"
if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "all checks passed"
