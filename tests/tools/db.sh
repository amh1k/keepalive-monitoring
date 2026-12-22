#!/usr/bin/env bash
# One throwaway Postgres (:5499) and Redis (:6399), shared by every worktree's tests.
#   tests/tools/db.sh up             start them, or apply this worktree's new migrations if they run
#   tests/tools/db.sh run <command>  run a test command alone on them (waits for other runs)
#   tests/tools/db.sh down           stop them; their data goes too
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DB=ka-m5-test-db
REDIS=ka-m5-test-redis
DB_PORT=5499
REDIS_PORT=6399
LOCK=/tmp/keepalive-test-db.lock

running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
# Held until this script ends, so migrations and "down" never run under someone's tests.
lock() { exec 9>"$LOCK"; flock 9; }

up() {
  lock
  local start_db=false start_redis=false
  running "$DB" || start_db=true
  running "$REDIS" || start_redis=true
  if $start_db && listening "$DB_PORT"; then
    echo "db.sh: port $DB_PORT is used by something this script didn't start; nothing was changed" >&2
    exit 1
  fi
  if $start_redis && listening "$REDIS_PORT"; then
    echo "db.sh: port $REDIS_PORT is used by something this script didn't start; nothing was changed" >&2
    exit 1
  fi

  if $start_db; then
    # max_connections: the image tunes itself to the memory limit and would allow only a few.
    docker run -d --rm --name "$DB" -p "127.0.0.1:$DB_PORT:5432" --memory 1500m -e TS_TUNE_MEMORY=1500MB \
      -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=keepalive \
      timescale/timescaledb-ha:pg16 postgres -c max_connections=100 >/dev/null
  fi
  if $start_redis; then
    docker run -d --rm --name "$REDIS" -p "127.0.0.1:$REDIS_PORT:6379" --memory 256m redis:7.4-alpine >/dev/null
  fi

  # Over TCP: the temporary server of the first boot listens on the socket only.
  local ready=false
  for _ in $(seq 90); do
    if docker exec "$DB" pg_isready -q -h 127.0.0.1 -U postgres -d keepalive \
      && docker exec "$REDIS" redis-cli ping >/dev/null 2>&1; then
      ready=true
      break
    fi
    sleep 1
  done
  if ! $ready; then
    echo "db.sh: the test database or Redis didn't get ready; see: docker logs $DB" >&2
    exit 1
  fi

  docker run --rm --network "container:$DB" -v "$ROOT/migrations:/migrations:ro" \
    -e DATABASE_URL='postgres://postgres:postgres@127.0.0.1:5432/keepalive?sslmode=disable' \
    -e DBMATE_MIGRATIONS_DIR=/migrations -e DBMATE_NO_DUMP_SCHEMA=true \
    ghcr.io/amacneil/dbmate:2 --wait up
  docker exec -i -e PGPASSWORD=postgres "$DB" psql -h 127.0.0.1 -U postgres -d keepalive -q -v ON_ERROR_STOP=1 \
    -v api_pw=dev_api -v scheduler_pw=dev_scheduler -v evaluator_pw=dev_evaluator -v notifier_pw=dev_notifier \
    -f - <"$ROOT/infra/db/roles.sql"
}

run() {
  if [ $# -eq 0 ]; then
    echo "usage: db.sh run <command>" >&2
    exit 2
  fi
  export KA_TEST_DATABASE_URL="postgres://postgres:postgres@localhost:$DB_PORT/keepalive?sslmode=disable"
  export KA_TEST_API_DATABASE_URL="postgres://ka_api_svc:dev_api@localhost:$DB_PORT/keepalive?sslmode=disable"
  export KA_TEST_NOTIFIER_DATABASE_URL="postgres://ka_notifier_svc:dev_notifier@localhost:$DB_PORT/keepalive?sslmode=disable"
  export KA_TEST_REDIS_URL="redis://localhost:$REDIS_PORT/0"
  export KA_REQUIRE_DB=1
  # -o: a process the command leaves behind doesn't keep the lock.
  exec flock -o "$LOCK" "$@"
}

down() {
  lock
  local c
  for c in "$DB" "$REDIS"; do
    if running "$c"; then docker stop "$c" >/dev/null; fi
  done
}

case "${1:-}" in
  up | down) "$1" ;;
  run) shift; run "$@" ;;
  *)
    echo "usage: db.sh up | run <command> | down" >&2
    exit 2
    ;;
esac
