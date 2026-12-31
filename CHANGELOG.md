# Changelog

## 1.1.2 (2026-12-30)
Mic, sending and text-placement fixes, update notices in Settings, and no banner on profiles without Better Voice.

### Microphone and holds
- **Fix: the microphone came on for a moment while typing.** Space no longer opens the mic until the press becomes a hold. Other keys and mouse buttons open it after 120 ms.
- Fix: the mic could stay open if a key was down when it was due to close, or if it opened late.
- A second hold that starts while the mic is still opening is recorded.
- Holding Space outside a text field uses the focused chat's composer. Holding it in the middle of text no longer leaves an extra space.
- A press that is taken away (for example by a chat switch) no longer starts hands-free or types a run of spaces.
- Escape discards only takes of the chat on screen.

### Hands-free and sending
- "Send it" is no longer lost when another take starts. Turning off send-after-pause stops its countdown.
- Push-to-talk inside hands-free gives one take, and Escape cancels that take first.
- A modifier used as the hands-free key acts only when pressed on its own, never as part of a shortcut or click.
- The first message of a new chat no longer stops hands-free or drops a dictation.
- A scheduled send still goes after a chat switch. A message waiting for Hermes to finish is not sent while you are typing in it, and clicking Send or emptying the message ends its auto-send.

### Text
- Dictated text lands on the caret's own line, in the order it was said.
- "Scratch that" also removes a sentence that landed in the middle of the text.
- Remove fillers removes only um, uh, uhm, erm and hmm. It keeps "mm", "err", "ah" and anything in capitals.

### Long takes and recovery
- A take stops at the 10-minute limit and says so, instead of silently losing the rest.
- After an upload gap or a gateway restart the take is sent again, and half a take is never passed off as finished.
- Failed takes can be retried, and deleting a take's audio also deletes its details.
- Voice messages are read with ffmpeg when `av` is not installed, and a file transcription that times out is cancelled.

### Updates and profiles
- **Settings → Version** says when an update is available, when Hermes needs a restart to finish one, and when the app half and the Hermes half are on different versions (they update separately when Hermes runs on another computer). The voice menu's settings row says "update" too. It reads the result of Hermes's own daily plugin check; Better Voice makes no network request for it.
- **Fix: Hermes held automatic updates of Better Voice for review.** Its security scan misread a code comment in `setup_runtime.py`.
- **No more banner in chats whose profile doesn't have Better Voice.** The row used to show as soon as such a chat was opened. Now nothing shows until you try to dictate there (a completed hold, the Dictate button, hands-free, or Hermes's dictation shortcut). Then the row names the profile and gives the fix, and the mic stays closed. It goes on ✕, on a chat switch, or once Better Voice is on there; trying again shows it again.
- Tests: `tests/updates.py`, `tests/updates.mjs`, `tests/quietbanner.mjs`.

## 1.1.1 (2026-12-22)
- **Fix: the microphone stayed open (macOS orange dot) after typing a space.** Pressing Space in a composer warms the mic so a hold never clips the first word; a plain tap that never became a take didn't close it. It now closes 2 s after such a tap, and when a take is abandoned while the mic was still opening (chat switched, cancelled, hands-free stopped).

## 1.1.0 (2026-12-20)
Hands-free mode, one voice button, ⌘Z undo of a whole take, a pluggable engine (FastConformer live preview + mlx-whisper final on Apple Silicon), one shared engine across profiles, Settings as the single source of truth, and lower-other-audio while dictating.

### Undo a whole take
- **⌘Z removes the last dictated take in one step** (with its leading space) and puts the caret back; up to 5 takes per composer, ⇧⌘Z redoes. Hermes's own insert records no undo point, so native ⌘Z used to remove the take plus earlier typing, or nothing. Typing, editing, switching chat or sending hands ⌘Z back to normal undo. ⌘Z during an auto-send countdown removes the take and cancels the send.
- Tests: `tests/undotake.mjs`.

### One voice button
- **Better Voice replaces Hermes's voice controls** (Settings → Hermes interface, on by default; replaces "Hide voice-conversation button" and inherits its saved value). Off gives every one of the items below back to Hermes.
- **Hermes's Dictate button** (the redesigned composer) is Better Voice's toggle: tap starts, tap again stops (hands-free instead when that is on and Mic tap starts hands-free), hold is push-to-talk, Enter/Space toggles. Matched by its class / `data-dictation`, so every UI language works. Hermes's own dictation never starts from it, not even while the backend is unreachable. It shows Better Voice's state per composer (red recording, accent hands-free / transcribing, pressed) and its accessible name says what a tap does.
- **Hermes's dictation shortcut** (`composer.dictate`, ⌃⇧D or the user's own binding) toggles Better Voice in the composer Hermes addresses: the plugin catches Hermes's `hermes:composer-dictation` window event first, so the user's binding is honoured and no key handling is duplicated.
- **One menu:** the Portal ▾ / "…" and the folded Voice menu (HUD) get Hands-free, Spoken replies (Hermes's "Read replies aloud" row rerouted), the engine status (warm / loading / unloaded, fetched when the menu opens) and Better Voice settings; the voice-conversation start, its engine rows and the call-kind note are hidden. The classic fan's speaker disc is Spoken replies. The Portal **Talk to Hermes** button is now also hidden by class (all languages).
- Not done (no plugin seam without rule-8 DOM reach): Hermes's tooltip on the Dictate button still reads "Dictate ⌃⇧D"; the classic fan gets no Hands-free / settings discs; rows Better Voice adds to a menu are mouse-only (the rerouted Spoken replies row is keyboard-reachable).
- Tests: `tests/dictatebtn.mjs` (new; the real plugin.js under jsdom: matching across languages, tap / hold / keyboard / shortcut, hands-free, per-composer state, each menu, setting off = stock, unreachable backend, and the pre-change plugin as a control). `handsfree.mjs` / `hfsend.mjs` follow the renamed setting and the shared `micToggle`.

### Hands-free: one bar
- **Hands-free uses one bar.** The separate "Hands-free · Listening" row above the dictation bar is gone, so you no longer see two mics. While hands-free is on, the normal dictation bar is the bar in every state (hearing you, listening between takes, transcribing, sending, waiting for Hermes, speaking a reply). It has a **Hands-free** pill and an accent edge that turns recording red while it hears you. It shows your live words on one line (newest in view), or the state text when there are none, plus the timer while you talk, a compact stop / Escape hint, and one ✕ that stops without sending. It stays mounted between takes and only changes state: no vanish-and-reappear, and no height jump. Hold-to-talk without hands-free looks exactly as before.
- **Escape stops hands-free, in two steps.** Before, Escape only discarded a take, so with nothing recording it did nothing and hands-free never stopped. Now the first Escape cancels the current take (recording, transcribing, or its waiting send) and keeps listening. The rest of the sentence you were saying doesn't start a new take until you pause. The next Escape, or the first one when there is nothing to cancel, turns hands-free off without sending, and text already in the composer stays. While a reply is being read out, Escape only stops it. It works in the hands-free composer or with nothing focused. Hermes's own Escape is untouched anywhere else, and whenever no Better Voice session is running.
- **Concurrent sessions:** each composer's bar shows only its own takes, keyed by composer and chat. A take of another chat never shows in the hands-free bar. A take still landing from an earlier hands-free session and the live take share the one bar: the live words on top, the progress line for the one finishing. The composer mic's recording / transcribing / hands-free look is now per composer (`data-lw-st` on the composer), not window-wide, so a tile and the main composer no longer both show a red mic.
- Tests: `tests/onebar.mjs` (new). It renders the real `VoiceBar` against a fake React and checks one bar, one mic and one ✕ in each hands-free state, the same slot and key across takes, and that the push-to-talk render is identical to the previous version. It also covers two concurrent sessions and runs the real `hfEsc` / `onSendKeys` for each Escape step. `tests/handsfree.mjs`'s wiring check now follows `barModel`.

### Settings come first
- **Settings is canonical.** A choice saved in Settings → Engines (live preview engine, final engine, Transcribe while recording, Unload when idle) always wins over the `stt.better_voice.*` config keys. A config key is now only a default: it applies while Settings has nothing saved for that item (so headless/CLI-only setups still have a way), and picking in Settings takes over from the next take, no restart. `shared_engine` has no Settings row and stays config-only. Hermes's own `stt.language` / `stt.prompt` / `stt.streaming` are unchanged.
- Settings no longer says a config key "wins over this choice"; while one is in use it says "Using stt.better_voice.X from your Hermes config until you pick here.", and nothing is selected so any pick (even the one in use) saves.
- `GET /engines`: `overridden_by` is replaced by `from_config` (config keys in effect because nothing is saved) and `config_ignored` (config keys set but not used because Settings has a choice), on `kinds.preview`, `kinds.final`, `stream` and `idle`.
- The first engine pick saved in Settings no longer freezes a config default for the other engine into the profile; that side keeps following config until it is picked.
- `setup_runtime.py` keeps the other Settings choices (Transcribe while recording, Unload when idle) when it records its engine pick, instead of replacing the whole profile; `--add` now points to Settings, not config.
- Tests: `tests/picker.py`, `stream_setting.py`, `idle.py`, `shared_engine.py`, `engines.py` check saved beats config, unsaved uses config, neither = auto for each item; `tests/engines_view.mjs`, `settings2.mjs`, `idle_view.mjs` check the new notes.

### Hands-free
- **Hands-free mode** (Settings → Hands-free, off by default): start it once and talk. The mic stays open; each thing you say becomes a normal take (live words, accurate text in the composer); the message sends when you stop hands-free (or say "send it"); talking again adds to the same message; it keeps listening across turns (**Keep listening after Hermes replies**) and turns itself off after **5 min** without speech (2 / 5 / 15 / 30). Hold-to-talk is unchanged.
- **Start/stop:** its own key or mouse button (never Space or a hold trigger; works anywhere in the window), a tap on the mic (holding it is still push-to-talk), the Voice dictation menu row (HUD, Portal), ⌘K → **Better Voice: start/stop hands-free**, a Hermes keybinding with the same name (unbound by default; Settings → Keybindings), and optional **double-tap Space** in an empty composer (off by default).
- **While Hermes is replying** it keeps listening; a due message waits ("Waiting for Hermes to finish, then sending") and goes when the reply ends, never interrupting it.
- **Voice commands**, editable, each can be cleared to turn it off: "send it", "scratch that" (alone: removes the previous thing you said, only if the draft still ends with it), "stop listening". They only count as the last words of a take and right after a pause; one-letter slips in long words are accepted; they are removed from the text.
- **Send after a pause** is optional and **off by default**. On: the message sends after you stay quiet for the **Pause length** you set (0.5–30 s in half seconds, 2 s to start; a bar fills first, talking again adds to it). Settings from the first hands-free build: the old default (2 s) and Never become off; a pause picked on purpose (1/3/5/8 s) stays on with that value (`hfSendAfterSec` → `hfPauseSend` + `hfPauseSec`).
- **Stopping sends** when Send after a pause is off: the start/stop key or button, a mic tap, double-tap Space, ⌘K / the keybinding, the HUD/Portal menu row and "stop listening" send what hands-free put in the composer: after takes still transcribing land (in order), to their own chat, waiting while Hermes replies. **Never sends:** the ✕ on the hands-free row, Escape, a chat switch, a mic error, turning the feature off in Settings, and the idle auto-off (it leaves a row saying the message is still in the composer). With Send after a pause on, stopping leaves unsent text in the composer. **Switching chats** stops hands-free; sends already scheduled still go to their own chat (as with auto-send).
- **Status row** in the composer says what will send: Listening · sends when you stop (or · sends after a 2 s pause) / Sending / Waiting for Hermes / Speaking the reply, with ✕. The mic shows accent bars at the room level between takes and red while you talk (still under Reduce motion). No per-take beeps: the start/stop sound plays only when the mode turns on and off.
- **Spoken replies** (Settings → Sound, off by default): Hermes's answer in the hands-free chat is read aloud with macOS `say` (no download), up to **2 sentences** (or 1 paragraph / everything; code, links and markdown are skipped). New gateway route `POST /speak` returns the WAV; the desktop plays it, so it stops the moment you talk or press a key. A take that only repeats the spoken reply is dropped (echo guard).
- **Engines stay loaded while hands-free is on:** new `POST /keepwarm` (`Engine.keep_warm`) restarts the Unload-when-idle clock every minute and loads the final engine when hands-free starts.
- **Hide voice-conversation button** now also hides the Portal composer's **Talk to Hermes** button (it didn't before), and is **on by default**: new installs, and settings saved before this version, get it on once. Turning it off shows the button again.
- Small throwaway takes are ignored in hands-free (under 0.5 s of voice with no words heard; Whisper's "Thank you." / "you" on near-silence).
- Tests: `tests/handsfree.mjs` (new: the VAD checked frame by frame against engine.py's Segmenter, commands, stripping, timing, double-tap, spoken text, prefs, wiring for each decision); `tests/handsfree.py` (new: `/speak` with a real `say`, argument safety, `/keepwarm`, `keep_warm`); `tests/hfsend.mjs` (new: the pause prefs and migration, which stop methods send, the status wording, and the real `hfStop` / `afterInserts` / `startCountdown` run against fakes: each stop method, takes still transcribing, Hermes busy, ✕, switch, send-away, half-second pauses); `tests/sendaway.mjs` and `tests/anim.mjs` wiring checks follow the renamed guards.

### Shared engine
- **One shared speech engine for every Hermes profile.** The models load once per computer, not once per profile, so turning Better Voice on in another profile costs almost no extra memory. Each profile's own settings travel with every request, and its recordings and history stay in its own folder.
- **Loads on demand, unloads when idle.** Models start loading when you press to dictate. A new Settings → Engines → **Unload when idle** setting offers 5 min, 10 min (default), 30 min or Keep loaded. It replaces the old rule that only unloaded on Macs with 16 GB or less.

### Send after switching
- **An auto-send you already scheduled still goes out after you switch chats.** If a dictation's auto-send countdown is running when you switch chats, or the dictation is still transcribing with auto-send on, the countdown keeps going. When it ends, the message is sent to the chat you dictated it in. It is never sent to the chat you switched to. A dictation you are still *recording* is discarded on a switch, as before.
- **How it is sent:** if that chat is still on screen (for example a tile beside the one you are in), it goes through that chat's composer (`host.composer.submit`), just like pressing Enter there. Otherwise it goes straight to that chat's own agent through Hermes's `prompt.submit`, with `queued: true`, the same flag Desktop uses when it sends a queued message. If the agent is still replying, the message waits for the reply to finish and never interrupts it. Better Voice keeps that agent's connection open until the send is done (`host.retainProfile`). It also checks that the dictated text is really in the chat's saved draft before sending, and never sends anything other than what you dictated.
- **While you're away:** the composer you are in shows one compact row for each pending send: "Sending to *chat title*", the seconds left (or "after transcribing"), and a ✕. The ✕ cancels the send and leaves the text in that chat's draft. Dictation that finishes while its chat is closed goes out with the draft. When you go back to the chat, the text that was sent is cleared from its draft, but only if the draft still holds exactly that text.
- **If it can't be sent** (the chat's session has ended, the agent can't be reached, or the chat was a new draft), the text stays in that chat's draft. One row says "Your message to *chat title* wasn't sent — it's in that chat's draft", with **Open chat**. If Hermes doesn't answer in time, the row says the message *may* not have been sent; Better Voice does not send it again, so you never get a duplicate turn. None of this uses toasts.
- Tests: `tests/sendaway.mjs` (new): the countdown keeps its schedule, the right send path is used, the newly focused chat is never addressed, a busy agent, each fallback, and cancelling while away. `tests/chatswitch.mjs`: its wiring check now allows a detached take that was armed for auto-send.

### Onboarding
- **One-step setup:** `setup_runtime.py` with no flags now does the whole Hermes half: it installs this machine's engines, then enables the plugin and sets `stt.provider better_voice` and `stt.streaming` through the `hermes` CLI, each only if it isn't already so (it prints the old `stt.provider` so you can undo it). Without `hermes` on PATH it prints those commands instead. It explains its pick in plain words (with which speeds are measured and which are estimates), lists what it will download, and ends with the Desktop next step for the same computer and for a separate one.
- New flags: `--dry-run` (the full plan; downloads and changes nothing), `--language CODE` (sets `stt.language` and picks engines for it), `--engines-only` (the old behaviour: engines only), `--all` (the default, spelled out).
- When the final engine is `faster-whisper`, setup runs `hermes tools post-setup faster_whisper` so Hermes actually has it. On Intel Macs and Windows on ARM, where Hermes can't install it and there is no other final engine, setup now says so and stops before downloading or changing anything (it used to install a preview and point Hermes at an engine that couldn't run).
- NVIDIA GPUs are detected (`nvidia-smi -L`) to explain the expected speed; `faster-whisper` already uses CUDA automatically.
- **Guided setup skill:** `better-voice-setup` (registered like `better-voice-helper`). Tell Hermes "set up Better Voice": the agent runs the dry run, explains the engine choice, asks before downloading, runs setup, and walks through the Desktop half for the same or another computer.
- **README rewritten for new users:** a quick start at the top; an accurate "What setup picks" table per machine (Apple Silicon by RAM and macOS version, Intel Mac, Linux/Windows with and without NVIDIA, Windows on ARM) marking measured vs. estimated speeds; a "Which engine should I pick?" guide; the Settings page as it is now (Text: live preview, animations, filler words, Inline/Block; Engines: transcribe while recording as Automatic/On/Off); uninstall that also removes the ~2 GB runtime folder.
- Tests: `tests/setup_onboard.py` (dry-run plans for 8 machine types, idempotency, `--language`, no-`hermes` fallback; a stub `hermes` records every call, nothing is downloaded); `tests/skill.py` checks both skills.

### Settings
- **Transcribe while recording is a setting now** (Settings → Engines): **Automatic** (default) / **On** / **Off**. Automatic turns it on when the final engine is Whisper on the Apple GPU (mlx-whisper) and off with faster-whisper, where it cost some accuracy. Live corrections only happen with it on; the row says so. The choice is saved in the `backends.json` profile through `POST /engines` (`{"transcribe_while_recording": "auto"|"on"|"off"}`), never in `config.yaml`, and the gateway reads it for every new take (no restart). `stt.better_voice.transcribe_while_recording` in config still wins and Settings names it, like the engine picker does. `GET /engines` has a new `stream` block. Saving only this setting doesn't pin the engines.
- **The audio helper is only shown when Hermes runs on another computer.** On the same computer, Settings → Sound → Lower other audio shows only Level; no helper row or wording. If Better Voice can't tell where Hermes runs, the helper row stays hidden too, and turning the setting on never opens the setup chat. Same-computer wording elsewhere: "Add it by running this in Terminal", "That final engine is not installed", "Couldn't reach Better Voice in Hermes", "No dictation since Hermes started".
- **HUD mode:** the HUD (and the Portal composer) folds the mic into a Voice controls menu. Its **Voice dictation** row now starts and stops Better Voice instead of Hermes's built-in dictation, and turns red while recording. Settings changed in the main window now apply to an open HUD straight away, with no reload. Space while a menu has keyboard focus no longer starts a hold in the composer. The HUD no longer repeats the "finished dictations from your last session" notice, because the main window shows it.
- Tests: `tests/stream_setting.py` (new), `tests/settings2.mjs` (new), `tests/autosetup.mjs` (location-aware).

### Chat switching
- **Dictation in another agent's chat:** Hermes Desktop sends a plugin's calls to the agent that owns the focused chat. A chat owned by a profile without Better Voice (e.g. `near-bot`) answered 404, but the plugin still showed "Dictating" with no audio reaching a backend, then tried to auto-send. Readiness is now cached per agent (connection + profile) and checked the moment you switch to an agent not checked yet. Until it answers, Better Voice stands down there and the stock mic works. If the agent has no Better Voice, one inline row says so ("Better Voice isn't set up for the near-bot agent…") with a ✕ to dismiss it. There is no toast.
- **A failed start ends the take cleanly:** if the first backend call of a take fails with 404, the take ends at once: nothing is inserted and nothing is sent. On any other error the plugin re-checks the backend; if that check also fails, recording stops, the audio is kept for ⌘K → "Better Voice: retry failed dictations", and an inline row says what happened.
- **Switching chats mid-take:** a take belongs to the chat it started in. Still recording → discarded (no insert, no send). Transcribing or about to land → it finishes and lands only in its own chat's draft (by address, never "the active composer"), and is never auto-sent. If that chat isn't open, the text waits and lands when you open the chat again; after ~10 minutes it goes to the clipboard. Auto-send countdowns and queued Enter-sends for the old chat are cancelled, and a send never goes into the newly focused chat. The take's network calls pause while another agent's chat is focused, because they would reach the wrong backend. Server-side deletes and acks for that take are held until its agent is focused again.
- Tests: `tests/chatswitch.mjs` (per-scope readiness cache, what a switch does to each take state, send gating, the inline row text, plus a lint for the guards).

### Motion polish
- **One set of motion tokens, matched to Hermes Desktop:** every animation in the plugin now runs on `--lw-fast/base/slow` (120/180/240 ms), Hermes's type-in timing for live words (260 ms, 32 ms ripple step), its "quick settle" easing `cubic-bezier(.2,.8,.2,1)` and its drawer curves. Each maps to Hermes's own CSS variable (`--portal-motion-*`, `--portal-ease*`), with Hermes's value as the fallback when that variable isn't set (the Classic shell). The landed-text glow now lasts 650 ms (Hermes's title reveal) instead of 800 ms.
- **Corrections cross-fade:** when the live preview revises a word (not appends one), only that word animates. The old word fades out underneath while the new one fades in with a faint accent flash. Words after it that didn't change no longer replay their fade-in.
- **Unconfirmed-word shimmer:** while recording, the newest three preview words carry a soft light sweep like Hermes's "Thinking" text (class `lw-unconfirmed`).
- **Transcribing state:** the composer mic and the row icon ease from recording red to the accent, and the waveform folds back into the mic glyph. Waveform bars glide between levels. The progress bar has a gentle sheen and eases to full without snapping back while the row fades out. The auto-send bar slows into the send.
- **Settings:** nested rows (Level / Audio control, auto-send Delay) reveal and collapse smoothly when their parent toggle flips.
- With Animations off, the row icon's mic→waveform morph and the mic colour ease are now also off.
- Tests: `tests/anim.mjs` covers `wordKinds`, `unconfirmedFrom`, the tokens, `sendFill`, and a lint that no CSS animation uses a hard-coded duration or easing.

### Filler words
- **Remove filler words** (Settings → Text, on by default): drops "um", "uh", "erm", "hmm" from the inserted text and the live preview, fixing punctuation and capitals around them. "Like" and "you know" are kept.
- Live preview capitalises the first word and "I"; the landed-text glow only shows when the text joins existing text.

### Live corrections
- **The accurate engine corrects the live text while you speak** (with `transcribe_while_recording` on): each stretch the final engine finishes is sent to Desktop as `confirmed` text (on the audio reply and the status poll). The dictation row shows it in the normal colour in place of the preview's words, followed by the fast preview's unconfirmed tail (dimmer). The split is an edit-distance alignment of the two transcripts anchored at the start of the take. Only corrected and new words fade in; words both engines agree on keep their element and just brighten. If the final pass never comes (gateway unreachable, timeout), the fallback text is confirmed text + tail instead of the raw preview. Live preview off: no change.
- New test: `tests/livefix.mjs`; `tests/stream.py` checks `confirmed` while recording, its growth, its absence when off/failed/done.

### Worklet
- **Mic capture on an AudioWorklet:** replaces the deprecated `ScriptProcessorNode` (Chromium's console deprecation warning is gone). Same 16 kHz Int16 PCM in the same 2048-sample blocks, same pre-roll and waveform; the worklet loads from a Blob URL and the old ScriptProcessor stays as an automatic fallback. New test: `tests/mic_worklet.mjs`.

### Feat-anim
- **Text animations (Settings → Text → Animations, on by default):** each new live-preview word fades in from the accent colour (300 ms, slight blur, a batch ripples in left to right); words already shown never replay, only the changed tail does. Text that lands in the composer glows in the accent and fades to normal over about 800 ms. This uses the CSS Custom Highlight API, so the editor's text, caret and undo are never touched. Dictation rows slide in and fade out (150 ms), so the preview row cross-fades into the landed text. Everything is off under `prefers-reduced-motion`.
- New test: `tests/anim.mjs`.

### Engine picker
- **Choose engines in Settings:** a new **Engines** section has **Live preview engine** and **Final engine** dropdowns showing only installed engines, with **(recommended)** on this machine's pick. The choice is saved as the `backends.json` profile (never `config.yaml`) and applies from the next take without a restart. A note names a supported engine that isn't installed, with the setup command to copy (nothing is installed from Settings). Config keys that override the pick are called out, and **Last take** shows the engines the latest dictation used.
- New gateway routes `GET` / `POST /api/plugins/better-voice/engines`.
- Fix: a `faster-whisper` profile now uses its recorded model (for example `small.en`) instead of always `large-v3-turbo`.
- New tests: `tests/picker.py`, `tests/engines_view.mjs`.

### Engine follow-ups
- **Transcribe while recording (off by default):** `stt.better_voice.transcribe_while_recording true` decodes finished stretches of a take (cut at pauses of 0.6 s or more, or at a quiet point after about 24 s) with the final engine while you talk, so only the tail is left at release. Works with `mlx-whisper` and `faster-whisper`; any failure falls back to one whole pass.
- **Setup reads `stt.language`** (read-only) and records it in `backends.json`; every final engine gets that language when the config has none, so takes never fall back to per-take language detection. For a non-English language the automatic profile has no live preview (all preview engines are English-only), and `--check` smoke-decodes in that language.
- **Idle unload on low-RAM Macs:** `stt.better_voice.idle_unload_minutes` (default 10 on Macs with 16 GB or less, never on bigger machines; `0` = never) stops an idle subprocess final worker. Starting a recording reloads it while you talk; a worker is never stopped while a take is recording, queued or decoding.
- **Better progress estimate:** a take with no speech (room noise only) is predicted at about 0 s on `faster-whisper` (its VAD skips it) instead of a whole window (2.4 s take: was 3.4 s predicted for 0.02 s actual); takes with long silences are costed on their speech. Decodes that found no speech no longer pollute the timing fit (also dropped from an existing `eta.json` on load; the vendored decoder now reports 0 s of speech instead of the full length when its VAD finds none). Stretch and tail decodes of transcribe-while-recording have their own `<engine>+stream` fit, and `eta.json` rows record the mode.
- **Fix:** the `mlx-whisper` worker's per-window progress events never fired (the tqdm hook was attached to the `transcribe` function, not its module), so the progress bar fell back to the plain estimate; it now gets exact `[done, total]` windows.

### Lower-audio
- **Lower other audio while dictating (macOS, off by default):** other sound drops to a level you choose (0–50% *of the current volume*, 25% by default, never louder) just after the start beep, and comes back just before the stop beep. Esc, cancel and a lost microphone restore it too. A 3-second lease renewed every second, a crash-restore state file and "your own volume change wins" keep it from getting stuck low.
- **Same computer:** the plugin's own gateway routes (`/duck/hold`, `/duck/release`, `/duck/status`) set the volume with `osascript`; nothing to install.
- **Hermes on another computer:** a small Perl helper (`desktop/helper/`) on `127.0.0.1:47821`, run as a LaunchAgent, key-gated, refuses web pages. Settings → **Set up / Update / Repair / Remove** opens a pre-filled chat; the new `better-voice-helper` skill gives the agent the exact steps, and the command runs through the normal approval. **Copy command** is the fallback. The helper removes itself after 30 unused days.
- New tests: `tests/duck.py`, `tests/helper.py`, `tests/duck_client.mjs`, `tests/skill.py`, and `tests/no_raw_bridge.py` (fails if the plugin or the helper reference Desktop's raw renderer bridge).
- **Second hold-to-talk trigger (optional):** Settings → Recording → **Second trigger**, right under the main one. Same rules (no letters, digits, Enter, Tab, Backspace or Esc; a key or a mouse button), can't duplicate the first, **Clear** removes it. Either trigger starts a take and only its own release stops it; the other does nothing mid-take. Hold delay and the Space rules apply per trigger. New test: `tests/triggers.mjs`.

### Engine-swap
- **Pluggable engines:** a `backends.py` registry and `stt.better_voice.preview_backend` / `final_backend` (plus `*_model`; `auto` by default, older keys still honoured). `setup_runtime.py` detects the machine, installs the best pair into per-engine venvs with exact pins and sha256-verified models, records it in `backends.json`, and gains `--list`, `--add` and a smoke-decoding `--check`.
- **Final pass on the Apple GPU:** `mlx-whisper` (same Whisper large-v3-turbo) in a persistent worker subprocess: about 0.3–0.4 s instead of about 4 s per take on an M6. The worker is killed and respawned on timeout; in-process `faster-whisper` stays as an engine and as the fallback.
- **Lower-lag live preview:** sherpa-onnx NeMo FastConformer 80 ms (lowercase, about half a CPU core, every OS). Moonshine stays selectable.
- Timing history in `eta.json` is kept per engine; takes report the `engine` that produced their text.

## 1.0.3
- **Hermes 1.0 compatibility:** dropped unused `python_dependencies` pins from `plugin.yaml` so Hermes updates no longer auto-disable the plugin, and added an inline dictation-bar notice if the server half is disabled.
- **Clean Escape abort:** pressing Esc while recording or transcribing cleanly discards the dictation without transcribing, inserting, or playing a stop beep.
- **Theme & layout polish:** recording indicator stays red while other accents follow Hermes Desktop's accent color; added row padding and right/bottom clearance; removed noisy status toasts (keeping only actionable Undo, clipboard, restore, and error notices).
- **Security & reliability hardening:** bounded multipart upload reads (`limit + 1`) and validated `take_id`/`offset` on all routes; aligned 10-minute audio caps across engine, API, and `local_stt` (20 MB); capped in-memory takes at 64, freed PCM buffers after decode/cancel, and locked `spool/` permissions to `0700`; fixed cross-chat/wrong-pane caret insertion; stopped idle `requestAnimationFrame` polling and closed `AudioContext` on plugin dispose; pinned `setup_runtime.py` helper deps, cleaned up its temporary setup venv, and added a `faster-whisper` check.
- **Version parity & docs:** `engine.py` now reads `VERSION` from `plugin.yaml`, `tests/smoke.py` guards version parity and `python_dependencies`, and `README.md` was rewritten to match the current app.

## 1.0.2
- Dictation now lands where your cursor is: with text highlighted in the composer it replaces the highlight, with the cursor mid-text it inserts there. Short fixes are lowercased and lose the trailing period so they read as part of the sentence. Replacements never auto-send.
- Holding the trigger key over highlighted text dictates over it instead of typing a space over it (a quick tap still types the space).

## 1.0.1
- Auto-send now shows a countdown ring in the dictation bar (no more toasts). Record again to keep going, or click x / press Esc to cancel.
- Auto-send settings reworded: it sends after transcribing finishes, after the delay you pick.

## 1.0.0
First release.
- Hold SPACE (or any key / mouse button you choose) or hold/tap the mic to dictate; live word-by-word text while you speak (Moonshine), accurate final text when you stop (faster-whisper).
- Record the next take while earlier ones are still transcribing. One stacked row per take, inserted in order, never auto-sent unless you turn that on.
- Queued send (press Enter while transcribing), optional auto-send with a cancel countdown, attachments included.
- Cancel a transcription with x, with Undo. Timeouts and crashes keep your words: unfinished takes are recoverable with "Restore recent dictations".
- Settings page (Settings > Plugins > Better Voice) and a setup script for the local models.
- Start/stop sound: Off, Soft sub (default) or Marimba, with click-to-preview.
- Hold-to-talk also works when focus is on the chat rather than the composer (no flood of spaces).
- Fully local: no audio leaves your machine.
