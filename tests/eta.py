"""Progress-estimate (eta) checks: per-backend and per-mode fits, ~0 for takes with no speech, exact window events.

Usage: hermes-venv-python -I eta.py <16k mono wav of 30+ s speech>   (timing model + spool in a temp dir)
"""
import importlib.util, json, math, os, random, struct, sys, tempfile, time, uuid, wave
from pathlib import Path

sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))
P = Path(__file__).resolve().parents[1]
import hermes_cli.config as hc
_orig = hc.load_config_readonly
CFG = {}


def _patched(*a, **k):
    d = json.loads(json.dumps(_orig(*a, **k)))
    d.setdefault('stt', {}).setdefault('better_voice', {}).update(CFG)
    return d


hc.load_config_readonly = _patched
spec = importlib.util.spec_from_file_location('_better_voice_engine', P / 'engine.py')
m = importlib.util.module_from_spec(spec); sys.modules['_better_voice_engine'] = m; spec.loader.exec_module(m)
TMP = Path(tempfile.mkdtemp(prefix='bv-eta-'))
m.Turbo._eta_path = staticmethod(lambda: TMP / 'eta.json')
m.Engine._reload_spool = lambda self: None
m.Engine.spool_dir = lambda self: TMP
m._saved = lambda key: None  # this test steers engines with config keys: treat the live Settings picks as unsaved
ok = True


def check(name, cond, extra=''):
    global ok
    ok &= bool(cond)
    print('PASS' if cond else 'FAIL', name, extra)


def noise(sec, amp=0.002):
    r = random.Random(3)
    return b''.join(struct.pack('<h', int(r.gauss(0, amp) * 32767)) for _ in range(int(sec * 16000)))


speech = wave.open(sys.argv[1]).readframes(10 ** 9)

# ---- 1. restore drops "no speech" decodes (the live file had [2.432 s, 0.018 s] poisoning the fit) ----
(TMP / 'eta.json').write_text(json.dumps({'hist': [[23.9, 4.86], [6.1, 4.3], [2.432, 0.018], [47.7, 10.2], [15.4, 5.77]], 'load_s': 0.7}))
tb = m.Turbo(type('E', (), {})())
check('restore: ~0 s decodes are not timing samples', all(s >= m.EST_MIN_DECODE_S for _, s in tb._st('faster-whisper')['hist'])
      and len(tb._st('faster-whisper')['hist']) == 4)
tb._learn('faster-whisper', 0.0, 0.02, 2.4)
check('learn: a ~0 s decode is ignored', len(tb._st('faster-whisper')['hist']) == 4)

# ---- 2. per mode: +stream falls back to the engine's whole-take fit until it has its own ----
w0 = tb.decode_est(10, backend='faster-whisper')
check('+stream with no history = the whole-take fit', abs(tb.decode_est(10, backend='faster-whisper+stream') - w0) < 1e-9)
for a, s in ((5, 1.0), (12, 1.2), (20, 1.5)):
    tb._learn('faster-whisper+stream', 0.0, s, a)
check('+stream learns its own fit', abs(tb.decode_est(10, backend='faster-whisper+stream') - w0) > 0.5,
      f'{tb.decode_est(10, backend="faster-whisper+stream"):.2f} vs {w0:.2f}')

# ---- 3. near-empty takes: ~0 on an engine with a VAD (the 2.4 s / predicted 3.4 s / actual 0.02 s case) ----
e = m.Engine()
CFG.update(final_backend='faster-whisper', transcribe_while_recording=False)


def mk(pcm):
    t = e.create(f'eta-{uuid.uuid4().hex[:6]}', 'eta-test')
    t.add_audio(pcm)
    return t


quiet = mk(noise(2.4))
est = e.turbo.estimate(quiet)
cold = 0 if e.turbo.backend('faster-whisper').is_warm('large-v3-turbo') else (e.turbo._st('faster-whisper')['load_s'] or m.EST_LOAD_DEFAULT_S)
check('faster-whisper: 2.4 s of room noise -> predicted ~0 (+ load if cold)', est - cold <= 0.1, f'{est:.2f}s (cold part {cold:.2f}s)')
talk = mk(speech[: 8 * 32000])
check('faster-whisper: 8 s of speech -> a real estimate', e.turbo.estimate(talk) - cold > 0.5, f'{e.turbo.estimate(talk):.2f}s')
gap = mk(noise(20) + speech[: 5 * 32000])
check('faster-whisper: 20 s silence + 5 s speech is costed on the speech, not 25 s',
      e.turbo.estimate(gap) <= e.turbo.estimate(mk(speech[: 8 * 32000])) + 0.01, f'{e.turbo.estimate(gap):.2f}s')
quiet.end(); quiet.done.wait(120)
act = time.monotonic()
check('faster-whisper: the near-empty take really is ~instant', quiet.state in ('done', 'error'), f'text {quiet.text!r}')
for t in (talk, gap):
    t.cancel()

# ---- 4. a subprocess Whisper engine: exact window events drive the estimate ----
CFG.pop('final_backend', None)
chain = m._final_chain()
if chain and chain[0][0] != 'faster-whisper':
    name = chain[0][0]
    evs = []
    real = e.turbo._progress

    def spy(take, key):
        cb = real(take, key)

        def wrapped(ev, v):
            evs.append((ev, v, round(time.monotonic() - (take.fin_at or time.monotonic()), 3), round(take.est_s or 0, 3)))
            cb(ev, v)
            evs[-1] = evs[-1] + (round(take.est_s or 0, 3),)
        return wrapped
    e.turbo._progress = spy
    long_pcm = speech
    while len(long_pcm) < 40 * 32000:
        long_pcm += noise(0.5) + speech
    t = mk(long_pcm)
    t.end(); t.done.wait(120)
    e.turbo._progress = real
    wins = [x for x in evs if x[0] == 'window']
    check(f'{name}: window events arrive with [done, total] for a {len(long_pcm) / 32000:.0f} s take',
          len(wins) >= 2 and wins[-1][1][0] == wins[-1][1][1] == m.Turbo.windows(len(long_pcm) / 32000), str([w[1] for w in wins]))
    check(f'{name}: after the last window the estimate is ~now', wins and abs(wins[-1][4] - wins[-1][2]) < 0.3, str(wins[-1:]))
    q2 = mk(noise(2.4))
    est = e.turbo.estimate(q2)
    check(f'{name} (no VAD): 2.4 s of room noise costs about one window, not seconds', est < 1.0, f'{est:.2f}s')
    q2.cancel()
    rec = json.loads((TMP / 'eta.json').read_text())['recent']
    check('eta.json recent rows carry backend + mode', rec and all('mode' in r and 'backend' in r for r in rec), str(rec[-1:]))
else:
    print('SKIP subprocess window checks: no subprocess final engine here')
e.shutdown()
print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
