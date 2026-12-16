"""better-voice final-pass worker: Whisper on Apple Silicon via mlx-whisper. Run with $RT/venv-mlx python -I.

    python -I final_mlx_whisper.py <model dir with config.json + weights.(safetensors|npz)>

Protocol (JSON lines). stdin: {"id", "wav", "language", "prompt", "no_speech_threshold", "logprob_threshold"} per take
(wav = 16 kHz mono s16 WAV path; the engine converts anything else). stdout:
  {"t":"ready","load_s","warm_s"} once, after loading and a warm-up decode of 1 s of silence
  {"t":"progress","id","ev":"speech_s","v":seconds}  then  {"t":"progress","id","ev":"window","v":[done,total]}
  {"t":"result","id","text","decode_s","speech_s"}  |  {"t":"error","id","msg"}
Local only: the model is read from the given directory (never the Hub). Exits when stdin closes.
"""
import json
import os
import sys
import time
import wave

os.environ['HF_HUB_OFFLINE'] = '1'
# Library prints (warnings, tqdm) must never corrupt the protocol: keep a private handle to the real stdout and point
# fd 1 at stderr.
_OUT = os.fdopen(os.dup(1), 'w', buffering=1)
os.dup2(2, 1)


def emit(**kw):
    _OUT.write(json.dumps(kw) + '\n')
    _OUT.flush()


MODEL = sys.argv[1]
t0 = time.monotonic()
try:
    import mlx.core as mx
    import numpy as np
    import mlx_whisper
    import mlx_whisper.transcribe  # noqa: F401
    # the package re-exports the transcribe *function* under the same name, so `import ... as` would bind the function:
    # take the module itself, or the tqdm shim below never sees a window
    _tr = sys.modules['mlx_whisper.transcribe']
    from mlx_whisper.transcribe import ModelHolder
    ModelHolder.get_model(MODEL, mx.float16)   # same cache transcribe() uses, so the load happens here, once
except Exception as ex:  # noqa: BLE001
    emit(t='error', id=None, msg=f'load failed: {ex!r}')
    sys.exit(1)

_cur = {'id': None, 'total': 0, 'done': 0}


class _Progress:
    """Stand-in for tqdm inside mlx_whisper.transcribe: reports each finished 30 s window."""

    def __init__(self, total=None, **_kw):
        self.total, self.n = total or 0, 0
        _cur['total'] = max(1, -(-int(self.total) // 3000)) if self.total else 1  # frames -> 30 s windows
        _cur['done'] = 0

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def update(self, n):
        self.n += n
        _cur['done'] = min(_cur['total'], max(_cur['done'], -(-int(self.n) // 3000)))
        if _cur['id'] is not None:
            emit(t='progress', id=_cur['id'], ev='window', v=[_cur['done'], _cur['total']])


class _TqdmShim:
    tqdm = _Progress


_tr.tqdm = _TqdmShim  # transcribe() calls tqdm.tqdm(total=content_frames, ...)


def decode(audio, language=None, prompt=None, nst=None, lpt=None):
    kw = dict(path_or_hf_repo=MODEL, language=language or None, temperature=0.0, condition_on_previous_text=False,
              initial_prompt=prompt or None, verbose=None)
    if isinstance(nst, (int, float)):
        kw['no_speech_threshold'] = float(nst)
    if isinstance(lpt, (int, float)):
        kw['logprob_threshold'] = float(lpt)
    try:
        return mlx_whisper.transcribe(audio, **kw)
    finally:
        mx.clear_cache()  # MLX keeps its reuse cache (0.6-0.9 GB) until told; give it back after every take


def read_wav(path):
    with wave.open(path) as w:
        if w.getframerate() != 16000 or w.getnchannels() != 1 or w.getsampwidth() != 2:
            raise ValueError('expected 16 kHz mono s16 wav')
        return np.frombuffer(w.readframes(w.getnframes()), dtype='<i2').astype(np.float32) / 32768.0


def main():
    load_s = time.monotonic() - t0
    t1 = time.monotonic()
    try:
        decode(np.zeros(16000, dtype=np.float32), language='en')  # warm-up: compiles the Metal kernels before take 1
    except Exception as ex:  # noqa: BLE001
        emit(t='error', id=None, msg=f'warm-up failed: {ex!r}')
        sys.exit(1)
    emit(t='ready', load_s=round(load_s, 3), warm_s=round(time.monotonic() - t1, 3))
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get('id')
            audio = read_wav(req['wav'])
            speech = len(audio) / 16000
            _cur['id'] = rid
            emit(t='progress', id=rid, ev='speech_s', v=round(speech, 3))
            t = time.monotonic()
            if not audio.size:
                text = ''
            else:
                text = decode(audio, req.get('language'), req.get('prompt'), req.get('no_speech_threshold'),
                              req.get('logprob_threshold'))['text']
            emit(t='result', id=rid, text=(text or '').strip(), decode_s=round(time.monotonic() - t, 3), speech_s=round(speech, 3))
        except Exception as ex:  # noqa: BLE001 - keep serving; the engine falls back for this take
            emit(t='error', id=rid, msg=repr(ex)[:500])
        finally:
            _cur['id'] = None


if __name__ == '__main__':
    main()
