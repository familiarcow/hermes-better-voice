"""better_voice provider: thin wrapper over the shared engine (engine.py).

Live preview comes from the engine's preview worker (sherpa-onnx FastConformer or Moonshine); the final text comes
from its final backend (mlx-whisper or faster-whisper, Whisper large-v3-turbo) through the engine's FIFO queue.
The preview worker is freed at end-of-audio, so back-to-back takes keep their live text. Any failure returns an
error envelope (or the preview text) so Hermes can fall back. No network.
"""
import importlib.util
import sys
from pathlib import Path

from agent.transcription_provider import TranscriptionProvider, TranscriptionStreamSession

FINALIZE_TIMEOUT_S = 180


def _engine():
    m = sys.modules.get('_better_voice_engine')
    if m is None:
        path = Path(__file__).resolve().with_name('engine.py')
        spec = importlib.util.spec_from_file_location('_better_voice_engine', path)
        m = importlib.util.module_from_spec(spec)
        sys.modules['_better_voice_engine'] = m
        spec.loader.exec_module(m)
    return m.get()


class _Session(TranscriptionStreamSession):
    def __init__(self, provider, take):
        self.p, self.take = provider, take

    def push_audio(self, chunk):
        self.take.add_audio(bytes(chunk))

    def partial_transcript(self):
        return self.take.partial

    def finalize(self):
        eng, t = _engine(), self.take
        try:
            t.end()
            t.done.wait(FINALIZE_TIMEOUT_S)
            if t.state == 'done':
                return {'success': True, 'transcript': t.text, 'provider': self.p.name}
            return {'success': False, 'transcript': '', 'provider': self.p.name, 'error': t.error or 'transcription_failed'}
        except Exception:
            return {'success': False, 'transcript': '', 'provider': self.p.name, 'error': 'transcription_failed'}
        finally:
            eng.forget(t.id)


class LiveWhisperProvider(TranscriptionProvider):
    def __init__(self, ctx):
        self.ctx = ctx
        self.closed = False

    @property
    def name(self):
        return 'better_voice'

    @property
    def display_name(self):
        return 'Better Voice (local streaming preview + turbo)'

    def _runtime(self):
        """Where the engines are installed: the same rule the engine uses (this profile's own, else the Hermes root's)."""
        from hermes_constants import get_default_hermes_root, get_hermes_home
        return self._backends().engines_dir(Path(get_hermes_home()).resolve(), Path(get_default_hermes_root()).resolve())

    def _backends(self):
        m = sys.modules.get('_better_voice_backends')
        if m is None:
            path = Path(__file__).resolve().with_name('backends.py')
            spec = importlib.util.spec_from_file_location('_better_voice_backends', path)
            m = importlib.util.module_from_spec(spec)
            sys.modules['_better_voice_backends'] = m
            spec.loader.exec_module(m)
        return m

    def _any_installed(self, kind):
        bk, rt = self._backends(), self._runtime()
        reg = bk.PREVIEW if kind == 'preview' else bk.FINAL
        return any(bk.installed(rt, kind, n, mo) for n, e in reg.items() if not e.get('in_process') for mo in e['models'])

    def is_available(self):
        """A final engine exists: faster-whisper in this Python, or a subprocess engine setup installed (mlx-whisper).
        The live preview is optional."""
        if self.closed:
            return False
        try:
            if importlib.util.find_spec('faster_whisper') is not None:
                return True
        except Exception:
            pass
        try:
            return self._any_installed('final')
        except Exception:
            return False

    @property
    def streaming_capable(self):
        """Live word-by-word text needs a preview engine from setup_runtime.py (sherpa-onnx or Moonshine)."""
        try:
            return self.is_available() and self._any_installed('preview')
        except Exception:
            return False

    def transcribe(self, file_path, *, model=None, language=None, **extra):
        prompt = extra.get('prompt') if isinstance(extra.get('prompt'), str) else None
        try:
            t = _engine().transcribe_file(file_path, language=language, model=model, prompt=prompt)
            if t.state == 'done':
                return {'success': True, 'transcript': t.text, 'provider': self.name}
            return {'success': False, 'transcript': '', 'provider': self.name, 'error': t.error or 'transcription_failed'}
        except Exception:
            return {'success': False, 'transcript': '', 'provider': self.name, 'error': 'transcription_failed'}

    def open_stream_session(self, *, language=None, prompt=None):
        if self.closed:
            raise RuntimeError('closed')
        t = _engine().create(None, client_id='stock', language=language,
                             prompt=prompt if isinstance(prompt, str) else None)
        return _Session(self, t)

    def close(self):
        self.closed = True
        m = sys.modules.get('_better_voice_engine')
        if m is not None and getattr(m, 'ENGINE', None) is not None:
            m.ENGINE.shutdown()
