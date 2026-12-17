"""Idle unload of the subprocess final worker (Settings > Engines > Unload when idle) and its reload by the record-start prewarm.

Usage: hermes-venv-python -I idle.py <16k mono wav>   (needs a subprocess final engine, e.g. mlx-whisper, installed;
the timing model and spool go to a temp dir)
"""
import importlib.util, json, os, sys, tempfile, time, uuid, wave
from pathlib import Path

sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))
P = Path(__file__).resolve().parents[1]
import hermes_cli.config as hc
_orig = hc.load_config_readonly
CFG = {}


def _patched(*a, **k):
    d = json.loads(json.dumps(_orig(*a, **k)))
    bv = d.setdefault('stt', {}).setdefault('better_voice', {})
    for key, v in CFG.items():
        if v is None:
            bv.pop(key, None)
        else:
            bv[key] = v
    return d


hc.load_config_readonly = _patched
spec = importlib.util.spec_from_file_location('_better_voice_engine', P / 'engine.py')
m = importlib.util.module_from_spec(spec); sys.modules['_better_voice_engine'] = m; spec.loader.exec_module(m)
m._saved = lambda key: None  # config keys steer this test: treat the live Settings choices as unsaved
TMP = Path(tempfile.mkdtemp(prefix='bv-idle-'))
m.Turbo._eta_path = staticmethod(lambda: TMP / 'eta.json')
m.Engine._reload_spool = lambda self: None
m.Engine.spool_dir = lambda self: TMP
ok = True


def check(name, cond, extra=''):
    global ok
    ok &= bool(cond)
    print('PASS' if cond else 'FAIL', name, extra)


# ---- 1. the rule: Settings (backends.json profile) wins; else config idle_unload_minutes; else 10 min (any RAM) ----
real_saved = m._idle_saved
CFG['idle_unload_minutes'] = None
check('default (nothing saved, no config) -> 600 s on any machine', m._idle_unload_s() == 600, str(m._idle_unload_s()))
for saved, want in ((5, 300), (10, 600), (30, 1800), (0, 0)):
    m._idle_saved = lambda v=saved: v
    check(f'Settings {saved} min -> {want} s', m._idle_unload_s() == want, str(m._idle_unload_s()))
m._idle_saved = lambda: 30
for v in (3, '2.5', 0):
    CFG['idle_unload_minutes'] = v
    check(f'Settings 30 beats config idle_unload_minutes={v!r} -> 1800 s', m._idle_unload_s() == 1800, str(m._idle_unload_s()))
m._idle_saved = lambda: None  # nothing saved in Settings: the config key is the default
for v, want in ((3, 180), ('2.5', 150), (0, 0), (-1, 600), ('auto', 600), (True, 600)):
    CFG['idle_unload_minutes'] = v
    check(f'nothing saved: config idle_unload_minutes={v!r} -> {want} s', m._idle_unload_s() == want, str(m._idle_unload_s()))
m._idle_saved = real_saved

# ---- 2. real worker: stopped when idle, never while busy/recording, reloaded by the next record start ----
chain = m._final_chain()
if not chain or chain[0][0] == 'faster-whisper':
    print('SKIP worker checks: no subprocess final engine installed/selected here', chain)
    print('ALL PASS' if ok else 'SOME FAILED')
    sys.exit(0 if ok else 1)
name, model = chain[0]
pcm = wave.open(sys.argv[1]).readframes(10 ** 9)
e = m.Engine()
b = e.turbo.backend(name)
CFG['idle_unload_minutes'] = 1.5 / 60          # 1.5 s


def take(tid):
    t = e.create(f'idle-{tid}-{uuid.uuid4().hex[:4]}', 'idle-test')
    t.add_audio(pcm)
    t.end()
    t.done.wait(120)
    return t


t1 = take('a')
check('first take done on the subprocess engine', t1.state == 'done' and t1.engine == name and b.alive(), t1.text[:50])
time.sleep(0.5)
e.turbo.idle_unload(busy=False)
check('not stopped before the idle time', b.alive())
time.sleep(1.5)
e.turbo.idle_unload(busy=True)
check('not stopped while a take is recording/queued', b.alive())
e.turbo.idle_unload(busy=False)
check('stopped after the idle time', not b.alive() and not b.is_warm(model))
r = e.create(f'idle-pre-{uuid.uuid4().hex[:4]}', 'idle-test')   # record start -> prewarm
deadline = time.monotonic() + 60
while not b.is_warm(model) and time.monotonic() < deadline:
    time.sleep(0.05)
check('record start reloads it (prewarm)', b.is_warm(model), f'{60 - (deadline - time.monotonic()):.2f}s')
r.add_audio(pcm)
r.end()
r.done.wait(120)
check('the take after a reload is transcribed normally', r.state == 'done' and r.engine == name and r.text, r.text[:50])
time.sleep(1.0)
e.turbo.idle_unload(busy=False)
check('a just-used worker is not stopped', b.alive())
# the record-start prewarm touches a warm worker, so a long recording never counts as idle
time.sleep(1.6)
e.create(f'idle-touch-{uuid.uuid4().hex[:4]}', 'idle-test')
e.turbo.idle_unload(busy=False)
check('record start on a warm worker resets its idle clock', b.alive())
CFG['idle_unload_minutes'] = 0
time.sleep(1.6)
e.turbo.idle_unload(busy=False)
check('idle_unload_minutes 0: never stopped', b.alive())
# the sweeper drives it (every 5 s)
CFG['idle_unload_minutes'] = 1.0 / 60
for t in list(e.takes.values()):
    if t.state == 'recording':
        t.cancel()
deadline = time.monotonic() + 15
while b.alive() and time.monotonic() < deadline:
    time.sleep(0.2)
check('the engine sweeper stops it on its own', not b.alive())
e.shutdown()
print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
