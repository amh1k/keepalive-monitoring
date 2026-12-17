# Nightly Postgres backup to Cloudflare R2 (D44, spec 12.3). Build context: the repo root.
# The client matches the server's major version (TimescaleDB on pg16).
FROM postgres:16-alpine
COPY --from=rclone/rclone:1.76.1 /usr/local/bin/rclone /usr/local/bin/rclone
RUN apk add --no-cache curl
COPY infra/backup/backup.sh /usr/local/bin/backup.sh
ENTRYPOINT ["/usr/local/bin/backup.sh"]
