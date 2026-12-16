---
name: better-voice-helper
description: Use when the user asks to set up, update, repair or remove the Better Voice audio helper ("lower other audio while dictating") on their computer.
---

# Better Voice audio helper

Better Voice can turn other audio down while the user dictates. When Hermes (the gateway) runs on a different
computer from the one the user sits at, that computer needs a small helper: a Perl script run as a LaunchAgent,
listening on 127.0.0.1:47821 only. It ships inside the Better Voice desktop plugin; installing it copies files and
loads a LaunchAgent, as the normal user. It needs no administrator rights and downloads nothing.

The user's request comes from Better Voice's settings and contains the exact command. It looks like:

    bash ~/.hermes/desktop-plugins/better-voice/helper/install.sh <token>     (set up / update / repair)
    bash ~/.hermes/desktop-plugins/better-voice/helper/uninstall.sh           (remove)

## Where it must run
- **On the user's own computer, the one running Hermes Desktop. Never on the machine the agent/gateway runs on.**
  Lowering the server's volume does nothing for the user.
- Use the terminal tool with `device="user"` for every command below.
- If `device="user"` isn't available (no device route, "Execution on this computer" is Off, the web dashboard):
  - Don't run anything on the server.
  - Tell the user to open Settings → Plugins → Better Voice, click **Copy command**, and paste it into Terminal on
    their computer.
  - Exception: the user has told you Hermes and the Desktop app are on the same computer. Then the plain terminal
    is that computer, but Better Voice doesn't need the helper there anyway. Say so and stop.

## Steps
1. Check it's a Mac: `uname -s` must print `Darwin`. If not, stop: the helper is macOS only.
2. Run the command from the request exactly as given, as the normal user. Don't elevate privileges, change the
   path, or fetch anything. `install.sh` refuses to run as root.
   - If the script isn't at that path, find the installed plugin's copy:
     `ls -d ~/.hermes/desktop-plugins/*/helper 2>/dev/null`. Run the same script name from the folder whose
     `install.sh` exists.
   - Don't use a copy from anywhere else.
3. Check the result:
   - Set up / update / repair: `curl -s -m 2 http://127.0.0.1:47821/status` must return JSON with `"version"`.
   - Remove: the same command must fail to connect.
4. Reply in one or two sentences, for example: "Done. The audio helper is running (v1.0); Better Voice's settings
   now show Connected." On failure, quote the script's error line and suggest **Repair**, or the **Copy command**
   route.

## Rules
- The token is a pairing key between this app and the helper.
  - Don't repeat it in your reply.
  - Don't save it to memory.
  - Don't put it anywhere except that one command.
- Don't edit the LaunchAgent plist or the helper's files by hand. `install.sh` (idempotent: it also updates and
  repairs) and `uninstall.sh` are the only supported ways.
- What gets installed:
  - `~/Library/Application Support/Better Voice/helper/`
  - `~/Library/LaunchAgents/com.familiarcow.better-voice-helper.plist`
- `uninstall.sh` restores the volume, unloads the agent and deletes both. The helper also removes itself after 30
  days without use.
