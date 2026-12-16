#!/bin/bash
# Better Voice audio helper: remove (macOS). Restores the volume, unloads the LaunchAgent, deletes its files.
#
#   bash ~/.hermes/desktop-plugins/better-voice/helper/uninstall.sh
#
# Manual equivalent: launchctl bootout gui/$(id -u)/com.familiarcow.better-voice-helper;
#   rm ~/Library/LaunchAgents/com.familiarcow.better-voice-helper.plist;
#   rm -r ~/Library/Application\ Support/Better\ Voice/helper
# --self is used by the helper itself after 30 unused days (files first, unload last).
# Test overrides (never needed normally): BV_HELPER_LABEL, BV_HELPER_PORT, BV_HELPER_DIR.
set -uo pipefail

LABEL="${BV_HELPER_LABEL:-com.familiarcow.better-voice-helper}"
DEST="${BV_HELPER_DIR:-$HOME/Library/Application Support/Better Voice/helper}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_N="$(id -u)"
SELF=0
[ "${1:-}" = "--self" ] && SELF=1

fail() { echo "Better Voice helper: $*" >&2; exit 1; }
[ "$(uname -s)" = Darwin ] || fail "macOS only."
[[ "$LABEL" =~ ^[A-Za-z0-9.-]+$ ]] || fail "bad label."
case "$DEST" in "$HOME"/?*) ;; *) fail "refusing to touch $DEST (not inside your home folder)." ;; esac

if [ "$SELF" = 0 ]; then
  # SIGTERM makes the helper put the volume back before it exits
  launchctl bootout "gui/$UID_N/$LABEL" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do launchctl print "gui/$UID_N/$LABEL" >/dev/null 2>&1 || break; sleep 0.3; done
fi
# belt and braces: a volume left lowered by a helper that died is put back from its state file
if [ -f "$DEST/state.json" ] && [ -f "$DEST/bv-helper.pl" ]; then
  /usr/bin/perl "$DEST/bv-helper.pl" --restore-only --dir "$DEST" || true
fi

rm -f "$PLIST"
for f in bv-helper.pl uninstall.sh token token.new state.json state.json.tmp last-seen helper.log \
         bv-helper.pl.new uninstall.sh.new; do
  rm -f "$DEST/$f"
done
rmdir "$DEST" 2>/dev/null || true
rmdir "$(dirname "$DEST")" 2>/dev/null || true   # "Better Voice" folder, only if now empty

if [ "$SELF" = 1 ]; then
  launchctl bootout "gui/$UID_N/$LABEL" 2>/dev/null || true
fi
echo "Better Voice helper removed."
