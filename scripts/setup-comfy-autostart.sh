#!/bin/bash
# Lets HQ start ComfyUI on Windows by itself. Run once in WSL:
#   sudo bash scripts/setup-comfy-autostart.sh
# When a studio job needs ComfyUI and it's down, the studio writes
# mission-control/data/studio/comfy-wanted. This installs a small WSL service that watches for
# that file and runs the "Mission Control ComfyUI" scheduled task on Windows (at most once every
# 2 minutes), so the job waits for ComfyUI instead of failing. Safe to run again.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run it with sudo: sudo bash $0"; exit 1; }
HQ_DIR="$(cd "$(dirname "$0")/../mission-control" && pwd)"
REAL_USER="${SUDO_USER:-$(id -un)}"
WANT="$HQ_DIR/data/studio/comfy-wanted"
PS="/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
[ -x "$PS" ] || { echo "Can't find PowerShell at $PS (is this WSL with Windows interop on?)"; exit 1; }

cat > /usr/local/bin/hq-comfy-autostart.sh <<EOF
#!/bin/bash
# Starts ComfyUI on Windows when HQ's studio asks for it (see scripts/setup-comfy-autostart.sh)
WANT='$WANT'
last=0
while true; do
  if [ -f "\$WANT" ]; then
    asked=\$(stat -c %Y "\$WANT" 2>/dev/null || echo 0)
    now=\$(date +%s)
    if [ "\$asked" -gt "\$last" ] && [ \$((now - last)) -ge 120 ]; then
      echo "\$(date -Is) studio asked for ComfyUI: starting the scheduled task"
      '$PS' -NoProfile -NonInteractive -Command 'Start-ScheduledTask "Mission Control ComfyUI"' || echo "couldn't start it"
      last=\$now
    fi
  fi
  sleep 5
done
EOF
chmod 755 /usr/local/bin/hq-comfy-autostart.sh

cat > /etc/systemd/system/hq-comfy-autostart.service <<EOF
[Unit]
Description=Start ComfyUI on Windows when HQ's studio needs it
After=network.target
[Service]
User=$REAL_USER
ExecStart=/usr/local/bin/hq-comfy-autostart.sh
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now hq-comfy-autostart.service
sleep 1
systemctl --no-pager --lines=3 status hq-comfy-autostart.service | head -5
echo
echo "Done. Test it: stop ComfyUI, then run Add vocals: the job says it's asking the PC to start ComfyUI."
echo "Logs: journalctl -u hq-comfy-autostart -n 20"
