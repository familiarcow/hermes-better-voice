# Better Voice

Fully local voice dictation for Hermes Desktop. Hold Space, talk, let go: your words appear while you speak and are
replaced by an accurate transcription when you stop. Audio never leaves your machine (or your own Hermes host).

## Quick start

On the computer that runs Hermes:

```bash
hermes plugins install FamiliarCow/hermes-better-voice
python3 ~/.hermes/plugins/better-voice/setup_runtime.py --language en     # your language: en, de, fr, ...
```

Setup looks at your machine, tells you what it picked and why, downloads those engines (up to ~1.8 GB, once),
enables the plugin and points Hermes's speech-to-text at it. Add `--dry-run` first to see the plan without
downloading or changing anything. It is safe to run again.

**Not on an Apple Silicon Mac?** Read **[docs/SETUP.md](docs/SETUP.md)** first. It has one path per kind of computer
(Intel Mac, Windows, Windows on ARM, Linux, Linux ARM, Hermes on another computer), what works there, and what to
use when it doesn't. Better Voice has only been tested on Apple Silicon; Intel Macs and Windows on ARM have no
engine yet. What's coming next: **[docs/ROADMAP.md](docs/ROADMAP.md)**.

Prefer to be walked through it? Enable the plugin (`hermes plugins enable better-voice`) and tell Hermes
**"set up Better Voice"**. The `better-voice-setup` skill runs the same setup, explains the engine choice and asks
before downloading.

Then, in Hermes Desktop:
- **Same computer as Hermes:** Capabilities → Plugins → **Rescan**, turn on **Better Voice**, then ⌘K →
  **Reload desktop plugins** (Ctrl+K on Windows and Linux).
- **Hermes runs on another computer:** on the computer with Hermes Desktop, Capabilities → Plugins →
  **Install from Git** → `FamiliarCow/hermes-better-voice` with **Desktop** checked. Nothing else to install there.

Hold **Space** in the composer and speak. Let go to finish, or press **Esc** to throw the take away.

---

## What you get

- **Live words, then accurate text.** A fast *live preview* engine shows words as you speak; a Whisper *final*
  engine replaces them with accurate text when you stop.
- **Live corrections.** With transcribe-while-recording on, the accurate engine also corrects the live text at each
  pause, while you are still talking.
- **Filler words removed.** "um", "uh", "erm" and "hmm" are left out (on by default; "like" and "you know" are kept).
- **Overlapping takes.** Start the next take while earlier ones are still transcribing; they land in order.
- **Insert at the cursor or over a selection.** Short fixes drop the trailing period and match capitalisation.
  Replacements never auto-send.
- **Send when it lands.** Press `Enter` during a take to send once the text arrives, or turn on auto-send.
- **Takes stay in their chat.** Switch chats while recording and that take is dropped; switch while it's transcribing
  and it lands in the chat you dictated it in. An auto-send that was already counting down still goes to that chat,
  never the one on screen ([details](docs/SETUP.md#switching-chats-while-dictating)).
- **Nothing gets lost.** `✕` cancels a take with Undo; unfinished takes survive a crash
  (⌘K → **Better Voice: restore recent dictations** / **retry failed dictations**).
- **Your trigger.** Hold `Space`, any other key or a mouse button (plus an optional second trigger), or the mic button.
- **Gentle animations** that follow Hermes Desktop's own motion, and switch off with macOS *Reduce motion*.
- **Lower other audio while dictating** (Mac, optional).

---

## Setup in detail

`setup_runtime.py` is the only part of Better Voice that uses the network. In one run it:

1. detects the machine (chip, macOS version, RAM, NVIDIA GPU) and your language, and picks the best engine pair;
2. installs each engine into its own virtualenv under `~/.hermes/better-voice/` with pinned packages, and downloads
   the models with sha256 checks (Whisper files already in your Hugging Face cache are reused);
3. records the pick in `~/.hermes/better-voice/backends.json`;
4. runs `hermes plugins enable better-voice`, `hermes config set stt.provider better_voice` and
   `hermes config set stt.streaming true` (false with no live preview), each only if it isn't already so. If it
   changes `stt.provider`, it prints the old value so you can switch back;
5. on machines where the final engine is `faster-whisper`, makes sure Hermes has it
   (`hermes tools post-setup faster_whisper`, Hermes's own local-Whisper install);
6. prints the Desktop next step.

If `hermes` is not on your PATH, steps 4–5 are printed for you to run instead.

| Command | What it does |
|---|---|
| `setup_runtime.py` | Everything above. |
| `--dry-run` | Print the plan: the pick and why, the downloads, the Hermes changes. Changes nothing. |
| `--language CODE` | Set `stt.language` first and pick engines for it. Strongly recommended (see below). |
| `--engines-only` | Install engines only; leave Hermes's plugin list and config alone. |
| `--preview ENGINE[:MODEL]`, `--final ENGINE[:MODEL]` | Override the pick (`--preview none` for no live preview). |
| `--add preview=…` / `--add final=…` | Install an extra engine without changing the pick (then choose it in Settings). |
| `--list` | Every engine and model: supported here, installed, size, licence. |
| `--check` | Verify what is installed (checksums plus a 1 s test decode per engine). Downloads nothing. |

**Always set your language.** Without `stt.language`, Whisper detects the language on every take, which costs about
4 s per take on `faster-whisper` (measured). Setup records the language in `backends.json` too, so the engine keeps
using it even if the config key is later removed.

---

## What setup picks

| Your machine | Live preview | Final engine | Wait after you stop |
|---|---|---|---|
| Apple Silicon Mac, macOS 14+, more than 8 GB | sherpa-onnx FastConformer | Whisper large-v3-turbo on the GPU (`mlx-whisper`) | **Measured** (M6): ~0.3–0.4 s for takes up to 12 s, ~1 s at 35 s. Older M-chips are slower (estimate). |
| Apple Silicon Mac, macOS 14+, 8 GB or less | sherpa-onnx FastConformer | Whisper large-v3-turbo 4-bit (`mlx-whisper`, 0.46 GB) | **Measured** (M6): 0.24–0.31 s, 0.72 s at 35 s. Base M1/M2: ~0.5–1.5 s (estimate). |
| Apple Silicon Mac, macOS 13 or older | sherpa-onnx FastConformer | Whisper large-v3-turbo on the CPU (`faster-whisper`) | ~4 s per take (**measured** on an M6's CPU). Updating to macOS 14+ and re-running setup gives you the GPU engine. |
| Linux or Windows (x64), NVIDIA GPU | sherpa-onnx FastConformer | Whisper large-v3-turbo with `faster-whisper`, on the GPU automatically | ~0.2–0.6 s on a recent card (**estimate**, not tested). |
| Linux (x64 or ARM) or Windows x64, CPU only | sherpa-onnx FastConformer | Whisper large-v3-turbo with `faster-whisper` on the CPU | ~4 s on a fast CPU; 5–15 s on older or laptop CPUs; much slower on small ARM boards (**estimate**, not tested). |
| Intel Mac, Windows on ARM | — | **None yet.** Hermes can't install `faster-whisper` there and the GPU engine needs Apple Silicon. | Setup says so and stops without changing anything. [docs/SETUP.md](docs/SETUP.md) lists what to use instead. |

- **Language other than English:** no live preview (every preview engine is English-only). The final text works in
  ~100 languages. Text appears when you stop.
- **Live preview speed (measured on an M6):** words appear about 0.3–0.4 s after you say them, using about half a
  CPU core. The preview is lowercase without punctuation; the accurate text replaces it.
- **Transcribe while recording** makes long takes finish sooner: with `mlx-whisper`, a 50 s take lands in ~0.4 s
  instead of ~1.1 s; with `faster-whisper` on the CPU, in ~4 s instead of ~10–14 s (both measured on an M6).
- Speeds for machines other than the M6 Mac mini they were measured on are estimates. Better Voice has only been
  tested on Apple Silicon Macs.

### Which engine should I pick?

Setup's pick is right for most people. Change it if one of these fits you:

| You… | Pick | How |
|---|---|---|
| have an Apple Silicon Mac | Keep the pick: `mlx-whisper` + sherpa preview | Nothing to do. |
| are low on memory (8 GB, lots of apps open) | 4-bit final model; or no live preview | `--final mlx-whisper:large-v3-turbo-q4` (Mac) · `--preview none`. On Macs with 16 GB or less the final engine also unloads after 10 idle minutes. |
| dictate in another language | Your language; no live preview | `--language de` (setup does the rest). |
| are on Linux / Windows / an Apple Silicon Mac on macOS 13 | Keep the pick for accuracy (~4 s); for speed in English, a smaller model | `--final faster-whisper:small.en` (faster, less accurate; English only). Turn on **Transcribe while recording** so long takes don't wait for the whole take. |
| have an NVIDIA GPU | Keep the pick; it uses the GPU | Nothing to do. If it runs on the CPU anyway: `hermes config set stt.local.device cuda` (needs CUDA 12 libraries). |
| care most about battery life / a quiet machine | No live preview, and transcribe-while-recording Off | `--preview none`, then Settings → Engines → **Transcribe while recording: Off**. Nothing runs while you talk, only a short burst when you stop. |
| want punctuation in the live words | Moonshine preview | `--preview moonshine` (about one CPU core; not on Intel Macs or macOS 14). |

Re-run setup with the flag (add `--dry-run` first to see the plan). Engines that are already installed can be
switched in **Settings → Plugins → Better Voice → Engines** without downloading anything.

---

## Settings

**Settings → Plugins → Better Voice** (or ⌘K → **Better Voice: settings**):

- **Recording:** the hold-to-talk trigger (a key or mouse button; `Space` by default), an optional **second
  trigger**, and the hold delay. Either trigger starts a take and only its own release stops it.
- **Engines:**
  - **Live preview engine** and **Final engine**, from the ones installed on the Hermes computer, with this
    machine's pick marked **(recommended)**. A choice applies from the next take, no restart. It is saved in
    `backends.json`, not Hermes's `config.yaml`.
  - **Transcribe while recording:** **Automatic** (default: on with `mlx-whisper`, off with `faster-whisper`), **On**
    or **Off**. When on, the final engine works through your take at each pause while you talk, so long takes
    finish sooner, and **live corrections** appear: words the accurate engine has confirmed replace the preview's
    words in place, with the preview's newest words dimmer after them. It is Automatic because on the test set
    `faster-whisper` got slightly less accurate this way (7.3 % vs 4.6 % word errors, from one dropped repeated
    sentence) while `mlx-whisper` did not (3.9 % vs 4.6 %).
  - **Unload when idle:** **5 min**, **10 min** (default), **30 min** or **Keep loaded**. The speech models load
    when you start a take (the live preview first, then the final engine, while you talk; about a second when the
    files are in the Mac's cache) and are let go after this long without a dictation, freeing about 2.5 GB.
  - **Last take** shows which engines your most recent dictation actually used.
- **Sound:** start/stop tone (`Off`, `Soft sub`, `Marimba`; click to preview) and, on a Mac,
  **Lower other audio while dictating** (below).
- **Text:** **Live preview** on/off, **Animations** (new words fade in, corrections cross-fade, landed text glows
  briefly; always off under *Reduce motion*), **Remove filler words**, and **Insert style** (`Inline` continues the
  line, `Block` puts each take in its own paragraph).
- **Sending:** auto-send after transcribing (off by default) with its delay, and include attachments.
- **Hermes interface:** **Better Voice replaces Hermes's voice controls** (on by default): Hermes's Dictate button and its dictation shortcut (⌃⇧D) are Better Voice's, the voice menu beside the mic carries Better Voice's options, and Hermes's duplicates (its voice-conversation button, "Read replies aloud") are hidden. Turn it off for all of Hermes's own voice controls.
- **Hands-free:** **Hands-free mode** (on by default: tap the voice button for hands-free, hold it to talk) and, under it: **Start/stop key**, **Tap the mic to start**,
  **Double-tap Space to start** (off by default), **Send after a pause** (off by default; when on, a **Pause
  length** of 0.5–30 s, 2 s to start),
  **Keep listening after Hermes replies**, **Turn off after** (2 / **5** / 15 / 30 min) and **Voice commands** with
  the three phrases. **Spoken replies** (off by default) and **Speak at most** sit under **Sound**. See
  [Hands-free mode](#hands-free-mode).

Recording indicators are always red; everything else follows your Hermes Desktop accent colour.

### Config keys (optional)

All under `stt.better_voice` in Hermes's config. Settings comes first: each key is used only until you choose that item
in Settings (or setup records an engine pick), and Settings says when one is in use. Choosing in Settings takes over
at once, no restart; the config line is then ignored. `shared_engine` has no Settings row, so it is config-only.

| Key | Values |
|---|---|
| `preview_backend` | `auto` (default) \| `sherpa-fastconformer` \| `moonshine` \| `none` |
| `preview_model` | a model from `--list`, or `auto`. The older `small` / `medium` / `none` still mean Moonshine at that size, or off. |
| `final_backend` | `auto` (default) \| `mlx-whisper` \| `faster-whisper` |
| `final_model` | a model from `--list`, or `auto`. With `final_backend auto`, a `faster-whisper`-only model (`small.en`, `base.en`) selects `faster-whisper`. |
| `transcribe_while_recording` | `true` \| `false`; used only until you choose Automatic/On/Off in Settings. |
| `idle_unload_minutes` | Let go of the speech models after this many idle minutes (frees ~2.5 GB); they reload while you start the next take (~1 s). Used only until you choose **Unload when idle** in Settings (default `10`). `0` = keep loaded. |
| `shared_engine` | `true` (default) \| `false`: run this profile's models in its own processes instead of the shared engine. |

The engine keys are used only while this profile has no engine pick saved (Settings or setup write it to
`backends.json`); `auto` then uses the pick setup recorded with the engine install. An engine that is selected but not installed is skipped with a warning in
the Hermes log. Other useful Hermes keys: `stt.language` (see above) and `stt.prompt` to bias the final text toward
names and jargon: `hermes config set stt.prompt "Your Company, Colleague Name, ProductName"`.

### Engines

| Engine | Good for | Runs on | Download | Licence |
|---|---|---|---|---|
| **Final:** `mlx-whisper` (`large-v3-turbo`, `large-v3-turbo-q4`) | Fastest accurate Whisper; all languages, prompts | Apple Silicon, macOS 14+ | 1.6 GB / 0.46 GB | MIT |
| **Final:** `faster-whisper` (`large-v3-turbo`, `small.en`, `base.en`) | NVIDIA GPUs, CPUs; the fallback everywhere it installs | Inside Hermes; not on Intel Macs or Windows on ARM | 1.6 GB / 0.49 GB / 0.15 GB | MIT |
| **Preview:** `sherpa-fastconformer` (`80ms`) | Lowest lag, about half a CPU core; lowercase, no punctuation | macOS, Linux, Windows | 0.14 GB | Apache-2.0 / CC-BY-4.0 |
| **Preview:** `moonshine` (`small`, `medium`) | Punctuated preview; about one CPU core | Apple Silicon (macOS 15+), Linux, Windows | 0.14 / 0.27 GB | MIT |
| **Preview:** `none` | No live words; least CPU and battery | — | — | — |

If the final engine fails on a take, that take falls back to `faster-whisper` (when Hermes has it), then to the
live preview's text.

---

## Hands-free mode

Talk to Hermes without holding anything. It's on by default (turn it off in **Settings → Plugins → Better Voice →
Hands-free**). Start it in one of these ways:

- tap your **start/stop key** (a key or mouse button you pick; it works anywhere in the window);
- tap the composer **voice button** (holding it is push-to-talk, like Telegram);
- use **⌘K → Better Voice: start/stop hands-free**, or give it a shortcut in Hermes **Settings → Keybindings**;
- **double-tap Space** in an empty composer (off by default).

While it is on, the microphone stays open (macOS shows its mic indicator). Each thing you say becomes a normal
Better Voice take: you see the live words, and the accurate text lands in the composer, where you can still edit
it. Pauses don't send anything: **the message sends when you stop hands-free** (or when you say "send it", which
sends straight away and keeps listening). After Hermes answers it is already listening for your next message.
Hold-to-talk keeps working as before.

- **Send after a pause** (off by default): turn it on to have the message send by itself after you stay quiet for
  the **Pause length** you set (any value from 0.5 to 30 s, in half seconds; 2 s to start). A bar fills first;
  start talking again before it fills and your words are added to the same message. With it on, stopping
  hands-free leaves unsent text in the composer instead of sending it.

- **While Hermes is replying** it keeps listening. Your next message waits and goes as soon as the reply has
  finished. It never interrupts a reply.
- **Voice commands**, said on their own after a short pause as the last thing you say, and removed from the
  message: **"send it"** sends now, **"scratch that"** throws away what you just said (said on its own, the
  previous thing you said), **"stop listening"** turns hands-free off. You can change each phrase, or clear it to
  turn that command off. "Can you send it" said in one breath is just text.
- **Stopping sends** (with Send after a pause off): the start/stop key or button, a tap on the mic, double-tap
  Space, ⌘K or your keybinding, the HUD/Portal **Voice dictation** menu row, or "stop listening" turn hands-free
  off and send what it put in the composer. A take still being transcribed lands first, in order, then the
  message goes to the chat it belongs to; if Hermes is still replying it waits and goes right after. A cough as
  the last take doesn't stop the send.
- **Stopping without sending:** the ✕ on the bar, Escape (see below), switching chats, a microphone error,
  turning Hands-free mode off in Settings, and turning itself off after 5 minutes without speech. That last one
  leaves a row in the composer saying so and that your message is still there, not sent.
- **Escape works in two steps** (in the hands-free composer, or with nothing focused): the first Escape throws
  away the take you're in (what is being recorded or still transcribing, and a send that is waiting) and keeps
  listening; the next Escape turns hands-free off without sending. With no take to throw away, the first Escape
  turns it off. Text already in the composer stays. While a reply is being read out, Escape only stops it. The bar
  says what Escape will do: *Esc cancels this take*, *Esc again exits hands-free* or *Esc exits hands-free*.
- **Switching chats** stops hands-free. A send that was already counting down still goes to the chat you said it
  in, never the one you switched to.
- **One bar.** While hands-free is on, the normal dictation bar stays in the composer the whole time, with a
  **Hands-free** pill and an accent edge. It doesn't disappear between takes: it only changes state. While you
  talk, its edge and waveform turn red and it shows your words as you say them (on one line, newest words in view)
  and the timer. Between takes it shows what will send the message: *Listening · sends when you stop* (or *·
  sends after a 2 s pause*), *Sending*, *Waiting for Hermes to finish, then sending*, or *Speaking the reply*. A
  take still being transcribed shows the usual thin progress line along the bottom. On the right: how to stop
  (your key and "stop listening"), what Escape does (hidden in a narrow composer; it's in the bar's tooltip),
  and one ✕ that stops without sending. The composer mic shows quiet bars in your accent colour at the room's
  level and turns red while you talk. With *Reduce motion* the bars stay still.
- **Each composer shows only its own.** With two composers on screen (a tile beside the main chat, the Portal
  composer), a take recording or still transcribing in one never shows in the other, and only the composer that
  is recording shows a red mic.
- **Spoken replies** (Settings → Sound, off by default) read Hermes's answer aloud with your Mac's own voice
  (macOS `say`; nothing to download), up to **2 sentences** by default (or 1 paragraph, or everything). It stops the
  moment you talk or press any key.
- Short noises (a cough, a door) and Whisper's usual near-silence guesses ("Thank you.") are ignored, and the
  speech models stay loaded while hands-free is on, so the first word after a long pause is not slow.
- Because hands-free replaces it, Hermes's own voice-conversation button (**Start voice conversation**, or **Talk to
  Hermes** in the redesigned composer) is now hidden by default. **Settings → Hermes interface** shows it again.
  Hermes's own voice shortcut (Ctrl+B) still opens Hermes's voice mode.

## One voice button per composer

With **Settings → Hermes interface → Better Voice replaces Hermes's voice controls** on (the default), each composer
has one Better Voice button where Hermes's mic is:

- **The button** (Hermes's **Dictate** button in the redesigned composer, the mic in the classic one): tap to start
  dictating, tap again to stop; hold to talk. With hands-free on and **Mic tap starts hands-free**, a tap starts
  hands-free instead. Enter / Space on the focused button toggles. Hermes's **dictation shortcut** (⌃⇧D, or whatever
  you set in Settings → Keybindings) toggles Better Voice in the composer it points at. The button is red while
  recording, accent while hands-free listens or a take is transcribing, and only in its own composer.
- **Its menu** (the ▾ beside Dictate, the "…" when the ▾ is folded away, or the folded **Voice** menu in the HUD):
  **Hands-free** on/off, **Spoken replies** on/off (Hermes's "Read replies aloud" row now controls this), the engine
  status (warm / loading / unloaded) and **Better Voice settings**. Hermes's voice-conversation rows are hidden. In
  the classic hover fan, the speaker disc is Spoken replies.
- Hermes's **wake word** stays Hermes's: it starts Hermes's own voice conversation, not Better Voice.
- Turning the setting off gives every one of these back to Hermes (the classic mic stays Better Voice's either way).

## Lower other audio while dictating

On a Mac, Better Voice can turn other sound (YouTube, Spotify, Music…) down while you hold to talk, then turn it back
up the moment you let go. Turn it on in **Settings → Plugins → Better Voice → Sound** and pick a level. The rows are
hidden on Windows and Linux.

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

- **Hermes and the Desktop app on the same Mac.** Nothing to install or set up: the Hermes server sets the volume
  (`osascript`) through the plugin's own `/api/plugins/better-voice/duck/*` routes.
- **Hermes on another machine** (for example a Mac mini you reach from a laptop). The server can't change your laptop's
  volume, so the laptop needs a small **helper**:
  1. Turn on **Lower other audio while dictating**. If the helper is missing, a new chat opens right away with a
     ready-made request. (If it doesn't, click the **Set up** button under the setting.)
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

## How it works

| Part | Where it runs | What it does |
|---|---|---|
| **Hermes half** (`engine.py`, `backends.py`, `shared_engine.py`, `workers/`, `dashboard/plugin_api.py`, `provider.py`) | The Hermes computer | Serves `/api/plugins/better-voice/*` and runs one queue of final transcriptions (shared with Hermes's own speech-to-text). The live-preview and `mlx-whisper` worker processes run in the shared engine (below); `faster-whisper` runs inside Hermes. |
| **Desktop half** (`desktop/plugin.js`) | Hermes Desktop | Records the mic (16 kHz mono), streams it to the Hermes half, draws the dictation row and the settings page, inserts the text and sends. |

Both halves are needed. If the Hermes half is disabled (for example after a Hermes upgrade), the dictation row shows
the command to turn it back on.

**One shared engine for every Hermes profile** (Mac and Linux; on Windows each profile runs its own). Hermes runs a second profile's plugin in that profile's own process,
which used to mean a second copy of the models. Now the model processes (live preview and `mlx-whisper`) run in one
small background engine per user (`shared_engine.py`, about 15 MB itself), reached over a private socket in
`~/.hermes/better-voice/run/` (`~/.hermes/live-whisper/run/` on older installs). The first profile that needs it
starts it; the others connect. A model stays loaded while any profile is using it and is let go once every profile's
**Unload when idle** time has passed; with nothing loaded the engine exits after 30 s. If it crashes it is started
again on the next take (a take caught mid-transcription is retried once); if it cannot be used at all, the profile
runs the models itself as before. A profile that has never picked engines uses the ones setup installed and picked
on this computer, so it needs no install of its own. `faster-whisper` still runs inside Hermes.

### Privacy between profiles

The shared engine is only an engine: it holds no profile's data and cannot list anything.

- **Settings travel with each request.** Language, prompt/vocabulary, thresholds, the engine choice and transcribe
  while recording are read by the calling profile from its own config and `backends.json` and sent with the request.
  The engine never reads any Hermes config or profile folder, and keeps nothing between requests.
- **Audio is sent, not shared.** The calling profile sends the take's audio over the socket. For the final pass the
  engine writes it to `run/tmp/` (`0600`) for the worker and deletes it as soon as the text is back. It never opens a
  profile's spool.
- **Takes stay in their profile.** Spool files, orphan recovery, "Last take", the timing model and history live
  under the calling profile's own `~/.hermes/…/better-voice/` and are only served by that profile's own routes. The
  engine has no notion of a take, so nothing it does can list another profile's dictations.
- **Nothing carries over between requests.** Each final request is a fresh decode with its own prompt (no previous
  text is conditioned on). Each preview take gets a fresh stream on whichever loaded preview process is free.
- **No secrets, no profile environment.** The engine and its workers start with a minimal environment (`PATH`,
  `HOME`, locale): no `HERMES_*` variables and no API keys from whichever profile happened to start it.
- **Only you can connect.** The run folder is `0700` and must be owned by you, the socket is `0600`, and the engine
  checks the connecting process's user id.

## Requirements

- **Hermes 0.23 or newer.**
- **Python 3.10+** on the Hermes computer for setup (macOS's own Python 3.9 is too old; setup finds a Homebrew/`uv`
  Python by itself, or tells you what to install).
- **Disk:** about 0.7 GB for the engine environments plus the models (1.6 GB Whisper, 0.14 GB live preview).
- `plugin.yaml` deliberately has no `python_dependencies`, so a Hermes update can never break the plugin with a
  version conflict.

## Privacy & limits

- **Local only:** no network requests while you dictate; only `setup_runtime.py` downloads, when you run it. The
  optional audio helper talks to `127.0.0.1` only.
- **Spooling:** finished takes (up to 10 minutes / 20 MB each) are kept in `~/.hermes/better-voice/spool/` (folder
  `0700`, files `0600`) so they survive a crash, and deleted once Desktop has the text (or after 24 hours). Unsent
  text is kept in memory for up to 6 hours for Restore. Raw audio is freed as soon as transcription finishes.
- **Known limits:**
  - Mic and Send button detection rely on English labels in Hermes Desktop; if one isn't matched, Hermes's own
    controls still work.
  - Auto-send with attachments falls back to text-only if the agent is busy and the Send button is disabled.
  - Undo after `✕` restores the dictation but not a queued send.
  - Tested on Apple Silicon Macs only. See [docs/SETUP.md](docs/SETUP.md) for other computers.

## Updates

Hermes checks installed plugins for updates by itself (once a day by default) and installs them unless you turned that
off with `hermes plugins auto-update off`. Better Voice makes no update check of its own.

**Settings → Better Voice → Version** shows your version. It moves to the top of the page, and the voice menu says
"Better Voice settings · update", when there is something for you to do:
- **Update available:** update in Capabilities → Plugins, or run `hermes plugins update better-voice`.
- **Installed but not running yet:** restart Hermes.
- **This app is behind Hermes:** press ⌘K → **Reload desktop plugins**. If Hermes runs on another computer, install
  again on this one: Capabilities → Plugins → **Install from Git** with **Desktop** and **Force reinstall** on.

## Uninstall

```bash
hermes config set stt.provider <your previous provider>     # setup printed it if it changed it
hermes plugins remove better-voice
rm -rf ~/.hermes/better-voice                              # engines, models (~2 GB) and the shared engine's run/ folder
```

On the same computer, the Desktop half goes away with the plugin. On a separate Desktop computer, or if you
installed it by hand, delete `~/.hermes/desktop-plugins/better-voice` there. Remove the audio helper first if you set it up (Settings → **Remove**).
To pause Better Voice instead: `hermes plugins disable better-voice`.

## Tests

```bash
python3 tests/setup_onboard.py                          # one-step setup: picks per machine, dry run, Hermes steps (stubbed)
python3 tests/setup_doc.py                              # docs/SETUP.md: a section per computer, links, labels, matches setup's output
python tests/skill.py                                   # both skills registered; helper paths match plugin.js
python tests/smoke.py your.wav                          # the configured/auto engine pair (16 kHz mono, ~10 s)
python tests/smoke.py --final faster-whisper your.wav   # the in-process fallback engine
python tests/smoke.py --preview moonshine your.wav
python tests/engines.py your.wav                        # routing, fallback, timeout kill/respawn, ETA per engine
python tests/stream.py your.wav                         # transcribe while recording: cuts, tail-only release, live corrections
python tests/language.py                                # stt.language: setup reads/records it, every engine gets it
python tests/idle.py your.wav                           # idle unload of the final worker + reload on record start
python tests/shared_engine.py                           # shared engine: two profiles, privacy, lock race, crash restart, idle (no models)
python tests/eta.py your-30s.wav                        # progress estimate per engine/mode
python tests/hardening.py your.wav
python tests/picker.py                                  # Settings engine picker routes (temp runtime dir; no audio)
python tests/duck.py [--real]                           # lower-audio gateway routes (--real changes the volume briefly)
python3 tests/helper.py [--fake] [--launchagent] [--self-remove]   # the laptop helper (test copy on other ports)
python3 tests/no_raw_bridge.py                          # plugin.js and the helper never touch Desktop's raw bridge
node tests/engines_view.mjs                             # Engines section choices and notes
node tests/idle_view.mjs                                # Unload when idle choices and config note
node tests/livefix.mjs                                  # live corrections: confirmed text vs preview tail
node tests/triggers.mjs                                 # first/second trigger rules
node tests/duck_client.mjs                              # lower-audio client: hold/renew/release
node tests/autosetup.mjs                                # lower-audio settings states and helper setup
node tests/mic_worklet.mjs                              # mic capture blocks and fallback
node tests/anim.mjs                                     # text animations and motion tokens
node tests/quietbanner.mjs                              # profile without Better Voice: silent until you try to dictate
node tests/dictatebtn.mjs                               # Dictate button / shortcut / voice menus (jsdom, real plugin.js)
```

## Licence

MIT. See `LICENSE` and `NOTICE.md` (sherpa-onnx and the NVIDIA FastConformer model (CC-BY-4.0), mlx-whisper / MLX,
Moonshine, `faster-whisper`, and `smart-dictation`'s `local_stt.py`).
