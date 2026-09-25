# Error Log: ERR-002 — Compose volume name collided with an older project's PostgreSQL 16 data

**Date:** 2026-09-25
**Context:** Phase B0, task B0.2 (local infrastructure), `docker-compose.yml`
**Severity:** Major

## 1. Symptom

The first `docker compose up -d` left the `postgres` container in `Exited (1)` with one log line:

```
mkdir: cannot create directory '/var/lib/postgresql': Permission denied
```

The same run printed `Volume workaholyx_minio-data Created` but no such line for `workaholyx_postgres-data`.

## 2. Root Cause

Compose names volumes `<project>_<volume>`. The project name `workaholyx` and the volume name `postgres-data` matched an earlier, unrelated Compose setup on this machine (volume created 2026-09-01, with labels for project `workaholyx`). Compose reused that volume silently. It held a PostgreSQL 16 data directory owned by uid 70 (alpine image), so the PostgreSQL 18 Debian entrypoint could not lay out its own `18/docker` data directory there. The agent had assumed that a volume name in a new Compose file is a new volume.

A second, unrelated failure in the same run: the MinIO healthcheck piped into `grep`, which the Chainguard image does not contain (`bash: line 1: grep: command not found`, exit 127), so `minio` stayed unhealthy.

## 3. How It Was Found

`docker compose up` output listed only `minio-data` as created. `docker volume inspect` showed the older creation date and labels; a read-only `busybox` mount showed `PG_VERSION` = `16` plus the empty `18/docker` folder the failed start had added. The MinIO failure came from `docker inspect … .State.Health.Log`.

## 4. Fix Applied

- The volume is now `postgres-18-data` (the PostgreSQL major version is part of the name, because a major upgrade needs a new data directory anyway).
- The empty `18/docker` folder that the failed start created in the old volume was removed after checking it was empty; the old volume's PostgreSQL 16 data was not touched, and neither were the other pre-existing `workaholyx_*` volumes.
- The MinIO probe uses bash builtins only (`/dev/tcp`, `read`, `[[ ]]`).

See the [B0.2 handoff](../tasks/2026-09-25-B0.2-local-infrastructure.md).

## 5. Lesson Learned

A Compose volume is keyed only by project and volume name, and an existing volume wins without a warning. Also, a distroless or minimal image cannot be assumed to have `curl`, `grep` or `wget` for healthchecks.

## 6. Prevention

- Before the first `up` of a new or changed Compose file, run `docker volume ls --filter label=com.docker.compose.project=workaholyx` and check whether every volume it lists is expected.
- Keep the database major version in the volume name.
- Write healthchecks against binaries confirmed in the image (`docker create` + `docker export | tar -t`, or run the probe once by hand).
