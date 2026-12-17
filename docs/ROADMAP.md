# Better Voice roadmap

Plain plan, newest decisions first. "Built" means merged and tested on an Apple Silicon Mac; hand-testing is separate.

## Now (next release, 1.1)
Built, deployed for testing, not yet released:
- Shared speech engine (one copy of the models per computer, all profiles), **Unload when idle** (default 10 min).
- Hands-free mode: start/stop key, mic tap, ⌘K; optional **Send after a pause** (off by default, 0.5–30 s);
  otherwise stopping hands-free sends; "send it" / "scratch that" / "stop listening"; optional spoken replies (macOS
  voice, off by default). Hermes's own voice button hidden by default.
- Chat-switch fixes and scheduled sends that still go to their own chat after you switch.
- Setup guide for every kind of computer (docs/SETUP.md), Windows setup fixes.

Before 1.1 ships: hand-test on the M5 (hands-free timings with a real mic and room, spoken-reply echo on speakers,
near-bot sharing the engine), then release, then the Hermes plugin catalog listing.

## Next (1.2): your own voice commands
- Several phrases per action, all editable; new actions **new line**, **new paragraph**, **start over** (with Undo).
- A **Test** button that shows what the engine heard, to add it as a phrase.
- Warning for one-word commands ("done", "send" end real sentences).
- Decision open: commands at the end of hold-Space dictation too, or hands-free only.

## Experiment (1.2 or later, off by default): sound triggers
- Double snap / double clap / whistle in hands-free only, with a cancel bar instead of an instant action, ignored right
  after typing or clicking. Ships only after a day of real snapping at a real mic shows few false triggers.
- Skipped: single snap, tongue click, desk tap, "record your own sound" (too close to keyboard and mouse clicks).
- Possible later: a 28.5 MB sound-recognition model if the simple detector isn't good enough (needs a download).

## Later
- Other computers: no new engine for Intel Macs or Windows on ARM; the setup guide points them to Hermes on another
  computer or Hermes's own speech-to-text. Revisit only if someone asks.
- Hold-to-talk in the Hermes CLI (needs Hermes changes; not pursuing).

## Dropped
- Parakeet engine, Pause media (lowering other audio covers it), changing Hermes's own 6 s voice pause (hands-free
  replaces Hermes's voice mode).
