#!/usr/bin/env bash
# Database backup (System Design §5.3), run by workaholyx-backup.timer as root on the EC2 host:
#   backup.sh [--project <compose project>] [--env-file <app.env>] [--wait <seconds>]
# It dumps the database with pg_dump in custom format, run inside the PostgreSQL container, into a
# mode-600 temporary file and uploads it with the host's AWS CLI (s3api put-object) to
#   s3://<S3_BUCKET_OPERATIONS>/backups/<startedAt>--<finishedAt>.dump
# (UTC, basic format with microseconds, e.g. 20261218T095712.123456Z), then removes the file on
# every exit. Both times come from the database clock: startedAt is read before pg_dump, so it is
# no later than the dump's snapshot, and the age of a backup is measured from it; finishedAt is read
# after, so it is no earlier than any commit the dump holds, and a restore's snapshot-time rule
# uses it (System Design §4.8.1, §5.4.4). A failure exits non-zero with its reason on stderr, which
# lands in the journal of systemd; there is no retry, the next timer run is the retry. The one wait
# is for PostgreSQL to be healthy (--wait, default 120 s): after a reboot the timer's catch-up run
# (Persistent=true) starts as soon as Docker is up, which is before the database accepts
# connections, and a failed catch-up would leave the newest backup up to eight hours older.
# The put names If-None-Match: * so S3 refuses a write to a key that exists: the instance role may
# put any key under backups/, and without the condition a second put to a backup's key would make
# the original a noncurrent version that the bucket's lifecycle rule deletes a day later. The
# runbook's policy makes the same condition mandatory for the role. shortcut: put-object is one
# request of at most 5 GiB (the high-level copy would split a larger dump into parts and cannot name
# the condition), upgrade to a multipart upload before a dump nears that size; the CLI must know
# --if-none-match (checked in the runbook's install step).
# app.env is only read with sed, never sourced, so its secrets stay out of this process.
set -euo pipefail

project=workaholyx-ec2
env_file=/srv/workaholyx/app.env
wait_seconds=120

die() {
  printf 'ERROR %s\n' "$*" >&2
  exit 1
}
usage() {
  printf 'usage: backup.sh [--project <compose project>] [--env-file <app.env>] [--wait <seconds>]\n' >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case $1 in
    --project)
      [ $# -ge 2 ] || usage
      project=$2
      shift 2
      ;;
    --env-file)
      [ $# -ge 2 ] || usage
      env_file=$2
      shift 2
      ;;
    --wait)
      [ $# -ge 2 ] && [[ $2 =~ ^[0-9]+$ ]] || usage
      wait_seconds=$2
      shift 2
      ;;
    *) usage ;;
  esac
done

# env_value <name>: the last assignment of that name in the env file.
env_value() { sed -n "s/^$1=//p" "$env_file" | tail -n 1; }

[ -r "$env_file" ] || die "cannot read $env_file"
bucket=$(env_value S3_BUCKET_OPERATIONS)
region=$(env_value S3_REGION)
[ -n "$bucket" ] || die "S3_BUCKET_OPERATIONS is not set in $env_file"
[ -n "$region" ] || die "S3_REGION is not set in $env_file"
[[ $bucket =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || die "S3_BUCKET_OPERATIONS is not an S3 bucket name"
for tool in aws docker; do
  command -v "$tool" >/dev/null || die "$tool is missing"
done

# The healthy postgres container, waited for up to --wait seconds. More than one makes the dump's
# source a guess, so that fails at once instead of waiting.
deadline=$((SECONDS + wait_seconds))
while :; do
  container=$(docker ps -q --filter "label=com.docker.compose.project=$project" \
    --filter label=com.docker.compose.service=postgres --filter health=healthy)
  [[ $container != *$'\n'* ]] || die "more than one healthy postgres container in the project $project"
  [ -z "$container" ] || break
  [ "$SECONDS" -lt "$deadline" ] || die "no healthy postgres container in the project $project within $wait_seconds s"
  sleep 2
done

umask 077
tmpfile=$(mktemp "${TMPDIR:-/tmp}/workaholyx-backup.XXXXXX")
trap 'rm -f "$tmpfile"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Local socket as the image's only role: no password is used or printed.
db_now() {
  docker exec -i "$container" psql -U workaholyx -d workaholyx -Atq <<'SQL'
SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS.US"Z"');
SQL
}

started=$(db_now) || die "cannot read the database clock"
docker exec "$container" pg_dump -U workaholyx -d workaholyx -Fc >"$tmpfile" || die "pg_dump failed"
finished=$(db_now) || die "cannot read the database clock"
[ -s "$tmpfile" ] || die "pg_dump wrote nothing"

key=backups/${started}--${finished}.dump
aws s3api put-object --bucket "$bucket" --key "$key" --body "$tmpfile" --if-none-match '*' \
  --region "$region" >/dev/null || die "upload failed"
printf 'backup.uploaded key=%s\n' "$key"
