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

    # The agent's steps for installing the laptop audio helper (Settings -> Set up opens a chat that names this skill).
    skill = Path(__file__).resolve().parent / 'skills' / 'better-voice-helper' / 'SKILL.md'
    if hasattr(ctx, 'register_skill') and skill.exists():
        try:
            ctx.register_skill('better-voice-helper', skill,
                               'Set up, update, repair or remove the Better Voice audio helper on the user\'s computer.')
        except Exception:
            pass  # older Hermes or a name clash: dictation works regardless; Copy command still installs it
