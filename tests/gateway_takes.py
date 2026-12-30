"""Gateway half: takes that go wrong (late, repeated, oversize, cut-off or failed uploads) and file transcription.
No models needed: a fake final engine stands in, everything lives in a temp HERMES_HOME.

Usage: hermes-venv-python -I tests/gateway_takes.py
"""
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import types
import wave
from pathlib import Path

P = Path(__file__).resolve().parents[1]
TMP = Path(tempfile.mkdtemp(prefix='bv-gw-'))
os.environ['HERMES_HOME'] = str(TMP)
(TMP / 'config.yaml').write_text('stt:\n  language: en\n  better_voice:\n    shared_engine: false\n    transcribe_while_recording: false\n')
sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))
sys.modules['_better_voice_duck'] = types.SimpleNamespace(recover_in_background=lambda: None)
ok = True


def check(name, cond, extra=''):
    global ok
    ok &= bool(cond)
    print('PASS' if cond else 'FAIL', name, extra if not cond else '', flush=True)


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def section(fn):
    """Run one section; an exception fails it without hiding the others."""
    try:
        fn()
    except Exception as ex:  # noqa: BLE001
        check(f'{fn.__name__} ran', False, repr(ex))


m = load('_better_voice_engine', P / 'engine.py')
m._final_chain = lambda *a, **k: [('mlx-whisper', 'large-v3-turbo')]
m._preview_choice = lambda: ('none', None)


class Fake(m.FinalBackend):
    """Final engine whose text is the number of audio bytes it was given; can fail, or block until released."""
    name = 'mlx-whisper'
    fail = False
    gate = None
    finished = []

    def is_warm(self, model):
        return True

    def run(self, take, path, model, cap, job=None):
        if Fake.gate is not None:
            Fake.gate.wait(20)
        if Fake.fail:
            raise RuntimeError('boom')
        with wave.open(str(path)) as w:
            n = w.getnframes() * 2
        Fake.finished.append(take.id)
        return f'{n} bytes'


api = load('bv_gw_api', P / 'dashboard' / 'plugin_api.py')
from fastapi import FastAPI  # noqa: E402
from starlette.testclient import TestClient  # noqa: E402
app = FastAPI()
app.include_router(api.router)
c = TestClient(app)
e = m.get()
e.stop.set()                     # no background sweeper: the tests call e.sweep() themselves
e.turbo.backends['mlx-whisper'] = Fake(e.turbo)
S1 = b'\x10\x00\xf0\xff' * 8000   # 1 s


def new(tid):
    return c.post('/takes', json={'take_id': tid, 'client_id': 'gw'})


def audio(tid, data, offset=0):
    return c.post(f'/takes/{tid}/audio?offset={offset}', files={'file': ('a.pcm', data)})


def end(tid, total):
    return c.post(f'/takes/{tid}/end', json={'total_bytes': total})


def wav(pcm):
    b = io.BytesIO()
    with wave.open(b, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(pcm)
    return b.getvalue()


def recover(tid, pcm):
    return c.post(f'/recover?take_id={tid}&client_id=gw', files={'file': ('t.wav', wav(pcm))})


def settled(tid):
    t = e.get(tid)
    t.done.wait(10)
    return c.get(f'/takes/{tid}').json()


def go_idle(tid):
    """The client went quiet for longer than AUTO_END_S."""
    e.get(tid).last_io -= m.AUTO_END_S + 1
    e.sweep()


# ---- oversize upload; a take that never got audio ----
def oversize():
    new('big')
    r = audio('big', b'\0' * (api.MAX_CHUNK + 2))
    check('oversize chunk -> 413 with the limit', r.status_code == 413 and r.json().get('limit') == api.MAX_CHUNK, r.text)
    r = audio('big', b'\0' * (api.MAX_CHUNK + 200000))
    check('far oversize chunk (by content-length) -> 413 with the limit', r.status_code == 413 and r.json().get('limit') == api.MAX_CHUNK, r.text)
    go_idle('big')
    j = settled('big')
    check('sweeper: a take with no audio is an error, not done', j['state'] == 'error' and j.get('error') == 'no_audio', j)
    new('silent')
    check('a client ending an empty take still gets done', end('silent', 0).json()['state'] == 'done')
    new('ok-chunk')
    check('a chunk of exactly the limit is accepted', audio('ok-chunk', b'\0' * api.MAX_CHUNK).status_code == 200)
    c.delete('/takes/ok-chunk')


section(oversize)

# ---- overlapping uploads of the same bytes ----
def overlap():
    new('dup')
    t = e.get('dup')
    held, release, out = threading.Event(), threading.Event(), []

    def hold():
        with t.lock:
            held.set()
            release.wait(10)
    threading.Thread(target=hold, daemon=True).start()
    held.wait(5)
    ths = [threading.Thread(target=lambda: out.append(TestClient(app).post('/takes/dup/audio?offset=0', files={'file': ('a', S1)})))
           for _ in range(2)]
    [x.start() for x in ths]
    time.sleep(0.5)
    release.set()
    [x.join(10) for x in ths]
    check('two overlapping POSTs with the same offset add the audio once', bytes(t.pcm) == S1 and [r.status_code for r in out] == [200, 200],
          f'{len(t.pcm)} {[r.text for r in out]}')
    r = audio('dup', S1[8000:] + b'\x01\x00' * 100, 8000)
    check('a partly overlapping chunk adds only the new part', bytes(t.pcm) == S1 + b'\x01\x00' * 100 and r.json()['have'] == len(S1) + 200, r.text)
    r = audio('dup', S1, 10 ** 6)
    check('a gap is still refused', r.status_code == 409 and r.json() == {'error': 'gap', 'have': len(S1) + 200}, r.text)
    c.delete('/takes/dup')


section(overlap)

# ---- the length cap ----
def cap():
    real, m.MAX_TAKE_BYTES = m.MAX_TAKE_BYTES, 2 * len(S1)
    try:
        new('long')
        r = audio('long', S1)
        check('below the cap: no full flag', 'full' not in r.json(), r.text)
        r = audio('long', S1 * 2, len(S1))
        check('reaching the cap -> full: true', r.status_code == 200 and r.json().get('full') is True and r.json()['have'] == 2 * len(S1), r.text)
        r = audio('long', S1, 3 * len(S1))
        check('audio past the cap is accepted as full, not a gap', r.status_code == 200 and r.json().get('full') is True, r.text)
        r = end('long', 4 * len(S1))
        check('/end is accepted when full', r.status_code == 200 and r.json().get('full') is True, r.text)
        j = settled('long')
        check('the audio up to the cap is transcribed, still marked full', j['state'] == 'done' and j['text'] == f'{2 * len(S1)} bytes' and j.get('full') is True, j)
    finally:
        m.MAX_TAKE_BYTES = real


section(cap)

# ---- /recover after a failure ----
def recover_failed():
    Fake.fail = True
    recover('retry', S1)
    j = settled('retry')
    check('a failing engine -> error', j['state'] == 'error' and j['error'] == 'boom', j)
    Fake.fail = False
    recover('retry', S1)
    j = settled('retry')
    check('/recover after an error transcribes again', j['state'] == 'done' and j['text'] == f'{len(S1)} bytes', j)
    n = len(Fake.finished)
    recover('retry', S1)
    check('/recover of a done take is idempotent', settled('retry') == j and len(Fake.finished) == n)
    new('half')
    audio('half', S1)
    recover('half', S1 * 2)
    j = settled('half')
    check('/recover of a take still recording uses the whole WAV', j['state'] == 'done' and j['text'] == f'{2 * len(S1)} bytes', j)
    check('spool holds the recovered audio', (e.spool_dir() / 'half.wav').stat().st_size == 2 * len(S1) + 44)


section(recover_failed)

# ---- a 60 s upload gap in the middle of a take ----
def gap():
    new('gap')
    audio('gap', S1)
    go_idle('gap')
    j = settled('gap')
    check('sweeper finishes the abandoned take and says so', j['state'] == 'done' and j.get('auto_ended') is True and j.get('have') == len(S1), j)
    r = audio('gap', S1, len(S1))
    check('late audio -> 409 not_recording with what it has', r.status_code == 409 and r.json()['error'] == 'not_recording' and r.json()['have'] == len(S1), r.text)
    r = end('gap', 2 * len(S1))
    check('/end with more audio than it has -> 409 truncated', r.status_code == 409 and r.json()['error'] == 'truncated'
          and r.json()['have'] == len(S1) and r.json()['auto_ended'] is True, r.text)
    check('/end with exactly what it has is accepted', end('gap', len(S1)).status_code == 200)
    recover('gap', S1 * 2)
    j = settled('gap')
    check('/recover with a longer WAV replaces the half take', j['state'] == 'done' and j['text'] == f'{2 * len(S1)} bytes' and 'auto_ended' not in j, j)
    recover('gap', S1)
    check('/recover with a shorter WAV does not', settled('gap')['text'] == f'{2 * len(S1)} bytes')

    # ...also while the half is still being decoded
    Fake.gate = threading.Event()
    new('gap2')
    audio('gap2', S1)
    go_idle('gap2')
    half = e.get('gap2')
    t0 = time.monotonic()
    while half.state != 'finalizing' and time.monotonic() - t0 < 5:
        time.sleep(0.01)
    recover('gap2', S1 * 2)
    Fake.gate.set()
    Fake.gate = None
    j = settled('gap2')
    check('/recover replaces a half take that is still decoding', half.state == 'cancelled' and j['state'] == 'done' and j['text'] == f'{2 * len(S1)} bytes', f'{half.state} {j}')

    new('still-here')
    t = e.get('still-here')
    t.end(auto=True)
    check('the sweeper does not end a take that just got audio', t.state == 'recording')
    c.delete('/takes/still-here')


section(gap)

# ---- a preview worker that answers too late ----
def late_preview():
    def worker():
        w = m.Worker('moonshine', 'small')
        w.proc = types.SimpleNamespace(stdin=types.SimpleNamespace(write=lambda b: len(b), close=lambda: None), poll=lambda: None,
                                       terminate=lambda: None, wait=lambda timeout=None: 0, stdout=[])
        w.ready.set()
        e.pool.workers.append(w)
        return w
    real, m.FLUSH_TIMEOUT_S = getattr(m, 'FLUSH_TIMEOUT_S', 3), 0.2
    try:
        w, a = worker(), m.Take(e, 'late-a')
        a.partial = 'words so far'
        w.begin(a)
        a._flush(w)
        check('flush timeout: the worker is dropped, not reused', w not in e.pool.workers and w.proc is None)
        check('flush timeout: the take keeps its partial text', a.moon == 'words so far', a.moon)
        w, a = worker(), m.Take(e, 'late-b')
        w.begin(a)
        w.final_text = 'all words'
        w.final_ev.set()
        a._flush(w)
        check('a worker that answers in time is reused', w in e.pool.workers and w.take is None and not w.dead and a.moon == 'all words')
    finally:
        m.FLUSH_TIMEOUT_S = real
        e.pool.workers.clear()


section(late_preview)

# ---- voice messages without av ----
def voice_message():
    def no_av(path, max_seconds):
        raise ImportError("No module named 'av'")
    real_local, real_ff = m._local, getattr(m, '_ffmpeg', lambda: None)
    m._local = lambda: types.SimpleNamespace(pcm=no_av, MAX_BYTES=20 * 1024 * 1024)
    b = m.SubprocessFinal(e.turbo, 'mlx-whisper')
    t = m.Take(e, 'file-x', ext_path='x')
    src = TMP / 'src.wav'
    src.write_bytes(wav(S1 * 2))
    try:
        exe = real_ff()
        if exe is None:
            print('SKIP ffmpeg conversion: no ffmpeg on this machine')
        else:
            for ext, codec in (('m4a', 'aac'), ('ogg', 'flac')):   # flac-in-ogg: every ffmpeg build has it
                f = TMP / f'-voice note.{ext}'
                subprocess.run([exe, '-nostdin', '-loglevel', 'error', '-y', '-i', str(src), '-c:a', codec, f'file:{f}'], check=True)
                out, tmp = b._wav_for(t, str(f))
                with wave.open(out) as w:
                    secs = w.getnframes() / w.getframerate()
                check(f'.{ext} is converted without av', m._wav_ok(out) and tmp == out and abs(secs - 2) < 0.2, f'{secs}')
                os.unlink(tmp)
            (TMP / 'junk.ogg').write_bytes(b'OggS' + b'\0' * 200)
            try:
                b._wav_for(t, str(TMP / 'junk.ogg'))
                check('a broken file is an error', False)
            except RuntimeError as ex:
                check('a broken file is an error', 'ffmpeg could not read' in str(ex), repr(ex))
        m._ffmpeg = lambda: None
        try:
            b._wav_for(t, str(TMP / 'x.ogg'))
            check('neither av nor ffmpeg: the error says what to install', False)
        except Exception as ex:  # noqa: BLE001
            check('neither av nor ffmpeg: the error says what to install', 'install ffmpeg' in str(ex), repr(ex))
        check('a 16 kHz mono WAV needs neither', b._wav_for(t, str(src)) == (str(src), None))
    finally:
        m._local, m._ffmpeg = real_local, real_ff


section(voice_message)

# ---- provider availability in a second profile ----
def second_profile():
    import hermes_constants as hc
    prov = load('bv_gw_provider', P / 'provider.py')
    bk = m._backends()
    root, home = TMP / 'root', TMP / 'root' / 'profiles' / 'b'
    home.mkdir(parents=True)
    py = bk.venv_python(root / 'live-whisper', 'venv-mlx')
    py.parent.mkdir(parents=True)
    py.write_text('')
    (root / 'live-whisper' / 'backends.json').write_text(json.dumps({'installed': {'mlx-whisper': {'kind': 'final'}}}))
    p = prov.LiveWhisperProvider(None)
    pbk = p._backends()
    real = hc.get_hermes_home, hc.get_default_hermes_root, m._home, m._root, pbk.model_installed
    hc.get_hermes_home, hc.get_default_hermes_root = (lambda: home), (lambda: root)
    m._home, m._root = (lambda: home.resolve()), (lambda: root.resolve())
    pbk.model_installed = lambda rt, kind, name, model: name == 'mlx-whisper'
    try:
        check('provider and engine look in the same place: the root install', p._runtime() == m._ert() == (root / 'live-whisper').resolve(),
              f'{p._runtime()} {m._ert()}')
        check('a profile without its own install is available', p._any_installed('final'))
        (home / 'better-voice' / 'venv').mkdir(parents=True)
        check("a profile's own install wins", p._runtime() == m._ert() == (home / 'better-voice').resolve(), str(p._runtime()))
    finally:
        hc.get_hermes_home, hc.get_default_hermes_root, m._home, m._root, pbk.model_installed = real


section(second_profile)

# ---- file transcription that times out ----
def file_timeout():
    f = TMP / 'file.wav'
    f.write_bytes(wav(S1))
    gate = Fake.gate = threading.Event()
    Fake.finished.clear()
    a = e.transcribe_file(str(f), timeout=0.5)          # decoding when it times out
    b = e.transcribe_file(str(f), timeout=0.2)          # still queued behind it
    check('a timed-out file take is cancelled, with the reason', a.state == b.state == 'cancelled' and a.error == b.error == 'timeout',
          f'{a.state} {a.error} {b.state} {b.error}')
    Fake.gate = None
    gate.set()
    t = e.transcribe_file(str(f), timeout=10)
    check('the queue goes on with the next file', t.state == 'done' and t.text == f'{len(S1)} bytes', f'{t.state} {t.error}')
    check('the running decode did not overwrite the cancel', a.state == 'cancelled' and a.text == '' and a.error == 'timeout', f'{a.state} {a.text}')
    check('the queued one was never decoded', b.id not in Fake.finished)
    check('the source file is never deleted', f.exists())


section(file_timeout)

# ---- spool cleanup ----
def spool_cleanup():
    d = e.spool_dir()
    for tid in list(e.takes):
        e.forget(tid)
    for tid in ('old', 'fresh'):
        (d / f'{tid}.wav').write_bytes(wav(S1))
        (d / f'{tid}.json').write_text(json.dumps({'client_id': 'gw'}))
    (d / 'orphan.json').write_text('{}')
    os.utime(d / 'old.wav', (1, 1))
    e._reload_spool()
    left = sorted(x.name for x in d.iterdir())
    check('expired audio, its details and orphan details are gone; a fresh take stays', left == ['fresh.json', 'fresh.wav'], left)
    j = settled('fresh')
    check('the fresh take is transcribed for its client', j['state'] == 'done' and e.get('fresh').client_id == 'gw', j)
    check('a reloaded take knows its length', e.get('fresh').have() == len(S1), e.get('fresh').have())


section(spool_cleanup)

# ---- end ----
e.shutdown()
print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
