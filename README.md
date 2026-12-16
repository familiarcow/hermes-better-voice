# Better Voice

Fully local voice dictation for Hermes Desktop.

- **Live preview + accurate final pass:** words stream in while you talk (sherpa-onnx FastConformer, or Moonshine), then get replaced with an accurate final transcription when you stop (Whisper `large-v3-turbo`: on the Apple GPU via `mlx-whisper`, or `faster-whisper`). See [Choosing an engine](#choosing-an-engine).
- **Overlapping takes:** keep dictating while earlier takes finish transcribing. Each take gets its own row in the dictation bar and lands in order.
- **Insert at cursor or replace highlighted text:** place your cursor mid-sentence or highlight a phrase and hold Space (a quick tap still types a space). Short fixes automatically drop trailing punctuation and match capitalization, and replacements never auto-send.
- **Clean Escape abort:** press `Esc` while recording or transcribing to quit cleanly — nothing is transcribed or inserted.
- **Queued send & optional auto-send:** press `Enter` while transcribing to send once the text lands, or enable auto-send for an in-bar countdown ring (type, record again, click `✕`, or press `Esc` to cancel). Attachments go along when the composer's Send button is available.
- **Crash & dropout recovery:** cancelling a row with `✕` offers Undo. Unfinished takes are spooled locally and recoverable via `⌘K` → **Better Voice: restore recent dictations**; failed takes can be retried via `⌘K` → **Better Voice: retry failed dictations**.
- **Your trigger:** hold `Space` (works even when focus is on the chat instead of the composer), pick any key or mouse button (plus an optional second one), or hold/tap the mic button.
- **100% local:** audio never leaves your machine (or your own Hermes host).

---

## Architecture

Better Voice has two halves that work together:

| Component | Where it runs | What it does |
|---|---|---|
| **Gateway half** (`engine.py`, `backends.py`, `workers/`, `dashboard/plugin_api.py`, `provider.py`) | Your Hermes host | Serves `/api/plugins/better-voice/*`, manages up to 2 isolated live-preview worker subprocesses, and runs a single FIFO final-transcription queue (shared with Hermes's stock STT provider). The final pass runs in a persistent worker in its own venv (`mlx-whisper`) or inside Hermes (`faster-whisper`, also the fallback). |
| **Desktop half** (`desktop/plugin.js`) | Hermes Desktop | Captures mic audio (16 kHz mono PCM), streams offset-addressed chunks with retries, renders the dictation bar & settings page, and handles cursor insertion, Escape abort, and sending. |

Both halves are required. If the server plugin is disabled (for example after a Hermes upgrade), the dictation bar shows an inline notice with the command to re-enable it.

### Why two models?

- **Live preview** (sherpa-onnx FastConformer or Moonshine, English streaming, isolated venv): fast enough to show words as you speak, but less accurate on names and jargon. Optional.
- **Final pass, Whisper `large-v3-turbo`** (~1.6 GB): accurate whole-utterance transcription once you stop talking, with your `stt.prompt` vocabulary and `stt.language`.

---

## Requirements

- **Hermes 1.0+** (also works on 0.23+). **`faster-whisper`** in Hermes's Python environment (included with Hermes's local STT / `stt-whisper` support) is the universal final engine and the fallback; on Apple Silicon the default final engine (`mlx-whisper`) lives in its own venv instead.
  - `plugin.yaml` intentionally omits `python_dependencies` so Hermes updates never hit version conflicts and auto-disable the plugin.
- **Python 3.10+** on the Hermes host for `setup_runtime.py` (macOS's system Python 3.9 is too old; the script auto-detects Homebrew/newer Pythons).
- Tested on **macOS (Apple Silicon)**.
- Disk: about 0.6 GB (mlx venv) + 0.1 GB (sherpa venv) + the models (1.6 GB Whisper, 0.14 GB FastConformer).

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

`setup_runtime.py` is the only step that uses the network. It detects your machine, installs the best engine pair for it into `~/.hermes/better-voice/` (one venv per engine, pinned packages, sha256-verified model files; Whisper files already in your Hugging Face cache are reused) and records the choice in `backends.json`. Run `python3 ~/.hermes/plugins/better-voice/setup_runtime.py --check` at any time to verify what is installed (checksums plus a 1 s smoke decode per engine).

### 2. Desktop half (on the machine running Hermes Desktop)

- **Same machine as Hermes:** Hermes syncs `desktop/plugin.js` automatically on Rescan or restart. Open **Capabilities → Plugins**, enable Better Voice for Desktop, and run `⌘K` → **Reload desktop plugins**.
- **Remote Hermes host:** install the desktop half via **Install from Git** (Desktop target checked), or copy `desktop/plugin.js` to `~/.hermes/desktop-plugins/better-voice/plugin.js` on your laptop, then run `⌘K` → **Reload desktop plugins**.

If you previously installed another dictation plugin (such as `hold-to-talk` or `voice-hud`), remove it from `~/.hermes/desktop-plugins` so they don't compete for the same keys.

### 3. Use it

Hold **Space** in the composer and speak. Release to finalize, or press **Esc** to abort cleanly.

---

## Choosing an engine

Better Voice uses two engines: a fast **live preview** that shows words while you talk, and a more accurate
**final** pass that replaces them when you stop. `setup_runtime.py` detects your machine and installs the best
pair for it. You can switch to any other supported engine at any time.

### What setup picks

| Your machine | Live preview | Final transcription | Typical wait after you stop |
|---|---|---|---|
| Apple Silicon Mac (macOS 14+), 16 GB+ | sherpa-onnx FastConformer | Whisper large-v3-turbo on the GPU (`mlx-whisper`) | ~0.3–0.4 s for 1–12 s takes, ~0.8 s at 35 s (measured on an M6; slower chips more) |
| Apple Silicon Mac (macOS 14+), 8 GB | sherpa-onnx FastConformer | Whisper large-v3-turbo 4-bit (`mlx-whisper`) | ~0.3 s (measured on an M6 in the engine spike) |
| Everything else (Intel Mac, Linux, Windows) | sherpa-onnx FastConformer | Whisper large-v3-turbo (`faster-whisper`; CUDA on NVIDIA if you set `stt.local.device cuda`) | ~4 s+ on a CPU; much less on an NVIDIA GPU |

The live preview is English-only and lowercase without punctuation; the final text replaces it about a third of a
second after you stop. Both final engines are Whisper, so `stt.prompt` (vocabulary) and `stt.language` work with either.
If the final engine fails, that take falls back to `faster-whisper` (when it is installed in Hermes), then to the
preview text.

### See what is available and installed

```bash
python3 ~/.hermes/plugins/better-voice/setup_runtime.py --list
python3 ~/.hermes/plugins/better-voice/setup_runtime.py --check
```

### Switch engines in Settings

**Settings → Plugins → Better Voice → Engines** has two dropdowns, **Live preview engine** and **Final engine**.
They list only the engines installed on the computer running Hermes, and mark this machine's pick
**(recommended)**. Your choice is saved as the profile in `backends.json` on the Hermes computer (Hermes's
`config.yaml` is not touched) and applies from your next dictation, with no restart.

- If an engine your machine supports isn't installed, a note under the dropdown names it, with the setup command to
  copy. Run that on the computer Hermes runs on; Settings never downloads or installs anything itself.
- If your Hermes config sets one of the keys below, that key still wins; Settings says so and shows what is in use.
- **Last take** shows the engines your most recent dictation actually used, including a fallback to `faster-whisper`
  if the chosen final engine failed.

The gateway route behind it is `GET /api/plugins/better-voice/engines` (installed engines and models, what this
machine supports, the saved pick, what is in use, the recommendation and the last take) and `POST` the same path with
`{"preview": "ENGINE[:MODEL]" | "none", "final": "ENGINE[:MODEL]"}`.

### Switch engines from the command line

Install the engine once (this is the only step that downloads), then select it:

```bash
python3 ~/.hermes/plugins/better-voice/setup_runtime.py --add preview=moonshine:small
hermes config set stt.better_voice.preview_backend moonshine
```

Set a key back to `auto` (or remove it) to return to setup's choice. The change applies to your next dictation; no
restart is needed. To change setup's choice itself, re-run setup with `--preview ENGINE[:MODEL]` /
`--final ENGINE[:MODEL]`.

| Engine | Use it for | Runs on | Download | Licence |
|---|---|---|---|---|
| **Final:** `mlx-whisper` (`large-v3-turbo`, `large-v3-turbo-q4`) | Fastest Whisper on Apple Silicon; all languages, prompts | Apple Silicon, macOS 14+ | 1.6 GB / 0.46 GB | MIT |
| **Final:** `faster-whisper` (`large-v3-turbo`, `small.en`, `base.en`) | NVIDIA GPUs; universal fallback (slow on CPU: ~4 s+) | Everywhere (inside Hermes) | 1.6 GB | MIT |
| **Preview:** `sherpa-fastconformer` (`80ms`) | Lowest lag (~0.3–0.4 s), about half a CPU core; lowercase, no punctuation | macOS, Linux, Windows | 0.1 GB | Apache-2.0 / CC-BY-4.0 |
| **Preview:** `moonshine` (`small`, `medium`) | Punctuated preview; ~1 CPU core | Apple Silicon (macOS 15+), Linux, Windows | 0.14 / 0.27 GB | MIT |
| **Preview:** `none` | No live words; lowest resource use | — | — | — |

Config keys (all under `stt.better_voice`, all optional):

| Key | Values |
|---|---|
| `preview_backend` | `auto` (default) \| `sherpa-fastconformer` \| `moonshine` \| `none` |
| `preview_model` | engine model from the table, or `auto`. The older `small` / `medium` / `none` still mean Moonshine at that size, or off. |
| `final_backend` | `auto` (default) \| `mlx-whisper` \| `faster-whisper` |
| `final_model` | engine model from the table, or `auto`. With `final_backend auto`, a `faster-whisper`-only model (`small.en`, `base.en`) selects `faster-whisper`. |
| `transcribe_while_recording` | `false` (default) \| `true`. See below. |
| `idle_unload_minutes` | Stop the final engine's worker process after this many idle minutes (frees its ~1.5–2 GB); it reloads when you next start recording. Default: `10` on Macs with 16 GB or less, never on bigger machines. `0` = never. |

`auto` uses the profile setup recorded in `backends.json`; without one (an install from before engines were
selectable) it is Moonshine + `faster-whisper`, exactly as before. An engine that is selected but not installed is
skipped with a warning in the Hermes log.

### Transcribe while recording (optional, off by default)

`hermes config set stt.better_voice.transcribe_while_recording true` makes the final engine start on your take while
you are still talking: at each pause of 0.6 s or more (once at least 6 s have built up), or at the quietest moment
after about 24 s without a pause, the finished stretch is transcribed in the background. When you release, only the
last stretch is left, so long takes finish sooner. Short takes (under about 6 s) are unchanged.

It is off by default because on the test set the `faster-whisper` engine was slightly less accurate in this mode
(WER 7.3 % vs 4.6 % for one pass over the whole take, from one dropped repeated sentence); `mlx-whisper` was not
(3.9 % vs 4.6 %). If a stretch fails, the take quietly gets one normal pass over the whole recording at release.

**Live corrections.** With this on and **Live preview** enabled, the dictation row also shows the final engine's text
as each stretch finishes: the words it has confirmed are drawn in the normal colour, replacing the fast preview's
words in place, and the preview's not-yet-confirmed tail stays dimmer after them. Corrected words fade in like new
words (Settings → Text → Animations; still under `prefers-reduced-motion`). Corrections arrive about 1-2 s after each
pause, so on short takes (no stretch yet) the row looks exactly as before. With Live preview off nothing changes.

Tips:
- Always set your language (`hermes config set stt.language en`) before running setup. With `faster-whisper`, leaving
  it unset makes every take about twice as slow (language detection). Setup reads `stt.language` (it never writes your
  config), records it in `backends.json`, and the engine passes it to every final engine, also if the config key is
  later removed. For a language other than English setup picks no live preview, because every preview engine is
  English-only (an explicit `preview_backend` is still honoured).
- Low on memory? The `mlx-whisper` worker is stopped after 10 idle minutes on Macs with 16 GB or less
  (`idle_unload_minutes`); the next recording reloads it while you talk (about 1 s). Also: `final_model large-v3-turbo-q4` (Apple Silicon, after `setup_runtime.py --add final=mlx-whisper:large-v3-turbo-q4`) or `preview_backend none`.
- Bias the final pass toward names, acronyms, and project jargon: `hermes config set stt.prompt "Your Company, Colleague Name, ProductName"`.

---

## Settings

Open **Settings → Plugins → Better Voice** (or `⌘K` → **Better Voice: settings**):

- **Trigger:** hold-to-talk key or mouse button (default `Space`), an optional **second trigger** (none by default;
  same rules, can't be the same as the first; **Clear** removes it), plus hold delay. Either trigger starts a take and
  the release of that same trigger stops it; pressing the other one mid-take does nothing.
- **Feedback:** start/stop sound (`Off`, `Soft sub` default, or `Marimba` with preview), live preview on/off.
- **Animations** (on by default, Text section): new live words fade in from your accent colour, a corrected word cross-fades in place, the newest not-yet-confirmed words shimmer softly, dictated text glows briefly where it lands in the composer, dictation rows slide in and out, and the mic eases from red to your accent while transcribing. Timing and easing match Hermes Desktop's own motion tokens. Always off when macOS *Reduce motion* is on.
- **Insertion:** insert style (`space` or `newline`).
- **Sending:** auto-send after transcribing (off by default), countdown delay, include attachments.
- **UI:** optionally hide Hermes's stock voice-conversation button (off by default). Recording indicators stay red; other accents follow your Hermes Desktop theme.
- **Engines:** the live preview and final engine, from the ones installed (see [Choosing an engine](#choosing-an-engine)).
- **Lower other audio while dictating** (macOS, off by default): see below.

---

## Lower other audio while dictating

On a Mac, Better Voice can turn other sound (YouTube, Spotify, Music…) down while you hold to talk, then turn it back
up the moment you let go. Turn it on in **Settings → Plugins → Better Voice** and pick a level. The rows are hidden on
Windows and Linux.

- **The level is a share of your current volume.** At 25% (the default), a volume of 60 becomes 15; 0% is silent; the
  slider goes up to 50%. Nothing is ever turned up.
- **The beeps stay audible.** The volume goes down just after the start beep and back up just before the stop beep.
- **It never gets stuck low:**
  - Esc, cancel and a lost microphone restore it at once, like a normal release.
  - While you talk, the plugin renews a 3-second lease every second. If Hermes quits or crashes, the window reloads or
    the network drops, the volume comes back by itself within about 3 seconds.
  - The original volume is written to disk before it's lowered. A crash of the part doing the lowering is repaired
    the next time that part starts.
- **Your own changes win.** If you change the volume during a take, it's left where you put it.
- It changes the Mac's main output volume, so a notification that arrives mid-take is quieter too.

### Same computer vs. separate computers

- **Hermes and the Desktop app on the same Mac.** Nothing to install: the Hermes server sets the volume (`osascript`)
  through the plugin's own `/api/plugins/better-voice/duck/*` routes. Settings shows "✓ Works on this computer".
- **Hermes on another machine** (for example a Mac mini you reach from a laptop). The server can't change your laptop's
  volume, so the laptop needs a small **helper**:
  1. Turn on **Lower other audio while dictating**. If the helper is missing, a new chat opens right away with a
     ready-made request. (If it doesn't, click the **Set up** button under the setting: Settings shows "Needs a small
     helper on this computer".)
  2. Press Enter in that chat, then approve the one command the agent runs on your laptop. It uses Hermes's
     "Execution on this computer"; the plugin's `better-voice-helper` skill tells the agent the exact steps.
  3. Back in Settings, the row switches to "✓ Connected (v1.0)" within a couple of seconds.
  4. "Update available" and "Helper not responding" show the same way (a highlighted **Update** or **Repair**
     button); click it, press Enter, approve. **Remove** works the same way.
  5. **Copy command** puts the same one-line command on your clipboard, if you'd rather paste it into Terminal
     yourself (or execution on your computer is off).

**What the helper is:**
- a Perl script that ships with macOS's built-in Perl, inside this plugin's desktop folder
  (`~/.hermes/desktop-plugins/better-voice/helper/`);
- run as a LaunchAgent, with no compiler, no download and no `sudo`;
- listening on `127.0.0.1:47821` only, and answering only Better Voice (a key the plugin generates and gives it at
  install). It refuses requests from web pages.

**Where it lives:**
- `~/Library/Application Support/Better Voice/helper/`
- `~/Library/LaunchAgents/com.familiarcow.better-voice-helper.plist`

**Removing it.** Click **Remove**, or run:

```bash
bash ~/.hermes/desktop-plugins/better-voice/helper/uninstall.sh
```

Or by hand:
1. Run `launchctl bootout gui/$(id -u)/com.familiarcow.better-voice-helper`.
2. Delete `~/Library/LaunchAgents/com.familiarcow.better-voice-helper.plist`.
3. Delete the `~/Library/Application Support/Better Voice/helper` folder.

If the helper hears nothing from Better Voice for 30 days, it removes itself.

---

## Privacy & limits

- **Local only:** zero external network requests at runtime; only `setup_runtime.py` downloads models when you run it. The optional audio helper talks to `127.0.0.1` only.
- **Spooling:** ended takes (up to 10 minutes / 20 MB each) are spooled to `$HERMES_HOME/better-voice/spool/` (directory `0700`, files `0600`) so they survive a crash or restart. Spool files are deleted as soon as the desktop acknowledges delivery (or after 24 hours). Undelivered finished text is retained in memory for up to 6 hours for Restore; raw PCM buffers are freed as soon as transcription finishes or is cancelled.
- **Known limits:**
  - Mic and Send button detection rely on English ARIA labels; if a label isn't matched, stock Hermes controls still work.
  - Auto-send with attachments falls back to text-only if the agent is busy and the Send button is disabled.
  - Undo after clicking `✕` restores the dictation but does not re-queue a cancelled send.
  - Tested on macOS (Apple Silicon) only. Engine timings for other machines are estimates.

---

## Tests

Gateway engine and hardening tests (pass a 16 kHz mono WAV of about 10 s; much shorter clips fail the live-partials checks):

```bash
python tests/smoke.py your.wav                          # the configured/auto engine pair
python tests/smoke.py --final faster-whisper your.wav   # the in-process fallback engine
python tests/smoke.py --preview moonshine your.wav
python tests/engines.py your.wav                        # routing, fallback, timeout kill/respawn, ETA per engine
python tests/stream.py your.wav                         # transcribe while recording: cuts, tail-only release, fallbacks
python tests/language.py                                # stt.language: setup reads/records it, every engine gets it
python tests/idle.py your.wav                           # idle unload of the final worker + reload on record start
python tests/eta.py your-30s.wav                        # progress estimate: per engine/mode, ~0 without speech, windows
python tests/hardening.py your.wav
python tests/picker.py                                  # Settings engine picker routes (temp runtime dir; no audio)
node tests/engines_view.mjs                             # the Engines section's dropdown choices and notes
```

"Lower other audio" tests. On a Mac, `--real` and `tests/helper.py` change the real output volume briefly and always
restore it:

```bash
python tests/duck.py [--real]            # gateway routes: relative level, lease, crash restore, manual change
python3 tests/helper.py [--fake] [--launchagent] [--self-remove]   # the laptop helper (test copy on other ports)
node tests/duck_client.mjs               # the desktop client's hold/renew/release sequence and mode choice
node tests/autosetup.mjs                 # settings status states and when turning the setting on opens setup
node tests/mic_worklet.mjs               # mic worklet: 2048-sample blocks, PCM conversion unchanged, ScriptProcessor fallback
node tests/anim.mjs                      # text animations + motion tokens: fade-in vs correction, shimmer, glow, no stray timings
python tests/skill.py                    # the setup skill is registered and matches plugin.js
python3 tests/no_raw_bridge.py           # plugin.js and the helper never touch Desktop's raw renderer bridge
```

---

## Uninstall / roll back

```bash
hermes plugins disable better-voice
hermes config set stt.provider <previous-provider>
rm -rf ~/.hermes/desktop-plugins/better-voice
```

If you set up the audio helper, remove it first (Settings → **Remove**, or `uninstall.sh` as shown above).

---

## Licence

MIT. See `LICENSE` and `NOTICE.md` (sherpa-onnx and the NVIDIA FastConformer model (CC-BY-4.0), mlx-whisper / MLX, Moonshine, `faster-whisper`, and `smart-dictation`'s `local_stt.py`).
