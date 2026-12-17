"""Transcribe-while-recording tests: the Segmenter (pure logic) and the engine path (stretches decoded on the turbo FIFO
while recording, only the tail at release, fallbacks, cancel) against the real final engine.

Usage: hermes-venv-python -I stream.py [--final faster-whisper] <16k mono wav with speech>   (fed faster than real time; no live runtime state is
touched: the spool and eta.json go to a temp dir)
"""
import importlib.util, json, math, os, struct, sys, tempfile, time, uuid, wave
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
if sys.argv[1:2] == ['--final']:
    CFG['final_backend'] = sys.argv[2]
    del sys.argv[1:3]
spec = importlib.util.spec_from_file_location('_better_voice_engine', P / 'engine.py')
m = importlib.util.module_from_spec(spec); sys.modules['_better_voice_engine'] = m; spec.loader.exec_module(m)
m._saved = lambda key: None  # config keys steer this test: treat the live Settings choices as unsaved
TMP = Path(tempfile.mkdtemp(prefix='bv-stream-'))
m.Turbo._eta_path = staticmethod(lambda: TMP / 'eta.json')
m.Engine._reload_spool = lambda self: None
m.Engine.spool_dir = lambda self: TMP
ok = True


def check(name, cond, extra=''):
    global ok
    ok &= bool(cond)
    print('PASS' if cond else 'FAIL', name, extra)


def tone(sec, amp=0.3, f=220.0):
    n = int(sec * 16000)
    return b''.join(struct.pack('<h', int(amp * 32767 * math.sin(2 * math.pi * f * i / 16000) * (0.6 + 0.4 * math.sin(i / 900))))
                    for i in range(n))


def noise(sec, amp=0.002):
    import random
    r = random.Random(1)
    return b''.join(struct.pack('<h', int(r.gauss(0, amp) * 32767)) for _ in range(int(sec * 16000)))


def feed(sg, pcm, chunk=3200):
    cuts = []
    for i in range(0, len(pcm), chunk):
        cuts += sg.feed(pcm[i:i + chunk])
    return cuts


# ---- 1. Segmenter ----
cuts = feed(m.Segmenter(), noise(0.5) + tone(4) + noise(1.0) + tone(5))
check('no cut before SEG_MIN_S (pause at 4.5 s)', cuts == [], str(cuts))
pcm = noise(0.3) + tone(7) + noise(1.2) + tone(3) + noise(0.4)
cuts = feed(m.Segmenter(), pcm)
check('one cut at the pause after 7.3 s of audio', len(cuts) == 1, str(cuts))
if cuts:
    a, b, forced = cuts[0]
    check('cut lies inside the pause (7.3-8.5 s), not forced', 7.3 * 32000 < b < 8.5 * 32000 and not forced and a == 0, f'{b / 32000:.2f}s')
    check('cut is frame-aligned (whole s16 samples)', b % (2 * m.SEG_FRAME) == 0)
cuts = feed(m.Segmenter(), tone(30))
check('forced cut once a stretch has no pause for SEG_MAX_S', len(cuts) == 1 and cuts[0][2]
      and m.SEG_FORCE_FROM_S * 32000 <= cuts[0][1] <= m.SEG_MAX_S * 32000, str(cuts))
cuts = feed(m.Segmenter(), noise(20))
check('silence/noise alone is never cut (nothing voiced)', cuts == [], str(cuts))
sg = m.Segmenter()
feed(sg, noise(2) + tone(3) + noise(2))
check('voiced_s ~ the tone length', 2.6 <= sg.voiced_s() <= 3.4, f'{sg.voiced_s():.2f}')
check('speech_s (padded like Silero) >= voiced and ~0 for silence', sg.speech_s() >= sg.voiced_s()
      and feed(m.Segmenter(), b'') == [] and (lambda s: (feed(s, noise(3)), s.speech_s())[1])(m.Segmenter()) < 0.2)
odd = m.Segmenter()
c1 = feed(odd, pcm, chunk=1234)  # odd chunk sizes: frames carried across chunks
check('odd chunk sizes give the same cuts', c1 == feed(m.Segmenter(), pcm), str(c1))
check('join: one space, seams kept', m._join('Hello there.', 'General Kenobi.') == 'Hello there. General Kenobi.')
check('join: empty sides', m._join('', 'a') == 'a' and m._join('a', '') == 'a' and m._join('', '') == '')
check('join: forced seam drops an echoed word', m._join('we went to the', 'the shop', forced=True) == 'we went to the shop')
check('join: pause seam keeps a real repeat', m._join('we went to the', 'the shop') == 'we went to the the shop')
# (independent of the live config.yaml, which may have it on)
check('default is off unless configured', m.STREAM_DEFAULT is False and m._cfg_bool({}, 'transcribe_while_recording', m.STREAM_DEFAULT) is False
      and m._cfg_bool({'transcribe_while_recording': True}, 'transcribe_while_recording', m.STREAM_DEFAULT) is True)

# ---- 2. engine path ----
def mic(pcm):
    """Room noise under everything, like a real microphone (test clips often have digitally silent gaps)."""
    import array, random
    a, r = array.array('h'), random.Random(2)
    a.frombytes(pcm)
    for i in range(len(a)):
        a[i] = max(-32768, min(32767, a[i] + int(r.gauss(0, 0.002) * 32767)))
    return a.tobytes()


speech = mic(wave.open(sys.argv[1]).readframes(10 ** 9))
take_pcm = speech + noise(1.2) + speech + noise(1.2) + speech   # >= 2 pauses after >= 6 s each for a ~7 s clip
e = m.Engine()
chain = m._final_chain()
print('final engine:', chain)
RUN = uuid.uuid4().hex[:6]


def run(stream, pcm=take_pcm, pace=0.0, hook=None):
    CFG['transcribe_while_recording'] = stream
    t = e.create(f'st-{RUN}-{uuid.uuid4().hex[:4]}', 'stream-test')
    for i in range(0, len(pcm), 3200):
        t.add_audio(pcm[i:i + 3200])
        if pace:
            time.sleep(pace)
    if hook:
        hook(t)
    deadline = time.monotonic() + 300
    while any(sg.text is None for sg in t.segs) and t.stream and time.monotonic() < deadline:
        time.sleep(0.05)   # let the stretches finish, as they would during a real-time take
    r = time.monotonic()
    t.end()
    t.done.wait(300)
    return t, time.monotonic() - r


whole, lw = run(False)
check('stream off: no stretches, whole pass', not whole.segs and whole.state == 'done' and whole.text, f'{lw:.2f}s {whole.text[:60]!r}')
st, ls = run(True)
check('stream on: stretches cut and decoded while recording', len(st.segs) >= 2 and all(sg.text for sg in st.segs), f'{len(st.segs)} stretches')
check('stream on: done via the same engine', st.state == 'done' and st.source == 'turbo' and st.engine == whole.engine, st.engine)
nw = lambda s: [w.strip('.,!?').lower() for w in s.split()]
check('stream on: same words as the whole pass (+-2)', abs(len(nw(st.text)) - len(nw(whole.text))) <= 2,
      f'\n  whole : {whole.text}\n  stream: {st.text}')
check('stream on: release only decodes the tail (faster than the whole pass)', ls < lw, f'{ls:.2f}s vs {lw:.2f}s')
check('eta.json has a +stream timing block', any(k.endswith('+stream') for k in e.turbo.tm), str(list(e.turbo.tm)))

# live corrections: while recording, info()/the audio reply carry 'confirmed' = the decoded stretches joined, in order
CFG['transcribe_while_recording'] = True
lc = e.create(f'st-{RUN}-live', 'stream-test')
seen_conf = []
for i in range(0, len(take_pcm), 3200):
    lc.add_audio(take_pcm[i:i + 3200])
    seen_conf.append(lc.info().get('confirmed', ''))
    time.sleep(0.03)   # ~3x real time, so stretches finish decoding while audio is still arriving
deadline = time.monotonic() + 300
while any(sg.text is None for sg in lc.segs) and lc.stream and time.monotonic() < deadline:
    seen_conf.append(lc.info().get('confirmed', ''))
    time.sleep(0.05)
info = lc.info()
want = ''
pf = False
for sg in lc.segs:
    want, pf = m._join(want, sg.text, pf), sg.forced
check('live: confirmed = all decoded stretches joined (recording)', info.get('confirmed') == want and want, repr(want[:60]))
grow = [c for c in seen_conf if c]
check('live: confirmed only ever grows (each value a prefix of the next), and grows mid-take',
      all(b.startswith(a) for a, b in zip(grow, grow[1:])) and len(set(grow)) >= 2,
      f'{len(set(grow))} distinct values')
lc.end()
lc.done.wait(300)
check('live: the final text starts with the confirmed text (only the tail was added)', lc.text.startswith(want), lc.text[:60])
check('live: no confirmed once done', 'confirmed' not in lc.info())
check('live: stream off -> no confirmed', 'confirmed' not in whole.info() and whole.confirmed() == '')

# a stretch failing while recording -> one whole pass at release, still correct
b = e.turbo.backend(chain[0][0])
real = b.run
calls = {'n': 0}


def flaky(take, path, model, cap, job=None):
    if job and job.get('quiet') and calls['n'] == 0:
        calls['n'] += 1
        raise RuntimeError('injected stretch failure')
    return real(take, path, model, cap, job)


b.run = flaky
fb, _ = run(True)
b.run = real
check('stretch failure -> no confirmed text (the preview alone is shown)', fb.confirmed() == '')
check('stretch failure -> whole pass at release', fb.state == 'done' and fb.source == 'turbo' and not fb.segs and not fb.stream
      and len(nw(fb.text)) >= len(nw(whole.text)) - 2, fb.text[:60])

# cancel while stretches are queued: nothing more is decoded, take is cancelled
seen = []
real2 = b.run
b.run = lambda take, path, model, cap, job=None: (seen.append(take.id), time.sleep(0.5), real2(take, path, model, cap, job))[2]
CFG['transcribe_while_recording'] = True
ct = e.create(f'st-{RUN}-cancel', 'stream-test')
for i in range(0, len(take_pcm), 3200):
    ct.add_audio(take_pcm[i:i + 3200])
n_before = len(seen)
ct.cancel()
time.sleep(2.5)
b.run = real
check('cancel: queued stretches are skipped', ct.state == 'cancelled' and len(seen) <= n_before + 1, f'{n_before} -> {len(seen)}')

# silent tail after the last stretch: no decode at release (no "Thank you." hallucination risk), ~0 ETA
sil, lsil = run(True, pcm=speech + noise(1.0) + speech + noise(3.0))
check('silent tail: no tail decode, quick release', sil.state == 'done' and len(sil.segs) >= 1 and lsil < 0.3, f'{lsil:.2f}s {sil.text[:50]!r}')

e.shutdown()
left = [p for p in TMP.iterdir() if p.suffix == '.wav' and p.stem.startswith(f'st-{RUN}')]
for p in left:
    p.unlink()
print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
