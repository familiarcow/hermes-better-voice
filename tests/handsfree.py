"""Hands-free mode, gateway half: spoken replies through macOS `say` (POST /speak) and keep-warm (POST /keepwarm, an
open hands-free mic counts as use for Unload when idle).

Usage: hermes-venv-python -I tests/handsfree.py      (the real `say` check runs on macOS only; nothing is played)
"""
import base64, importlib.util, io, os, subprocess, sys, time, wave
from pathlib import Path

sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))
P = Path(__file__).resolve().parents[1]
ok = True


def check(name, cond, extra=''):
    global ok
    ok &= bool(cond)
    print('PASS' if cond else 'FAIL', name, extra)


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


sp = load('_better_voice_speak', P / 'dashboard' / 'speak.py')

# ---- clean(): what `say` gets ----
check('clean: whitespace collapsed', sp.clean('  Hello\n\n  world \t ') == 'Hello world')
check('clean: control characters dropped', sp.clean('a\x00b\x07c') == 'a b c')
check('clean: non-strings are empty', sp.clean(None) == '' and sp.clean(42) == '')
check('clean: capped', len(sp.clean('x' * 10000)) == sp.MAX_CHARS)

# ---- synth(): text goes through a file (-f), never argv; WAV flags; errors ----
calls = []


def fake_run(cmd, **kw):
    calls.append(cmd)
    out = cmd[cmd.index('-o') + 1]
    src = cmd[cmd.index('-f') + 1]
    calls.append(open(src, encoding='utf-8').read())
    with open(out, 'wb') as f:
        f.write(b'RIFFfake')
    return subprocess.CompletedProcess(cmd, 0, b'', b'')


real_supported = sp.supported
sp.supported = lambda: True
wav = sp.synth('-v Zarvox --help hi', run=fake_run)
check('synth: returns the WAV bytes', wav == b'RIFFfake')
check('synth: a reply starting with "-" never reaches argv', all('-v Zarvox' not in a for a in calls[0]), str(calls[0]))
check('synth: the text is in the input file', calls[1] == '-v Zarvox --help hi')
check('synth: 16-bit WAV', '--file-format=WAVE' in calls[0] and '--data-format=LEI16@22050' in calls[0])
calls.clear()
sp.synth('hi', rate=200, run=fake_run)
check('synth: a sane rate is passed', calls[0][-2:] == ['-r', '200'])
calls.clear()
sp.synth('hi', rate=9999, run=fake_run)
check('synth: a silly rate is ignored', '-r' not in calls[0])


def failing(cmd, **kw):
    return subprocess.CompletedProcess(cmd, 1, b'', b'boom')


def slow(cmd, **kw):
    raise subprocess.TimeoutExpired(cmd, 30)


for name, fn, want in (('say fails', failing, 'say_failed'), ('say hangs', slow, 'say_timeout')):
    try:
        sp.synth('hi', run=fn)
        check(f'synth: {name} -> error', False)
    except RuntimeError as ex:
        check(f'synth: {name} -> {want}', str(ex) == want, str(ex))
try:
    sp.synth('   ', run=fake_run)
    check('synth: empty text refused', False)
except RuntimeError as ex:
    check('synth: empty text refused', str(ex) == 'empty_text')
sp.supported = lambda: False
try:
    sp.synth('hi', run=fake_run)
    check('synth: unsupported platform refused', False)
except RuntimeError as ex:
    check('synth: unsupported platform refused', str(ex) == 'unsupported')
sp.supported = real_supported
leftover = [d for d in os.listdir(os.environ.get('TMPDIR', '/tmp')) if d.startswith('bv-say-')]
check('synth: temp files removed', not leftover, str(leftover))

# ---- routes ----
from fastapi import FastAPI
from starlette.testclient import TestClient

api = load('bv_api_handsfree', P / 'dashboard' / 'plugin_api.py')
seen = []


class FakeEngine:
    def keep_warm(self, load=False):
        seen.append(load)
        return {'ok': True, 'loading': load}


api._engine = lambda: FakeEngine()
app = FastAPI()
app.include_router(api.router, prefix='/api/plugins/better-voice')
c = TestClient(app)
B = '/api/plugins/better-voice'
r = c.post(B + '/keepwarm', json={})
check('/keepwarm: restarts the idle clock', r.status_code == 200 and r.json() == {'ok': True, 'loading': False} and seen == [False], r.text)
r = c.post(B + '/keepwarm', json={'load': True})
check('/keepwarm {load:true}: also loads', r.json()['loading'] is True and seen[-1] is True)
r = c.post(B + '/keepwarm', json={'load': 'yes'})
check('/keepwarm: only a real true loads', seen[-1] is False)
r = c.post(B + '/speak', json={'text': '  '})
check('/speak: empty text -> 400' if sp.supported() else '/speak: not macOS -> 501', r.status_code == (400 if sp.supported() else 501), r.text)
if sp.supported():
    t0 = time.monotonic()
    r = c.post(B + '/speak', json={'text': 'Hands-free test. Nothing is played.'})
    dt = time.monotonic() - t0
    j = r.json()
    ok_wav = False
    try:
        with wave.open(io.BytesIO(base64.b64decode(j['audio']))) as w:
            ok_wav = w.getsampwidth() == 2 and w.getnchannels() == 1 and w.getframerate() == 22050 and w.getnframes() > 22050
    except Exception as ex:
        print('  wav error', ex)
    check('/speak: real `say` -> 16-bit mono 22.05 kHz WAV, over 1 s of speech', r.status_code == 200 and ok_wav, f'{dt:.2f} s')
else:
    print('SKIP real `say` (not macOS)')

# ---- Engine.keep_warm: idle preview workers and final workers count as used now ----
eng_mod = load('_better_voice_engine', P / 'engine.py')
e = eng_mod.Engine.__new__(eng_mod.Engine)


class W:
    def __init__(self, take):
        self.take = take
        self.last_used = 0.0


class Pool:
    def __init__(self):
        import threading
        self.lock = threading.Lock()
        self.workers = [W(None), W('busy-take')]


class Turbo:
    def __init__(self):
        self.touched = 0
        self.prewarmed = 0

    def touch(self):
        self.touched += 1

    def prewarm(self):
        self.prewarmed += 1


e.pool, e.turbo = Pool(), Turbo()
res = e.keep_warm()
check('keep_warm: idle preview worker clock restarted', e.pool.workers[0].last_used > 0)
check('keep_warm: a worker on a take is left alone', e.pool.workers[1].last_used == 0.0)
check('keep_warm: final workers touched, not loaded', e.turbo.touched == 1 and e.turbo.prewarmed == 0 and res == {'ok': True, 'loading': False})
e.keep_warm(load=True)
time.sleep(0.2)
check('keep_warm(load=True): final engine loads (background)', e.turbo.prewarmed == 1)

print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
