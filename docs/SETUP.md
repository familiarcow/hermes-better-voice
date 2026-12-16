# Setting up Better Voice on your computer

Better Voice was built and tested on one Apple Silicon Mac (an M6 Mac mini). This guide says what to expect on other
computers and what to do when it doesn't work there.

How the labels work:
- **measured**: timed on that M6 Mac mini.
- **estimate**: worked out from the M6 numbers or from what the engines claim. Nobody has timed it.
- **untested**: the code should handle it, but nobody has run it on that kind of computer.

## First: which computer matters?

Better Voice has two halves:
- The **Hermes half** does the speech recognition. It runs on the computer where Hermes (the gateway) runs, and that
  is the computer you run setup on. **The rest of this guide is about that computer.**
- The **Desktop half** is the dictation row and settings inside Hermes Desktop. It runs on Mac, Windows and Linux. It
  only records the mic and sends the audio to the Hermes half; nothing is installed for it.

If Hermes runs on a different computer from the one you sit at, see
[Hermes on another computer](#hermes-on-another-computer).

## At a glance

| Hermes computer | Live words while you talk | Accurate text when you stop | Wait after you stop | Tested? |
|---|---|---|---|---|
| [Apple Silicon Mac, macOS 14+](#apple-silicon-mac) | yes (sherpa-onnx) | Whisper on the GPU (`mlx-whisper`) | 0.26–0.39 s for takes up to 12 s, ~1 s at 35 s (**measured**) | yes |
| [Apple Silicon Mac, macOS 13 or older](#apple-silicon-mac) | yes | Whisper on the CPU (`faster-whisper`) | ~4 s (**measured** on the M6's CPU) | partly |
| [Intel Mac](#intel-mac) | — | **none in Better Voice** | — | — |
| [Windows x64 with NVIDIA](#windows-x64) | yes | Whisper on the GPU (`faster-whisper`) | 0.2–0.6 s (**estimate**) | **untested** |
| [Windows x64, no NVIDIA](#windows-x64) | yes | Whisper on the CPU (`faster-whisper`) | ~4 s on a fast CPU, 5–15 s on older or laptop CPUs (**estimate**) | **untested** |
| [Windows on ARM](#windows-on-arm) | — | **none in Better Voice** | — | — |
| [Linux x64 with NVIDIA](#linux-x64) | yes | Whisper on the GPU (`faster-whisper`) | 0.2–0.6 s (**estimate**) | **untested** |
| [Linux x64, no NVIDIA](#linux-x64) | yes | Whisper on the CPU (`faster-whisper`) | ~4 s on a fast CPU, 5–15 s on older or laptop CPUs (**estimate**) | **untested** |
| [Linux ARM](#linux-arm) | probably (sherpa-onnx) | Whisper on the CPU (`faster-whisper`) | depends a lot on the board (**estimate**) | **untested** |

All live words are English only. In any other language you get no live words, only the accurate text when you stop
(Whisper understands ~100 languages).

Live words appear 0.3–0.4 s after you say them, using about half a CPU core (**measured** on the M6; slower CPUs
will lag more, **estimate**).

## Steps that are the same everywhere

1. Install the plugin on the Hermes computer: `hermes plugins install FamiliarCow/hermes-better-voice`.
2. See the plan first. Nothing is downloaded or changed:
   `python3 ~/.hermes/plugins/better-voice/setup_runtime.py --dry-run --language en` (use your language code).
   It prints what this computer is, what it picked and why, how much it downloads, and which Hermes settings it changes.
3. Run the same command without `--dry-run`. It downloads up to ~1.8 GB once, enables the plugin and sets
   `stt.provider better_voice`. If it changed `stt.provider`, it prints the old value so you can switch back.
4. In Hermes Desktop on the same computer: Capabilities → Plugins → **Rescan**, turn on **Better Voice**, then
   ⌘K / Ctrl+K → **Reload desktop plugins**.
5. Check it: `python3 ~/.hermes/plugins/better-voice/setup_runtime.py --check` should end with `all checks passed`.
   Then hold **Space** in the chat box and talk. **Settings → Plugins → Better Voice → Engines → Last take** shows
   which engines your last dictation really used.

Or tell Hermes **"set up Better Voice"** (after `hermes plugins enable better-voice`) and it walks you through the
same steps, asking before it downloads anything.

---

## Apple Silicon Mac

**What works:** everything. This is the only kind of computer Better Voice has been tested on.

- **macOS 14 or newer, more than 8 GB of memory:** live words (sherpa-onnx) and Whisper large-v3-turbo on the GPU.
  Text lands 0.26–0.39 s after you stop for takes up to 12 s, about 1 s at 35 s (**measured** on the M6). Older
  M1/M2 chips will be slower (**estimate**).
- **8 GB or less:** the same, with the 4-bit Whisper model (0.46 GB instead of 1.6 GB): 0.24–0.31 s, 0.72 s at 35 s
  (**measured** on the M6). A base M1/M2 is probably 0.5–1.5 s (**estimate**). Its accuracy was only checked on a few
  clips; for the full model add `--final mlx-whisper:large-v3-turbo`.
- **macOS 13 or older:** the GPU engine needs macOS 14, so setup uses Whisper on the CPU (`faster-whisper`), about
  4 s per take (**measured** on the M6's CPU). Update macOS and run setup again to get the GPU engine.

**Steps:** the [steps above](#steps-that-are-the-same-everywhere), as written. If setup says it can't find Python
3.10 or newer (macOS ships 3.9), install one with `brew install python@3.12` or `uv python install 3.12` and run it
again.

**Check:** `--check` ends with `all checks passed`; **Last take** shows `mlx-whisper` (or `faster-whisper` on
macOS 13).

## Intel Mac

**What works today: nothing in Better Voice.** The GPU engine needs Apple Silicon, and Hermes can't install
`faster-whisper` on Intel Macs (one of the libraries it needs, `onnxruntime`, has no Intel Mac build). Setup says so
and stops before downloading or changing anything.

**Your options:**
1. **Run Hermes on another computer** (an Apple Silicon Mac, or a Linux/Windows PC) and use Hermes Desktop on the
   Intel Mac. The Intel Mac then only records the mic, which works. See
   [Hermes on another computer](#hermes-on-another-computer).
2. **Hermes's own speech-to-text, with a Whisper program you install yourself.** Hermes's "Local command" provider
   runs a `whisper` program it finds on your PATH (the command-line tool from the `openai-whisper` package), or a
   command you give it in the `HERMES_LOCAL_STT_COMMAND` environment variable. You'd install that program yourself and run `hermes config set stt.provider local_command`.
   **Untested** by us; you get Hermes's own dictation (no live words, nothing from this plugin).
3. **A cloud provider** in `hermes tools` → Speech-to-Text (Groq, OpenAI, …). Works, but your audio leaves the
   computer, which is the thing Better Voice exists to avoid.

**Check:** `--dry-run` on an Intel Mac prints "Hermes can't install faster-whisper on this machine" and changes
nothing. That is the expected, honest result today.

## Windows x64

**What works (all untested on Windows):** live words (sherpa-onnx) and Whisper large-v3-turbo with `faster-whisper`,
which runs inside Hermes.
- **With an NVIDIA card:** `faster-whisper` uses the GPU on its own when it can see it. About 0.2–0.6 s on a recent
  card (**estimate**). It needs NVIDIA's CUDA 12 libraries (cuBLAS and cuDNN 9, per CTranslate2's docs) installed; without them it runs on
  the CPU. If it does, `hermes config set stt.local.device cuda` forces the GPU.
- **Without NVIDIA:** the CPU. About 4 s per take on a fast desktop CPU, 5–15 s on older or laptop CPUs
  (**estimate**). For faster English-only text: `--final faster-whisper:small.en` (less accurate). Turn on
  **Settings → Engines → Transcribe while recording** so long takes don't wait for the whole take.

**Known problems on Windows (found by reading the code, not by running it):**
- **Setup looks in the wrong folder by default.** Hermes on Windows keeps its files in `%LOCALAPPDATA%\hermes`, but
  setup assumes `~\.hermes` unless `HERMES_HOME` is set. Always set it first (step 1 below).
- **The Whisper model download fails** with "Setup step failed … This usually means no internet". Setup's download
  helper looks for `bin\python`, which is `Scripts\python.exe` on Windows. Until that is fixed, download the model
  yourself first (step 2 below); setup then sees it and skips the download.
- **No shared engine.** Each Hermes profile with Better Voice runs its own copy of the models (see
  [Memory](#memory-the-shared-engine-and-unload-when-idle)). One profile is fine.
- **The Moonshine preview** (`--preview moonshine`, not the default) needs permission to create a symbolic link
  (Windows Developer Mode). Keep the default preview.

**Steps** (PowerShell, on the Hermes computer):
1. `$env:HERMES_HOME = Split-Path (hermes config path)` — the folder Hermes really uses.
2. Download the Whisper model into the Hugging Face cache (once, 1.6 GB):
   `py -m pip install --user "huggingface_hub>=0.24,<2"` then
   `py -c "from huggingface_hub import snapshot_download as s; s('mobiuslabsgmbh/faster-whisper-large-v3-turbo')"`
3. `py "$env:HERMES_HOME\plugins\better-voice\setup_runtime.py" --dry-run --language en`, then the same without
   `--dry-run`. (`py` is the Python launcher; use `python` if you don't have it. Python 3.10 or newer.)
4. If Hermes prints "Restart Hermes to use them" (it installs `faster-whisper` into Hermes), restart Hermes once.
5. The Desktop step from [above](#steps-that-are-the-same-everywhere), with Ctrl+K.

**Check:** `py "$env:HERMES_HOME\plugins\better-voice\setup_runtime.py" --check` (same `HERMES_HOME`) should end with
`all checks passed`; **Last take** shows `faster-whisper`. If the text takes far longer than the estimates on an
NVIDIA machine, it is probably on the CPU (see above).

**If it doesn't work:** Hermes's own "Local Whisper" (`hermes tools` → Speech-to-Text) uses the same `faster-whisper`
without Better Voice. You lose live words and the plugin's extras, but it stays on your computer.

## Windows on ARM

**What works today: nothing in Better Voice.** Hermes can't install `faster-whisper` on Windows on ARM (one of its
libraries, `ctranslate2`, has no build for it), and the GPU engine needs a Mac. Setup says so and stops before
changing anything.

**Your options:**
1. **Hermes's own "Local Whisper".** For Windows on ARM, Hermes can carry a whisper.cpp program instead of
   `faster-whisper` (Whisper "base", CPU only, on your computer). If your Hermes install has it, choose **Local
   Whisper** in `hermes tools` → Speech-to-Text. **Untested** by us, and we haven't confirmed how Hermes
   installs it; no live words, and the base model is less
   accurate than large-v3-turbo.
2. **Run Hermes on another computer** and use Hermes Desktop on this one. See
   [Hermes on another computer](#hermes-on-another-computer).
3. **A cloud provider** in `hermes tools` → Speech-to-Text. Your audio leaves the computer.

**Check:** `--dry-run` prints "Hermes can't install faster-whisper on this machine" and changes nothing.

## Linux x64

**What works (untested on Linux):** live words (sherpa-onnx) and Whisper large-v3-turbo with `faster-whisper` inside
Hermes. The shared engine works the same way as on a Mac (it uses the same Unix socket code; untested on Linux).
- **With an NVIDIA card:** GPU on its own, about 0.2–0.6 s on a recent card (**estimate**). Needs the CUDA 12
  libraries (cuBLAS, cuDNN 9) where Hermes's Python can find them; otherwise it quietly uses the CPU.
  `hermes config set stt.local.device cuda` forces the GPU.
- **Without NVIDIA:** the CPU, about 4 s on a fast CPU, 5–15 s on older or laptop CPUs (**estimate**). Same tips as
  Windows: `--final faster-whisper:small.en` for speed in English, and **Transcribe while recording** for long takes.

**Steps:** the [steps above](#steps-that-are-the-same-everywhere), as written (`python3`, `~/.hermes`). Setup also runs
`hermes tools post-setup faster_whisper` so Hermes has `faster-whisper`; restart Hermes once if it says so.

**Check:** `--check` ends with `all checks passed`; **Last take** shows `faster-whisper`. `nvidia-smi` should list
your card if you expect the GPU.

**If it doesn't work:** Hermes's own "Local Whisper" (`hermes tools` → Speech-to-Text) is the same `faster-whisper`
without Better Voice's extras.

## Linux ARM

For example a Raspberry Pi, an ARM server or an ARM laptop running Linux.

**What should work (untested):** setup picks the same pair as Linux x64: sherpa-onnx live words and `faster-whisper`
on the CPU. Hermes's install rules allow `faster-whisper` on Linux ARM (only Intel Macs and Windows on ARM are excluded).
- **Speed:** unknown. On a fast ARM server, a few seconds per take (**estimate**). On a Raspberry Pi-class board,
  large-v3-turbo will be slow (likely tens of seconds per take) and may not fit in 4 GB (**estimate**). There, use
  `--final faster-whisper:base.en` or `small.en` (English only, less accurate), and `--preview none` if live words
  lag.
- Whether the pinned sherpa-onnx version has a Linux ARM build has not been checked. If setup fails while installing
  it, use `--preview none`.

**Steps / check / fallback:** as [Linux x64](#linux-x64).

## Hermes on another computer

For example Hermes on a Mac mini or a Linux box, and Hermes Desktop on your laptop.

- **Speech recognition runs on the Hermes computer.** Follow that computer's section above; its speed is what you
  get. The laptop only records the mic and sends the audio to your own Hermes, over the same connection Hermes
  Desktop already uses.
- **On the laptop (any OS):** Hermes Desktop → Capabilities → Plugins → **Install from Git** →
  `FamiliarCow/hermes-better-voice` with **Desktop** checked. Nothing to install in a terminal.
- **This is the way to use Better Voice from an Intel Mac or a Windows on ARM laptop**: run Hermes on a computer that
  has an engine.
- **Lower other audio while dictating** needs a small helper on the laptop, and only works when the laptop is a Mac.
  On Windows and Linux laptops the setting is hidden. See the README section on it.
- **Check:** dictate on the laptop; **Last take** in Settings shows the engines on the Hermes computer.

## Memory: the shared engine and Unload when idle

- **One copy of the models per computer.** On a Mac (and, untested, Linux) the models run in one small background
  engine that every Hermes profile shares. Turning Better Voice on in a second profile costs almost no extra memory,
  and needs no second setup: it uses the engines installed on this computer. **On Windows** there is no shared
  engine; each profile loads its own copy. To turn sharing off for a profile: `stt.better_voice.shared_engine: false`.
- **Loaded when you need them.** The models start loading when you press to dictate: live words first, then the
  accurate engine while you talk. With the files in memory's cache that takes about a second (**measured**). The
  first dictation after a reboot can take several seconds longer before the text lands (about 9 s to load on the
  M6, **measured**), because the model is read from disk. **Keep loaded** avoids reloads.
- **Unload when idle** (Settings → Engines): 5 min, 10 min (default), 30 min or Keep loaded. After that long without a
  dictation, the models are let go and about 2.5 GB is freed. With several profiles, a model stays as long as the
  profile that wants it longest.

## Switching chats while dictating

- **Still recording** when you switch: that take is thrown away. Nothing is inserted or sent anywhere.
- **Already transcribing:** it finishes and lands in the draft of the chat you dictated it in, never the chat on
  screen. If that chat isn't open, it waits there until you open it.
- **Auto-send on:** a send that was already scheduled still happens, on time, to the chat you dictated in. If that
  agent is still replying, the message waits for the reply and doesn't interrupt it. The chat you're in shows a small
  "Sending to …" row with a ✕ to cancel (the text then stays in that chat's draft). If it can't be sent, a row says
  so, the text stays in that chat's draft, and **Open chat** takes you there. It is never sent twice.
- **Enter pressed during a take**, then you switch: that queued send is cancelled. The text still lands in its chat.
- **A chat whose agent doesn't have Better Voice** (another Hermes profile): one row says dictation is off there,
  and Space types a space as usual.

## Still stuck?

- `setup_runtime.py --list` shows every engine and whether it is supported and installed on this computer.
- `setup_runtime.py --check` tests each installed engine on one second of silence.
- The dictation row tells you when the Hermes half is off and the command to turn it back on.
- Hermes's log (`~/.hermes/logs/`) has a warning when a chosen engine isn't installed and Better Voice skips it.
