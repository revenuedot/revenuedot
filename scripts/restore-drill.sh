#!/usr/bin/env bash
# RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
# This file: proves a RevenueDot database can be restored. Copies SOURCE_URL (read only, one snapshot) into the empty
# database TARGET_URL with pg_dump | pg_restore, then compares the row count of every table with that snapshot.
# Docs: docs/cloud.md, "Backups and restore". Runs monthly for RevenueDot Cloud: .github/workflows/restore-drill.yml
#
# The workflow's log is public, so nothing from the database is printed: no row counts, and no client messages, which can
# quote rows. SHOW_DETAILS=1 prints both when you run it on your own machine.
#
# The source comes first. The copy holds a read lock on every table, so an ALTER TABLE from a deploy would wait for it and
# every later read of that table would wait behind the ALTER. As soon as anything waits for the drill, the drill stops.
set -euo pipefail
: "${SOURCE_URL:?set SOURCE_URL}" "${TARGET_URL:?set TARGET_URL (an empty database)}"

work=$(mktemp -d)
chmod 700 "$work"
dump="" restore="" session="" watcher=""
# Whatever ends the script (an error, a signal, a closed terminal) ends the copy too; the watcher goes last.
cleanup() {
  exec 3>&- || true
  for pid in $dump $restore $session $watcher; do kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; done
  rm -r "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
fail() {
  sleep 1 # let the watcher below say that it ended the drill
  if [ -e "$work/yielded" ]; then echo "FAILED: stopped because a query on the source was waiting for the drill (a deploy's migration?). Run it again."; exit 1; fi
  echo "FAILED: $1"
  if [ "${SHOW_DETAILS:-}" = 1 ]; then cat "$work"/*.err; else echo "Client messages are hidden (public log). Run the script on your machine with SHOW_DETAILS=1."; fi
  exit 1
}

counts="select n.nspname||'.'||c.relname, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema') order by 1"

there=$(psql "$TARGET_URL" -XAtq -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema')" 2> "$work/target.err") || fail "cannot reach the target"
[ "$there" = 0 ] || fail "the target already has tables; give an empty database"

# The server ends a drill connection within seconds of its client or the client's machine going away.
export PGAPPNAME=restore-drill
export PGOPTIONS="-c client_connection_check_interval=5000 -c tcp_keepalives_idle=15 -c tcp_keepalives_interval=5 -c tcp_keepalives_count=3"
# Runs a command for at most 40 minutes, in place of the shell, so killing the job's pid ends the command. macOS has no `timeout`.
limited() { if command -v timeout > /dev/null; then exec timeout --foreground -k 10s 40m "$@"; else exec "$@"; fi; }

# One read-only session holds the snapshot, so the copy and the counts see the same moment while the server keeps writing.
mkfifo "$work/in"
psql "$SOURCE_URL" -XAtq -v ON_ERROR_STOP=1 < "$work/in" > "$work/session.out" 2> "$work/session.err" &
session=$!
exec 3> "$work/in"
# Parallel queries need shared memory, which is small on many hosted servers.
echo "set statement_timeout = '15min'; set idle_in_transaction_session_timeout = '2h'; set max_parallel_workers_per_gather = 0;
  begin isolation level repeatable read read only;
  select 'name ' || current_setting('application_name'); select 'snapshot ' || pg_export_snapshot();" >&3
wait_for() { # <pattern in the session's output> <seconds>
  local end=$(( $(date +%s) + $2 ))
  until grep -q "$1" "$work/session.out"; do
    if ! kill -0 "$session" 2>/dev/null || [ "$(date +%s)" -ge "$end" ]; then return 1; fi
    sleep 0.5
  done
}
wait_for '^snapshot ' 60 || fail "no snapshot from the source"
snapshot=$(sed -n 's/^snapshot //p' "$work/session.out")
grep -qx 'name restore-drill' "$work/session.out" || fail "SOURCE_URL sets its own application_name, which the watcher below looks for; remove it"

(
  while sleep 2; do
    ended=$(PGAPPNAME=restore-drill-watch PGCONNECT_TIMEOUT=10 psql "$SOURCE_URL" -XAtq -c "select count(pg_terminate_backend(d.pid)) from pg_stat_activity d
      where d.application_name = 'restore-drill' and d.datname = current_database() and d.usename = current_user
        and exists (select 1 from pg_stat_activity w where w.wait_event_type = 'Lock' and d.pid = any(pg_blocking_pids(w.pid)))" 2> /dev/null) || continue
    if [ "$ended" != 0 ]; then touch "$work/yielded"; fi
  done
) 3>&- > /dev/null &
watcher=$!

t0=$(date +%s)
mkfifo "$work/pipe"
limited pg_dump "$SOURCE_URL" --snapshot="$snapshot" -Fc -Z gzip:1 --no-owner --no-privileges > "$work/pipe" 2> "$work/dump.err" 3>&- &
dump=$!
PGOPTIONS="" limited pg_restore -d "$TARGET_URL" --no-owner --no-privileges --exit-on-error < "$work/pipe" > /dev/null 2> "$work/restore.err" 3>&- &
restore=$!
wait "$dump" || fail "the copy stopped"
wait "$restore" || fail "the copy stopped"
dump="" restore=""
echo "Restored into a new database in $(( $(date +%s) - t0 )) s."

echo "$counts; select 'counted';" >&3
psql "$TARGET_URL" -XAtq -c "$counts" > "$work/copy" 2> "$work/count.err" || fail "cannot count the copy"
wait_for '^counted$' 900 || fail "cannot count the source"
grep '|' "$work/session.out" > "$work/source" || fail "the source has no tables"

if ! cmp -s "$work/source" "$work/copy"; then
  echo "Tables that differ:"
  if [ "${SHOW_DETAILS:-}" = 1 ]; then diff "$work/source" "$work/copy" || true; else { diff "$work/source" "$work/copy" || true; } | sed -n 's/^[<>] \(.*\)|.*/\1/p' | sort -u; fi
  fail "the copy does not match"
fi
echo "OK: all $(wc -l < "$work/copy" | tr -d ' ') tables have the same number of rows as the source."
