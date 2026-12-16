#!/bin/bash
# Better Voice audio helper: install, update or repair (macOS). Idempotent. No sudo, no downloads.
#
#   bash ~/.hermes/desktop-plugins/better-voice/helper/install.sh <token>
#
# Copies bv-helper.pl + uninstall.sh from THIS folder (the installed plugin's own copy) to
#   ~/Library/Application Support/Better Voice/helper/
# writes ~/Library/LaunchAgents/com.familiarcow.better-voice-helper.plist (RunAtLoad, KeepAlive) and (re)loads it.
# The helper listens on 127.0.0.1:47821 only. <token> comes from Better Voice's settings; without one, the token
# already installed is kept (update/repair).
# Test overrides (never needed normally): BV_HELPER_LABEL, BV_HELPER_PORT, BV_HELPER_DIR.
set -euo pipefail
umask 077

LABEL="${BV_HELPER_LABEL:-com.familiarcow.better-voice-helper}"
PORT="${BV_HELPER_PORT:-47821}"
DEST="${BV_HELPER_DIR:-$HOME/Library/Application Support/Better Voice/helper}"
AGENTS="$HOME/Library/LaunchAgents"
PLIST="$AGENTS/$LABEL.plist"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOKEN="${1:-}"
UID_N="$(id -u)"

fail() { echo "Better Voice helper: $*" >&2; exit 1; }
[ "$(uname -s)" = Darwin ] || fail "macOS only."
[ "$UID_N" != 0 ] || fail "run this as your normal user, not root."
[ -x /usr/bin/perl ] && [ -x /usr/bin/osascript ] || fail "/usr/bin/perl or /usr/bin/osascript is missing."
[[ "$LABEL" =~ ^[A-Za-z0-9.-]+$ ]] || fail "bad label."
[[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || fail "bad port."
[ -f "$SRC/bv-helper.pl" ] && [ -f "$SRC/uninstall.sh" ] || fail "helper files not found next to install.sh ($SRC)."
case "$DEST" in "$HOME"/*) ;; *) fail "install folder must be inside your home folder." ;; esac

if [ -z "$TOKEN" ] && [ -s "$DEST/token" ]; then TOKEN="$(tr -d '[:space:]' < "$DEST/token")"; fi
[ -n "$TOKEN" ] || fail "usage: bash install.sh <token>   (copy the command from Better Voice's settings)"
[[ "$TOKEN" =~ ^[A-Za-z0-9_-]{16,128}$ ]] || fail "that token doesn't look right; copy the command from Better Voice's settings again."

/usr/bin/perl -c "$SRC/bv-helper.pl" >/dev/null 2>&1 || fail "bv-helper.pl failed its syntax check."
VERSION="$(/usr/bin/perl "$SRC/bv-helper.pl" --version)"

# Stop the running copy first; it restores the volume on SIGTERM.
launchctl bootout "gui/$UID_N/$LABEL" 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10; do launchctl print "gui/$UID_N/$LABEL" >/dev/null 2>&1 || break; sleep 0.3; done

mkdir -p "$DEST" "$AGENTS"
cp "$SRC/bv-helper.pl" "$DEST/bv-helper.pl.new" && mv "$DEST/bv-helper.pl.new" "$DEST/bv-helper.pl"
cp "$SRC/uninstall.sh" "$DEST/uninstall.sh.new" && mv "$DEST/uninstall.sh.new" "$DEST/uninstall.sh"
printf '%s' "$TOKEN" > "$DEST/token.new" && mv "$DEST/token.new" "$DEST/token"
chmod 600 "$DEST/token"
touch "$DEST/last-seen"

xml() { local s="$1"; s="${s//&/&amp;}"; s="${s//</&lt;}"; s="${s//>/&gt;}"; printf '%s' "$s"; }
cat > "$PLIST.new" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$(xml "$LABEL")</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/perl</string>
    <string>$(xml "$DEST/bv-helper.pl")</string>
    <string>--port</string><string>$PORT</string>
    <string>--dir</string><string>$(xml "$DEST")</string>
    <string>--label</string><string>$(xml "$LABEL")</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>2</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$(xml "$DEST/helper.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$DEST/helper.log")</string>
</dict>
</plist>
EOF
/usr/bin/plutil -lint "$PLIST.new" >/dev/null || fail "generated LaunchAgent plist is invalid."
chmod 644 "$PLIST.new"
mv "$PLIST.new" "$PLIST"

ok=0
for _ in 1 2 3 4 5; do
  if launchctl bootstrap "gui/$UID_N" "$PLIST" 2>/dev/null; then ok=1; break; fi
  sleep 0.5
done
[ "$ok" = 1 ] || fail "launchctl bootstrap failed (see: launchctl print gui/$UID_N/$LABEL)."

for _ in $(seq 1 25); do
  if /usr/bin/curl -s -m 1 "http://127.0.0.1:$PORT/status" 2>/dev/null | grep -q "\"version\":\"$VERSION\""; then
    echo "Better Voice helper v$VERSION is running on 127.0.0.1:$PORT."
    exit 0
  fi
  sleep 0.2
done
tail -n 5 "$DEST/helper.log" 2>/dev/null >&2 || true
fail "installed, but it isn't answering on 127.0.0.1:$PORT yet."
