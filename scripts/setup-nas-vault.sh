#!/bin/bash
# Makes the NAS vault HQ's vault, and keeps it that way after restarts. Run once in WSL:
#   sudo bash scripts/setup-nas-vault.sh
# Mounts \\MYCLOUDEX2ULTRA\Public at /mnt/nas with a systemd service that retries until the
# NAS answers, restarts HQ's harness and brain backup once it's there, points VAULT_DIR at
# the vault and checks the result. Safe to run again.
set -euo pipefail
SHARE="${NAS_SHARE:-\\\\MYCLOUDEX2ULTRA\\Public}"
MNT="${NAS_MOUNT:-/mnt/nas}"
VAULT="$MNT/${NAS_VAULT:-Agentic Memory/Vault}"
HQ_DIR="$(cd "$(dirname "$0")/../mission-control" && pwd)"
REAL_USER="${SUDO_USER:-$(id -un)}"; UID_="${SUDO_UID:-$(id -u)}"; GID_="${SUDO_GID:-$(id -g)}"
[ "$(id -u)" = 0 ] || { echo "Run it with sudo: sudo bash $0"; exit 1; }
say() { printf '\n== %s\n' "$*"; }

say "1. The mount script and its service"
cat > /usr/local/bin/mount-nas.sh <<EOF
#!/bin/sh
mountpoint -q '$MNT' && exit 0
mkdir -p '$MNT'
mount -t drvfs '$SHARE' '$MNT' -o uid=$UID_,gid=$GID_ || exit 1
command -v docker >/dev/null 2>&1 && docker restart mission-control-harness-1 mission-control-brain-backup-1 >/dev/null 2>&1
exit 0
EOF
chmod 755 /usr/local/bin/mount-nas.sh
cat > /etc/systemd/system/mount-nas.service <<EOF
[Unit]
Description=NAS share at $MNT (HQ's vault)
After=network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/bin/mount-nas.sh
RemainAfterExit=yes
Restart=on-failure
RestartSec=20
[Install]
WantedBy=multi-user.target
EOF
grep -q 'mount -t drvfs' /etc/wsl.conf 2>/dev/null && sed -i '/mount -t drvfs/d' /etc/wsl.conf && echo "Removed the old mount line from /etc/wsl.conf"

say "2. Folders left behind while the share wasn't mounted"
LEFT=""
if [ -d "$MNT" ] && ! mountpoint -q "$MNT" && [ -n "$(ls -A "$MNT" 2>/dev/null)" ]; then
  LEFT="${MNT}-leftover-$(date +%Y%m%d-%H%M%S)"; mv "$MNT" "$LEFT"; echo "Moved them aside to $LEFT"
else echo "None"; fi

say "3. Mounting"
systemctl daemon-reload
systemctl enable mount-nas.service >/dev/null 2>&1
systemctl restart mount-nas.service || true
for _ in 1 2 3 4 5 6; do mountpoint -q "$MNT" && break; sleep 5; done
mountpoint -q "$MNT" || { echo "The NAS isn't answering yet (the service keeps trying): systemctl status mount-nas"; exit 1; }
[ -d "$VAULT/HQ" ] || { echo "Mounted, but $VAULT has no HQ folder."; exit 1; }
echo "Mounted: $(ls "$VAULT" | head -6 | tr '\n' ' ')..."
if [ -n "$LEFT" ] && [ -d "$LEFT/${NAS_VAULT:-Agentic Memory/Vault}/Backups/brain" ]; then
  mkdir -p "$VAULT/Backups/brain"
  cp -n "$LEFT/${NAS_VAULT:-Agentic Memory/Vault}/Backups/brain/"*.sql.gz "$VAULT/Backups/brain/" 2>/dev/null || true
  echo "Copied the brain backups made meanwhile to the NAS"
fi

say "4. HQ's vault setting"
ENV="$HQ_DIR/.env"; LINE="VAULT_DIR=\"$VAULT\""
if grep -q '^VAULT_DIR=' "$ENV" 2>/dev/null; then sed -i "s|^VAULT_DIR=.*|$LINE|" "$ENV"; else echo "$LINE" >> "$ENV"; fi
chown "$UID_:$GID_" "$ENV"; grep '^VAULT_DIR=' "$ENV"

say "5. Restarting HQ on the NAS vault"
cd "$HQ_DIR"
sudo -u "$REAL_USER" docker compose up -d --force-recreate harness brain-backup >/dev/null
sleep 3
if sudo -u "$REAL_USER" docker compose exec -T harness test -d /vault/HQ; then
  echo "HQ sees the NAS vault:"; sudo -u "$REAL_USER" docker compose exec -T harness ls /vault | head -8
  echo; echo "Done. After a restart the service mounts the NAS again by itself and restarts HQ once it's there."
else
  echo "HQ's harness doesn't see /vault/HQ: run  docker compose logs harness | tail  and send the output."; exit 1
fi
