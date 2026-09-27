#!/usr/bin/env bash
# Throwaway local Postgres 16 for development and tests (unix socket only, no TCP port).
#   bash scripts/pg-local.sh start   -> prints the DATABASE_URL / TEST_DATABASE_URL to export
#   bash scripts/pg-local.sh stop
# Data lives in .pgdata/ (gitignored). The socket dir is a short mktemp dir in /tmp because
# unix socket paths must stay under ~100 bytes.
set -euo pipefail
cd "$(dirname "$0")/.."
DATA="${PGDATA_DIR:-$PWD/.pgdata}"
BIN="${PG_BIN:-$(dirname "$(command -v pg_ctl || echo /opt/homebrew/bin/pg_ctl)")}"
case "${1:-}" in
  start)
    if [ ! -f "$DATA/PG_VERSION" ]; then
      "$BIN/initdb" -D "$DATA" -U postgres -A trust --no-locale -E UTF8 >/dev/null
    fi
    SOCK="$(cat "$DATA/.sockdir" 2>/dev/null || true)"
    if [ -z "$SOCK" ] || [ ! -d "$SOCK" ]; then SOCK="$(mktemp -d /tmp/cpg.XXXX)"; echo "$SOCK" > "$DATA/.sockdir"; fi
    "$BIN/pg_ctl" -D "$DATA" -l "$DATA/server.log" -o "-k $SOCK -c listen_addresses=''" -w start >/dev/null
    for db in counterpoint counterpoint_test counterpoint_bench; do
      "$BIN/psql" -h "$SOCK" -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname='$db'" | grep -q 1 || "$BIN/psql" -h "$SOCK" -U postgres -qc "CREATE DATABASE $db"
    done
    echo "export DATABASE_URL=postgres://postgres@/counterpoint?host=$SOCK"
    echo "export TEST_DATABASE_URL=postgres://postgres@/counterpoint_test?host=$SOCK"
    echo "export BENCH_DATABASE_URL=postgres://postgres@/counterpoint_bench?host=$SOCK"
    ;;
  stop)
    "$BIN/pg_ctl" -D "$DATA" -m fast stop
    ;;
  *) echo "usage: $0 start|stop"; exit 1 ;;
esac
