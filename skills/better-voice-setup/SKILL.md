---
name: better-voice-setup
description: Use when the user asks to set up, install, finish setting up, re-check or change the engines of Better Voice (local voice dictation for Hermes Desktop), or asks which speech engine they should use.
---

# Set up Better Voice

Better Voice is fully local dictation for Hermes Desktop. It has two halves:
- the **Hermes half** (this plugin): speech engines in `~/.hermes/better-voice/`, plus Hermes's speech-to-text
  settings. It runs on the computer Hermes (the gateway) runs on, which is where you run commands.
- the **Desktop half** (`desktop/plugin.js`): runs inside Hermes Desktop on the computer the user sits at.

`setup_runtime.py` does the whole Hermes half in one command. It is safe to re-run: verified files are reused and
settings that are already right are left alone. It never touches the Desktop app.

    python3 ~/.hermes/plugins/better-voice/setup_runtime.py --dry-run [--language CODE]   # plan only
    python3 ~/.hermes/plugins/better-voice/setup_runtime.py [--language CODE]             # do it

If the plugin lives somewhere else, find it with `ls -d ~/.hermes/plugins/*/setup_runtime.py` and use the folder whose
`plugin.yaml` says `name: better-voice`. Use `python3` (3.10 or newer; on a Mac with only the system Python 3.9 the
script finds a newer one itself, or tells you what to install).

The plugin's `docs/SETUP.md` has one section per kind of computer (what works, exact steps, fallbacks). Read the
matching section before you start on anything other than an Apple Silicon Mac; only Apple Silicon has been tested.
**On Windows** Hermes's folder is `%LOCALAPPDATA%\hermes`, not `~/.hermes`: set `HERMES_HOME` to the folder that
`hermes config path` is in before every setup command, use `py` (or `python`) instead of `python3`, and follow that
section's step for downloading the Whisper model first (setup's own download of it fails on Windows today).

## Steps
1. **Language.** Ask which language they dictate in, unless they already said it or
   `hermes config get stt.language` prints one. Pass it as `--language en` (or `de`, `fr`, ...). Without it, every
   take is slower because Whisper detects the language each time. Any language other than English gets no live
   preview (the preview engines are English-only); the final text still works.
2. **Plan.** Run the `--dry-run` command on the Hermes machine (the plain terminal, never `device="user"`). It
   downloads and changes nothing.
3. **Explain, then ask.** Tell the user in a few plain sentences:
   - what this computer is and what setup picked, using the script's "What setup picks, and why" lines (keep its
     "measured" / "estimate" wording; don't promise speeds it doesn't);
   - how much it will download (the "Engines" lines) and that nothing leaves the computer after that;
   - which Hermes settings it will change (the "Hermes" lines), including the old `stt.provider` value if it shows
     one, so they can undo it.
   Then **ask before downloading**: "OK to download about N GB and set this up?" Wait for a yes.
   - If the plan says everything is already set up, say so, skip the download question, and go to step 5.
   - If it says Better Voice has no final engine on this machine (Intel Mac, Windows on ARM), stop. Say so plainly;
     don't try to install faster-whisper some other way. Offer the options from that machine's section of
     `docs/SETUP.md` (Hermes on another computer, Hermes's own speech-to-text), and don't change `stt.provider`
     unless they choose one.
4. **Run** the same command without `--dry-run`. It can take a few minutes (pip installs, then up to ~1.8 GB of
   models). If it fails, quote its last error line. "No internet or a blocked download" means: fix that and run the
   same command again; finished parts are reused.
5. **Desktop half.** Ask: "Is Hermes Desktop on this same computer, or a different one?" Then tell them the matching
   steps from the script's "Next: the Desktop half" lines:
   - **Same computer:** Hermes Desktop → Capabilities → Plugins → **Rescan**, turn on **Better Voice**, then ⌘K →
     **Reload desktop plugins**.
   - **Different computer:** in Hermes Desktop on that computer, Capabilities → Plugins → **Install from Git** →
     `FamiliarCow/hermes-better-voice` with **Desktop** checked. Nothing to run in a terminal there.
   These are clicks in the app; you can't do them for the user. Don't copy files into `~/.hermes/desktop-plugins/`.
6. **Check.** `python3 ~/.hermes/plugins/better-voice/setup_runtime.py --check` (a few seconds; it starts each engine
   once on 1 s of silence). End with one line: "Done. Hold Space in the chat box and talk." and, if Hermes printed a
   restart or reload hint during setup, repeat it.

## Choosing a different engine
Only if the user asks, or step 3 shows a poor fit. Recommendations:
- **Apple Silicon, macOS 14+:** keep the pick (mlx-whisper on the GPU + sherpa preview). 8 GB Macs get the 4-bit
  model automatically.
- **Low on memory:** `--final mlx-whisper:large-v3-turbo-q4` (Apple Silicon) or `--preview none`.
- **Not English:** `--language CODE`; the final engines (Whisper) understand ~100 languages.
- **CPU only (Linux, Windows, older macOS):** the pick (faster-whisper large-v3-turbo) is accurate but takes ~4 s
  per take. For speed in English: `--final faster-whisper:small.en` (less accurate).
- **NVIDIA GPU:** keep the pick; faster-whisper uses CUDA automatically when Hermes can see the GPU.
- **Battery / quietest:** `--preview none`, plus Settings → Engines → Transcribe while recording: **Off** (then
  nothing runs while they talk).
- **Punctuated live preview:** `--preview moonshine` (about one CPU core; not on Intel Macs or macOS 14; avoid on
  Windows, where its setup needs symbolic-link permission).
Re-run setup with those flags (dry run first, then ask). Engines already installed can also be switched without
downloads in Settings → Plugins → Better Voice → Engines.

## Rules
- Run setup only on the Hermes machine. Never run it with `device="user"`; the Desktop computer doesn't need it.
- Don't edit `~/.hermes/config.yaml` or `backends.json` by hand; setup and `hermes config set` are the only ways.
- Don't run it with `sudo`. Don't add `--yes`-style flags that don't exist; the flags are in `--help`.
- The "lower other audio" helper is a different skill (`better-voice-helper`); only mention it if they ask.
