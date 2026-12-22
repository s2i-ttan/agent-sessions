#!/usr/bin/env bash
set -euo pipefail

LABEL="com.${USER:-$(id -un)}.agent-sessions"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$PLIST_DIR/$LABEL.plist"
LOG_DIR="$HOME/Library/Logs"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
NODE_BIN="$(command -v node)" || { echo "Install Node.js 24 or later." >&2; exit 1; }
if ! "$NODE_BIN" -e 'process.exit(Number(process.versions.node.split(".")[0]) < 24 ? 1 : 0)'; then
  echo "Install Node.js 24 or later." >&2
  exit 1
fi
PORT="${PORT:-4789}"
UID_NUM="$(id -u)"

mkdir -p "$PLIST_DIR" "$LOG_DIR"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$REPO_DIR/src/server.ts</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$REPO_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>$HOME</string>
    <key>PORT</key>
    <string>$PORT</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/agent-sessions.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/agent-sessions.err.log</string>
</dict>
</plist>
EOF

if launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null; then
  # bootout can return while the old service still owns the label.
  for ((i = 0; i < 50; i++)); do
    launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1 || break
    sleep 0.1
  done
fi
launchctl bootstrap "gui/$UID_NUM" "$PLIST_PATH"
if ! curl -fs --noproxy '*' --retry 5 --retry-delay 1 --retry-connrefused --max-time 3 \
    "http://127.0.0.1:$PORT/api/health" >/dev/null; then
  echo "Service did not respond. Check $LOG_DIR/agent-sessions.err.log" >&2
  exit 1
fi

echo "Installed and started $LABEL"
echo "Web UI: http://127.0.0.1:$PORT"
echo "Logs:   $LOG_DIR/agent-sessions.log"
