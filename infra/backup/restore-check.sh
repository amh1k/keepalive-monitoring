#!/usr/bin/env bash
# Restore check (D44, DATABASE 6): restores a keepalive-backup dump into a throwaway TimescaleDB
# container and prints "<table> <count>" for the core tables. Needs Docker.
# Usage: restore-check.sh <dump-file>
# This is also the manual restore procedure: create the database and the extension, run
# timescaledb_pre_restore(), pg_restore --no-owner --no-privileges, then timescaledb_post_restore().
set -euo pipefail

dump=${1:?usage: restore-check.sh <dump-file>}
[[ -r $dump ]] || { echo "cannot read $dump" >&2; exit 1; }
image=${KA_RESTORE_IMAGE:-timescale/timescaledb-ha:pg16}

name="ka-restore-check-$$"
docker run -d --name "$name" -e POSTGRES_PASSWORD=restore "$image" >/dev/null
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

psql_() { docker exec -i "$name" psql -v ON_ERROR_STOP=1 -X -q -U postgres "$@"; }

# 1. Wait for the real server (TCP: the first-boot init server listens on the socket only).
for _ in $(seq 1 120); do
  docker exec "$name" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$name" pg_isready -h 127.0.0.1 -U postgres >/dev/null

# 2. Database, extension, pre-restore.
psql_ -d postgres -c "CREATE DATABASE keepalive"
psql_ -d keepalive -c "CREATE EXTENSION IF NOT EXISTS timescaledb" -c "SELECT timescaledb_pre_restore()" >/dev/null

# 3. Restore (custom format from stdin, so file permissions inside the container don't matter).
docker exec -i "$name" pg_restore --no-owner --no-privileges -U postgres -d keepalive < "$dump"

# 4. Post-restore.
psql_ -d keepalive -c "SELECT timescaledb_post_restore()" >/dev/null

# 5. Row counts.
for table in users monitors rounds check_results monitor_state; do
  printf '%s %s\n' "$table" "$(psql_ -d keepalive -At -c "SELECT count(*) FROM $table")"
done
