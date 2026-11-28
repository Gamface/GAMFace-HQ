#!/bin/bash
# The brain's nightly backup (the brain-backup service in docker-compose.yml): a compressed
# pg_dump of agent_brain into /backups (BRAIN_BACKUP_DIR, by default the vault's Backups/brain
# folder, so it reaches the NAS and the vault's GitHub backup too). Keeps the newest
# BACKUP_KEEP files. "backup.sh now" makes one at once.
#
# Restore (stop the harness first; this replaces everything in the brain):
#   docker compose stop harness
#   docker compose exec -T brain-db psql -U agentos -d postgres -c "DROP DATABASE agent_brain WITH (FORCE)" -c "CREATE DATABASE agent_brain OWNER agentos"
#   gunzip -c brain-YYYY-MM-DD_HHMM.sql.gz | docker compose exec -T brain-db psql -U agentos -d agent_brain
#   docker compose start harness
set -uo pipefail

AT="${BACKUP_AT:-03:17}"
KEEP="${BACKUP_KEEP:-14}"
DIR="${BACKUP_DIR:-/backups}"
mkdir -p "$DIR"

dump() {
  local f
  f="$DIR/brain-$(date +%Y-%m-%d_%H%M).sql.gz"
  if pg_dump --no-owner --no-privileges | gzip -9 > "$f.tmp" && [ -s "$f.tmp" ]; then
    mv "$f.tmp" "$f"
    echo "$(date '+%F %T') brain backup: $(basename "$f") ($(du -h "$f" | cut -f1))"
  else
    rm -f "$f.tmp"
    echo "$(date '+%F %T') brain backup FAILED (is brain-db up?)" >&2
    return 1
  fi
  # Only the newest $KEEP stay
  ls -1t "$DIR"/brain-*.sql.gz 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
}

if [ "${1:-}" = "now" ]; then
  dump
  exit $?
fi

# A backup straight away when there's none from today (a new PC, or it was off at night)
ls "$DIR"/brain-"$(date +%Y-%m-%d)"_*.sql.gz >/dev/null 2>&1 || dump
echo "Brain backups every night at $AT ($(date +%Z)) into $DIR, keeping $KEEP"
while true; do
  now=$(date +%s)
  next=$(date -d "today $AT" +%s)
  [ "$next" -le "$now" ] && next=$(date -d "tomorrow $AT" +%s)
  sleep $((next - now))
  dump || { sleep 600; dump; }
done
