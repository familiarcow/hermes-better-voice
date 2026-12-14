# Better Voice

Fully local voice dictation for Hermes Desktop.

- **Live preview + accurate final pass:** words stream in while you talk (Moonshine), then get replaced with an accurate final transcription when you stop (Whisper `large-v3-turbo` via `faster-whisper`).
- **Overlapping takes:** keep dictating while earlier takes finish transcribing. Each take gets its own row in the dictation bar and lands in order.
- **Insert at cursor or replace highlighted text:** place your cursor mid-sentence or highlight a phrase and hold Space (a quick tap still types a space). Short fixes automatically drop trailing punctuation and match capitalization, and replacements never auto-send.
- **Clean Escape abort:** press `Esc` while recording or transcribing to quit cleanly — nothing is transcribed or inserted.
- **Queued send & optional auto-send:** press `Enter` while transcribing to send once the text lands, or enable auto-send for an in-bar countdown ring (type, record again, click `✕`, or press `Esc` to cancel). Attachments go along when the composer's Send button is available.
- **Crash & dropout recovery:** cancelling a row with `✕` offers Undo. Unfinished takes are spooled locally and recoverable via `⌘K` → **Better Voice: restore recent dictations**; failed takes can be retried via `⌘K` → **Better Voice: retry failed dictations**.
- **Your trigger:** hold `Space` (works even when focus is on the chat instead of the composer), pick any key or mouse button, or hold/tap the mic button.
- **100% local:** audio never leaves your machine (or your own Hermes host).

---

## Architecture

Better Voice has two halves that work together:

| Component | Where it runs | What it does |
|---|---|---|
| **Gateway half** (`engine.py`, `dashboard/plugin_api.py`, `provider.py`) | Your Hermes host | Serves `/api/plugins/better-voice/*`, manages up to 2 isolated Moonshine worker subprocesses for live preview, and runs a single FIFO `faster-whisper` queue for final transcription (shared with Hermes's stock STT provider). |
| **Desktop half** (`desktop/plugin.js`) | Hermes Desktop | Captures mic audio (16 kHz mono PCM), streams offset-addressed chunks with retries, renders the dictation bar & settings page, and handles cursor insertion, Escape abort, and sending. |

Both halves are required. If the server plugin is disabled (for example after a Hermes upgrade), the dictation bar shows an inline notice with the command to re-enable it.

### Why two models?

- **Moonshine** (`small` or `medium` English streaming, ~0.1 s lag, isolated venv): fast enough to show words as you speak, but less accurate on names and jargon. Optional (`--live none` skips it).
- **Whisper `large-v3-turbo`** (via `faster-whisper`, ~1.6 GB): accurate whole-utterance transcription once you stop talking.

---

## Requirements

- **Hermes 1.0+** (also works on 0.23+) with **`faster-whisper`** installed in Hermes's Python environment (included with Hermes's local STT / `stt-whisper` support).
  - `plugin.yaml` intentionally omits `python_dependencies` so Hermes updates never hit version conflicts and auto-disable the plugin.
- **Python 3.10+** on the Hermes host for `setup_runtime.py` (macOS's system Python 3.9 is too old; the script auto-detects Homebrew/newer Pythons).
- Tested on **macOS (Apple Silicon)**.

---

## Install

Repo: `https://github.com/FamiliarCow/hermes-better-voice`

### 1. Server half (on the machine running Hermes)

```bash
hermes plugins install FamiliarCow/hermes-better-voice
python3 ~/.hermes/plugins/better-voice/setup_runtime.py
hermes plugins enable better-voice
hermes config set stt.provider better_voice
hermes config set stt.streaming true
```

`setup_runtime.py` is the only step that uses the network (downloads Moonshine ~100–300 MB into `~/.hermes/better-voice/venv` and the Whisper weights ~1.6 GB into the Hugging Face cache, then cleans up its temporary setup venv). Run `python3 ~/.hermes/plugins/better-voice/setup_runtime.py --check` at any time to verify what is installed, including `faster-whisper`.

### 2. Desktop half (on the machine running Hermes Desktop)

- **Same machine as Hermes:** Hermes syncs `desktop/plugin.js` automatically on Rescan or restart. Open **Capabilities → Plugins**, enable Better Voice for Desktop, and run `⌘K` → **Reload desktop plugins**.
- **Remote Hermes host:** install the desktop half via **Install from Git** (Desktop target checked), or copy `desktop/plugin.js` to `~/.hermes/desktop-plugins/better-voice/plugin.js` on your laptop, then run `⌘K` → **Reload desktop plugins**.

If you previously installed another dictation plugin (such as `hold-to-talk` or `voice-hud`), remove it from `~/.hermes/desktop-plugins` so they don't compete for the same keys.

### 3. Use it

Hold **Space** in the composer and speak. Release to finalize, or press **Esc** to abort cleanly.

---

## Model options

| Goal | Command |
|---|---|
| Default: live preview + best accuracy | `setup_runtime.py` |
| Better live preview, more CPU (~1.7 cores) | `setup_runtime.py --live medium` |
| Lightest install, no live preview | `setup_runtime.py --live none` |
| Lower RAM for final transcription | `setup_runtime.py --final small.en` |

You can change the final model later with:

```bash
hermes config set stt.better_voice.final_model small.en
```

Bias the model toward names, acronyms, and project jargon:

```bash
hermes config set stt.prompt "Your Company, Colleague Name, ProductName"
```

---

## Settings

Open **Settings → Plugins → Better Voice** (or `⌘K` → **Better Voice: settings**):

- **Trigger:** hold-to-talk key or mouse button (default `Space`), plus hold delay.
- **Feedback:** start/stop sound (`Off`, `Soft sub` default, or `Marimba` with preview), live preview on/off.
- **Insertion:** insert style (`space` or `newline`).
- **Sending:** auto-send after transcribing (off by default), countdown delay, include attachments.
- **UI:** optionally hide Hermes's stock voice-conversation button (off by default). Recording indicators stay red; other accents follow your Hermes Desktop theme.

---

## Privacy & limits

- **Local only:** zero external network requests at runtime; only `setup_runtime.py` downloads models when you run it.
- **Spooling:** ended takes (up to 10 minutes / 20 MB each) are spooled to `$HERMES_HOME/better-voice/spool/` (directory `0700`, files `0600`) so they survive a crash or restart. Spool files are deleted as soon as the desktop acknowledges delivery (or after 24 hours). Undelivered finished text is retained in memory for up to 6 hours for Restore; raw PCM buffers are freed as soon as transcription finishes or is cancelled.
- **Known limits:**
  - Mic and Send button detection rely on English ARIA labels; if a label isn't matched, stock Hermes controls still work.
  - Auto-send with attachments falls back to text-only if the agent is busy and the Send button is disabled.
  - Undo after clicking `✕` restores the dictation but does not re-queue a cancelled send.
  - Tested on macOS (Apple Silicon) only.

---

## Tests

Gateway engine and hardening tests (pass any short 16 kHz mono WAV):

```bash
python tests/smoke.py your.wav
python tests/hardening.py your.wav
```

---

## Uninstall / roll back

```bash
hermes plugins disable better-voice
hermes config set stt.provider <previous-provider>
rm -rf ~/.hermes/desktop-plugins/better-voice
```

---

## Licence

MIT. See `LICENSE` and `NOTICE.md` (Moonshine, `faster-whisper`, and `smart-dictation`'s `local_stt.py`).
