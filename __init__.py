"""better-voice: streaming-capable local STT provider. Importing performs no I/O."""


def register(ctx):
    import importlib.util
    from pathlib import Path

    path = Path(__file__).resolve().with_name('provider.py')
    spec = importlib.util.spec_from_file_location('_better_voice_provider', path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    provider = mod.LiveWhisperProvider(ctx)
    ctx.register_transcription_provider(provider)
    ctx.on_unload(provider.close)

    # Agent skills (resolvable as better-voice:<name>):
    #  - better-voice-setup: "set up Better Voice" -> runs setup_runtime.py on this machine, explains the engine choice,
    #    then walks the user through the Desktop half;
    #  - better-voice-helper: installing the laptop audio helper (Settings -> Set up opens a chat that names it).
    skills = Path(__file__).resolve().parent / 'skills'
    for name, desc in (
            ('better-voice-setup', 'Set up Better Voice (local dictation) end to end: pick and install the speech '
                                   'engines for this machine, enable the plugin, and get the Desktop half running.'),
            ('better-voice-helper', 'Set up, update, repair or remove the Better Voice audio helper on the user\'s computer.')):
        skill = skills / name / 'SKILL.md'
        if hasattr(ctx, 'register_skill') and skill.exists():
            try:
                ctx.register_skill(name, skill, desc)
            except Exception:
                pass  # older Hermes or a name clash: dictation works regardless (setup_runtime.py / Copy command)
