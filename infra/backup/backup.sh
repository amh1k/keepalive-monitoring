#!/usr/bin/env bash
# Nightly backup (D44): pg_dump -Fc, verify, upload to R2 with rclone, keep the newest
# KA_BACKUP_KEEP, push backup_last_success_timestamp_seconds. Entry point of keepalive-backup.
# Env: PG{HOST,USER,PASSWORD,DATABASE}; R2_{ACCOUNT_ID,ACCESS_KEY_ID,SECRET_ACCESS_KEY,BUCKET};
# KA_BACKUP_KEEP (14); KA_BACKUP_REMOTE (r2:$R2_BUCKET, or a local path); KA_METRICS_URL (optional).
set -euo pipefail

log() { printf '{"level":"%s","msg":"%s"}\n' "$1" "$2" >&2; }
fail() { log error "$1"; exit 1; }

keep=${KA_BACKUP_KEEP:-14}
[[ $keep =~ ^[1-9][0-9]*$ ]] || fail "KA_BACKUP_KEEP must be a positive integer"
: "${PGHOST:?set PGHOST}" "${PGUSER:?set PGUSER}" "${PGDATABASE:?set PGDATABASE}"

if [[ -z ${KA_BACKUP_REMOTE:-} ]]; then
  : "${R2_ACCOUNT_ID:?set R2_ACCOUNT_ID}" "${R2_ACCESS_KEY_ID:?set R2_ACCESS_KEY_ID}"
  : "${R2_SECRET_ACCESS_KEY:?set R2_SECRET_ACCESS_KEY}" "${R2_BUCKET:?set R2_BUCKET}"
  KA_BACKUP_REMOTE="r2:${R2_BUCKET}"
fi
export RCLONE_CONFIG_R2_TYPE=s3
export RCLONE_CONFIG_R2_PROVIDER=Cloudflare
export RCLONE_CONFIG_R2_ENDPOINT="https://${R2_ACCOUNT_ID:-unset}.r2.cloudflarestorage.com"
export RCLONE_CONFIG_R2_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID:-}"
export RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY:-}"
export RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true
dest="${KA_BACKUP_REMOTE%/}/pg"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
file="keepalive-$(date -u +%Y%m%dT%H%M%SZ).dump"

# 1-2. Dump and verify. Any failure here exits before anything is uploaded or pruned.
pg_dump -Fc -f "$work/$file" || fail "pg_dump failed"
pg_restore --list "$work/$file" >/dev/null || fail "pg_restore --list rejected the dump"
bytes=$(wc -c < "$work/$file" | tr -d ' ')

# 3. Upload.
rclone copyto "$work/$file" "$dest/$file" || fail "upload failed"

# 4. Prune to the newest $keep backups (the timestamped names sort by time).
mapfile -t old < <(rclone lsf --files-only "$dest/" | grep -E '^keepalive-[0-9]{8}T[0-9]{6}Z\.dump$' | sort -r | tail -n +"$((keep + 1))")
for name in "${old[@]}"; do
  rclone deletefile "$dest/$name" || fail "prune of $name failed"
done

# 5. Success signal. A failed push only warns: the backup itself is safe.
if [[ -n ${KA_METRICS_URL:-} ]]; then
  now=$(date -u +%s)
  body=$(printf '{"resourceMetrics":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"backup"}}]},"scopeMetrics":[{"scope":{"name":"keepalive-backup"},"metrics":[{"name":"backup_last_success_timestamp_seconds","gauge":{"dataPoints":[{"asDouble":%s,"timeUnixNano":"%s000000000"}]}}]}]}]}' "$now" "$now")
  curl -fsS --max-time 10 -H 'Content-Type: application/json' -d "$body" "$KA_METRICS_URL" >/dev/null \
    || log warn "metrics push failed"
fi

# 6. One JSON line for the logs.
printf '{"msg":"backup complete","file":"%s","bytes":%s,"pruned":%d}\n' "$file" "$bytes" "${#old[@]}"
