#!/bin/sh
# Isolated loopback Postgres 17 and MinIO for storage integration tests.
# Data stays in ~/Library/Application Support/court-context-storage-it.
# This script does not print passwords and does not start Homebrew services.
set -eu

ROOT="$HOME/Library/Application Support/court-context-storage-it"
PG="$ROOT/pg"
MINIO_DIR="$ROOT/minio"
ENV_FILE="$ROOT/storage-it.env"
RUN="$ROOT/run"
MARKER="$ROOT/COURT_CONTEXT_STORAGE_IT"
PG_BIN="/opt/homebrew/opt/postgresql@17/bin"
MINIO_BIN="/opt/homebrew/opt/minio/bin/minio"
REPO="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"

unset PGDATA PGHOST PGPORT PGUSER PGDATABASE PGPASSWORD

fail() {
  echo "$1" >&2
  exit 1
}

owned_cluster() {
  [ -f "$MARKER" ] && [ -f "$PG/PG_VERSION" ] && [ "$(cat "$PG/PG_VERSION")" = "17" ] && [ -f "$PG/COURT_CONTEXT_STORAGE_IT" ]
}

ms() {
  python3 -c 'import time; print(int(time.time() * 1000))'
}

write_secret() {
  openssl rand -hex 24
}

cmd="${1:-status}"

case "$cmd" in
  start)
    mkdir -p "$ROOT" "$RUN"
    if [ -e "$PG" ] && ! owned_cluster; then
      fail "refusing to touch $PG because it is not the court-context storage-it cluster"
    fi
    if [ -e "$MINIO_DIR" ] && [ ! -f "$MARKER" ]; then
      fail "refusing to touch $MINIO_DIR because the storage-it marker is absent"
    fi
    if [ ! -d "$PG" ]; then
      owner_pw="$(write_secret)"
      ingest_pw="$(write_secret)"
      minio_pw="$(write_secret)"
      pwfile="$(mktemp)"
      trap 'rm -f "$pwfile"' EXIT
      printf '%s\n' "$owner_pw" > "$pwfile"
      chmod 600 "$pwfile"
      "$PG_BIN/initdb" -D "$PG" --username=storage_it --pwfile="$pwfile" --auth-local=scram-sha-256 --auth-host=scram-sha-256 --encoding=UTF8 --locale=C
      rm -f "$pwfile"
      trap - EXIT
      cat >> "$PG/postgresql.conf" <<EOF
listen_addresses = '127.0.0.1'
port = 55432
unix_socket_directories = '$RUN'
password_encryption = scram-sha-256
EOF
      : > "$PG/COURT_CONTEXT_STORAGE_IT"
      : > "$MARKER"
      umask 077
      cat > "$ENV_FILE" <<EOF
PGHOST=127.0.0.1
PGPORT=55432
PGDATABASE=court_context_storage_it
PGUSER=storage_it
PGPASSWORD=${owner_pw}
PG_INGEST_USER=court_context_ingest
PG_INGEST_PASSWORD=${ingest_pw}
PG_RETENTION_USER=court_context_retention
PG_RETENTION_PASSWORD=$(write_secret)
S3_ENDPOINT=http://127.0.0.1:9000
S3_BUCKET=court-context-storage-it
S3_ACCESS_KEY_ID=storageit
S3_SECRET_ACCESS_KEY=${minio_pw}
PSQL_BIN=${PG_BIN}/psql
EOF
      chmod 600 "$ENV_FILE"
      unset owner_pw ingest_pw minio_pw
    fi
    [ -f "$ENV_FILE" ] || fail "missing $ENV_FILE"
    if ! grep -q '^PG_RETENTION_PASSWORD=' "$ENV_FILE"; then
      retention_pw="$(write_secret)"
      umask 077
      printf '\nPG_RETENTION_USER=court_context_retention\nPG_RETENTION_PASSWORD=%s\n' "$retention_pw" >> "$ENV_FILE"
      unset retention_pw
    fi
    start_ms="$(ms)"
    "$PG_BIN/pg_ctl" -D "$PG" -l "$ROOT/pg.log" status >/dev/null 2>&1 || "$PG_BIN/pg_ctl" -D "$PG" -l "$ROOT/pg.log" start
    # shellcheck disable=SC1090
    set -a
    # shellcheck disable=SC1090
    . "$ENV_FILE"
    set +a
    "$PG_BIN/psql" -h 127.0.0.1 -p 55432 -U storage_it -d postgres -v ON_ERROR_STOP=1 -c "SELECT 1 FROM pg_database WHERE datname = 'court_context_storage_it'" | grep -q 1 \
      || "$PG_BIN/createdb" -h 127.0.0.1 -p 55432 -U storage_it court_context_storage_it
    pg_ms="$(( $(ms) - start_ms ))"
    if [ ! -f "$ROOT/minio.pid" ] || ! kill -0 "$(cat "$ROOT/minio.pid")" 2>/dev/null; then
      minio_ms_start="$(ms)"
      MINIO_BIN="$MINIO_BIN" MINIO_DIR="$MINIO_DIR" MINIO_LOG="$ROOT/minio.log" MINIO_PID="$ROOT/minio.pid" \
        MINIO_ROOT_USER="$S3_ACCESS_KEY_ID" MINIO_ROOT_PASSWORD="$S3_SECRET_ACCESS_KEY" \
        python3 - <<'PY'
import os
import sys
if os.fork():
    os.wait()
    raise SystemExit(0)
os.setsid()
log = os.open(os.environ["MINIO_LOG"], os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
os.dup2(log, 1)
os.dup2(log, 2)
os.close(log)
binary = os.environ["MINIO_BIN"]
pid = os.fork()
if pid:
    with open(os.environ["MINIO_PID"], "w", encoding="ascii") as handle:
        handle.write(str(pid))
    raise SystemExit(0)
os.execve(
    binary,
    [binary, "server", os.environ["MINIO_DIR"], "--address", "127.0.0.1:9000", "--console-address", "127.0.0.1:9001"],
    {
        "MINIO_ROOT_USER": os.environ["MINIO_ROOT_USER"],
        "MINIO_ROOT_PASSWORD": os.environ["MINIO_ROOT_PASSWORD"],
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": os.environ.get("HOME", ""),
    },
)
PY
      minio_ms="$(( $(ms) - minio_ms_start ))"
    else
      minio_ms=0
    fi
    unset PGPASSWORD S3_SECRET_ACCESS_KEY PG_INGEST_PASSWORD
    i=0
    while [ "$i" -lt 50 ]; do
      if curl -fsS "http://127.0.0.1:9000/minio/health/live" >/dev/null 2>&1; then
        break
      fi
      i=$((i + 1))
      sleep 0.1
    done
    curl -fsS "http://127.0.0.1:9000/minio/health/live" >/dev/null
    echo "postgres_start_ms=${pg_ms}"
    echo "minio_start_ms=${minio_ms}"
    echo "minio_pid=$(cat "$ROOT/minio.pid")"
    ;;
  prepare)
    [ -f "$ENV_FILE" ] || fail "missing $ENV_FILE"
    (cd "$REPO" && npx tsx scripts/storage-it-prepare.ts "$ENV_FILE")
    ;;
  stop)
    owned_cluster || fail "refusing to stop a cluster that is not storage-it"
    "$PG_BIN/pg_ctl" -D "$PG" -l "$ROOT/pg.log" status >/dev/null 2>&1 && "$PG_BIN/pg_ctl" -D "$PG" stop
    if [ -f "$ROOT/minio.pid" ]; then
      pid="$(cat "$ROOT/minio.pid")"
      command="$(ps -p "$pid" -o command= 2>/dev/null || true)"
      case "$command" in
        *court-context-storage-it/minio*) kill "$pid" ;;
        "") ;;
        *) fail "pid $pid is not the storage-it MinIO process" ;;
      esac
      rm -f "$ROOT/minio.pid"
    fi
    echo "stopped"
    ;;
  reset)
    "$0" stop || true
    owned_cluster || fail "refusing to delete a directory that is not storage-it"
    rm -rf "$PG" "$MINIO_DIR" "$RUN" "$ENV_FILE" "$ROOT/pg.log" "$ROOT/minio.log" "$MARKER"
    echo "reset"
    ;;
  status)
    if owned_cluster && "$PG_BIN/pg_ctl" -D "$PG" status >/dev/null 2>&1; then
      # shellcheck disable=SC1090
      set -a
      . "$ENV_FILE"
      set +a
      "$PG_BIN/psql" -h 127.0.0.1 -p 55432 -U "$PGUSER" -d "$PGDATABASE" -Atc \
        "SELECT current_setting('server_version') || ' ' || current_database() || ' ' || inet_server_addr() || ' ' || inet_server_port() || ' ' || current_setting('listen_addresses')"
      unset PGPASSWORD S3_SECRET_ACCESS_KEY PG_INGEST_PASSWORD
    else
      echo "postgres_stopped"
    fi
    if [ -f "$ROOT/minio.pid" ] && kill -0 "$(cat "$ROOT/minio.pid")" 2>/dev/null; then
      echo "minio_pid=$(cat "$ROOT/minio.pid")"
      curl -fsS -o /dev/null -w "minio_health=%{http_code}\n" "http://127.0.0.1:9000/minio/health/live"
    else
      echo "minio_stopped"
    fi
    ;;
  *)
    fail "usage: storage-it.sh start|prepare|status|stop|reset"
    ;;
esac
