#!/usr/bin/env bash
# RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
# This file: proves a RevenueDot database can be restored. Copies SOURCE_URL (read only, one snapshot) into the empty
# database TARGET_URL with pg_dump | pg_restore, then compares the row count of every table with that snapshot.
# Docs: docs/cloud.md, "Backups and restore". Runs monthly for RevenueDot Cloud: .github/workflows/restore-drill.yml
#
# The workflow's log is public, so nothing from the database is printed: no row counts, and no client messages, which can
# quote rows. SHOW_DETAILS=1 prints both when you run it on your own machine.
set -euo pipefail
: "${SOURCE_URL:?set SOURCE_URL}" "${TARGET_URL:?set TARGET_URL (an empty database)}"

work=$(mktemp -d)
chmod 700 "$work"
session=""
cleanup() { exec 3>&- || true; if [ -n "$session" ]; then wait "$session" 2>/dev/null || true; fi; rm -r "$work"; }
trap cleanup EXIT
fail() {
  echo "FAILED: $1"
  if [ "${SHOW_DETAILS:-}" = 1 ]; then cat "$work"/*.err; else echo "Client messages are hidden (public log). Run the script on your machine with SHOW_DETAILS=1."; fi
  exit 1
}

counts="select n.nspname||'.'||c.relname, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema') order by 1"

there=$(psql "$TARGET_URL" -XAtq -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema')" 2> "$work/target.err") || fail "cannot reach the target"
[ "$there" = 0 ] || fail "the target already has tables; give an empty database"

# One read-only session holds the snapshot, so the copy and the counts see the same moment while the server keeps writing.
mkfifo "$work/in"
psql "$SOURCE_URL" -XAtq -v ON_ERROR_STOP=1 < "$work/in" > "$work/session.out" 2> "$work/session.err" &
session=$!
exec 3> "$work/in"
# Parallel queries need shared memory, which is small on many hosted servers.
echo "set statement_timeout = 0; set idle_in_transaction_session_timeout = '2h'; set max_parallel_workers_per_gather = 0;
  begin isolation level repeatable read read only; select 'snapshot ' || pg_export_snapshot();" >&3
wait_for() { # <pattern in the session's output> <seconds>
  local end=$(( $(date +%s) + $2 ))
  until grep -q "$1" "$work/session.out"; do
    if ! kill -0 "$session" 2>/dev/null || [ "$(date +%s)" -ge "$end" ]; then return 1; fi
    sleep 0.5
  done
}
wait_for '^snapshot ' 60 || fail "no snapshot from the source"
snapshot=$(sed -n 's/^snapshot //p' "$work/session.out")

t0=$(date +%s)
pg_dump "$SOURCE_URL" --snapshot="$snapshot" -Fc -Z gzip:1 --no-owner --no-privileges 2> "$work/dump.err" \
  | pg_restore -d "$TARGET_URL" --no-owner --no-privileges --exit-on-error 2> "$work/restore.err" || fail "the copy stopped"
echo "Restored into a new database in $(( $(date +%s) - t0 )) s."

echo "$counts; select 'counted';" >&3
psql "$TARGET_URL" -XAtq -c "$counts" > "$work/copy" 2> "$work/count.err" || fail "cannot count the copy"
wait_for '^counted$' 900 || fail "cannot count the source"
grep '|' "$work/session.out" > "$work/source" || fail "the source has no tables"

if ! cmp -s "$work/source" "$work/copy"; then
  echo "Tables that differ:"
  if [ "${SHOW_DETAILS:-}" = 1 ]; then diff "$work/source" "$work/copy" || true; else diff "$work/source" "$work/copy" | sed -n 's/^[<>] \(.*\)|.*/\1/p' | sort -u; fi
  fail "the copy does not match"
fi
echo "OK: all $(wc -l < "$work/copy" | tr -d ' ') tables have the same number of rows as the source."
