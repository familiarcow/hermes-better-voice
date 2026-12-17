"""Smoke test, in-process, against the real engine + routes.

Usage: hermes-venv-python -I smoke.py [--final ENGINE] [--preview ENGINE] <16k mono wav>
--final / --preview set stt.better_voice.final_backend / preview_backend for this run only, ignoring the Settings picks
(default: whatever Settings + config resolve to). Run it once per engine pair you ship, e.g. the auto pair, --final faster-whisper,
and --preview moonshine. The timing model goes to a temp eta.json, never the runtime dir's.
"""
import io, sys, time, wave, json, os, signal, subprocess, importlib.util, tempfile
from pathlib import Path
sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))
P = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
over = {}
args = sys.argv[1:]
while args and args[0] in ('--final', '--preview'):
    key = {'--final': 'final_backend', '--preview': 'preview_backend'}[args.pop(0)]
    over[key] = args.pop(0)
sys.argv[1:] = args
if over:
    import hermes_cli.config as _hc
    _orig = _hc.load_config_readonly
    def _patched(*a, **k):
        d = json.loads(json.dumps(_orig(*a, **k)))
        d.setdefault('stt', {}).setdefault('better_voice', {}).update(over)
        return d
    _hc.load_config_readonly = _patched
spec = importlib.util.spec_from_file_location('_better_voice_engine', P + '/engine.py')
eng_mod = importlib.util.module_from_spec(spec); sys.modules['_better_voice_engine'] = eng_mod; spec.loader.exec_module(eng_mod)
if over:
    eng_mod._saved = lambda key: None  # Settings beats config: let --final/--preview apply over the saved picks
_ETA = Path(tempfile.mkdtemp(prefix='bv-smoke-')) / 'eta.json'
eng_mod.Turbo._eta_path = staticmethod(lambda: _ETA)
_reload = eng_mod.Engine._reload_spool
eng_mod.Engine._reload_spool = lambda self: None  # don't pick up a live server's spool at construction (test 5 calls it)
spec = importlib.util.spec_from_file_location('lw_api', P + '/dashboard/plugin_api.py')
api = importlib.util.module_from_spec(spec); sys.modules['lw_api'] = api; spec.loader.exec_module(api)
from fastapi import FastAPI
from starlette.testclient import TestClient
app = FastAPI(); app.include_router(api.router, prefix='/api/plugins/better-voice')
c = TestClient(app); B = '/api/plugins/better-voice'
w = wave.open(sys.argv[1]); pcm = w.readframes(w.getnframes()); w.close()
ok = True
def check(name, cond, extra=''):
    global ok; ok &= bool(cond); print(('PASS' if cond else 'FAIL'), name, extra)

# a pinned python_dependencies entry can make a Hermes update fail its env build and silently disable the plugin
yaml_text = open(P + '/plugin.yaml').read()
check('plugin.yaml declares no python_dependencies', 'python_dependencies' not in yaml_text)
yaml_ver = next((l.split(':', 1)[1].strip().strip('"\'') for l in yaml_text.splitlines() if l.startswith('version:')), '')
dash_ver = json.loads(open(P + '/dashboard/manifest.json').read()).get('version', '')
js_head = open(P + '/desktop/plugin.js').read(200)
check('versions match across plugin.yaml, dashboard/manifest.json, engine.py, desktop/plugin.js',
      bool(yaml_ver) and yaml_ver == dash_ver == eng_mod.VERSION and f'v{yaml_ver}' in js_head,
      f'yaml={yaml_ver} dash={dash_ver} engine={eng_mod.VERSION}')

print(c.get(B + '/health').json())
print('preview', eng_mod._preview_choice(), 'final chain', eng_mod._final_chain())
eng_mod.Engine._reload_spool = _reload

def run_take(tid, pace=True, kill_at=None):
    r = c.post(B + '/takes', json={'take_id': tid, 'client_id': 'smoke'}); assert r.status_code == 200, r.text
    off = 0; step = 8000; partials = []  # 250 ms
    t0 = time.monotonic()
    while off < len(pcm):
        chunk = pcm[off:off + step]
        r = c.post(B + f'/takes/{tid}/audio?offset={off}', files={'file': ('a.pcm', chunk)})
        assert r.status_code == 200, (r.status_code, r.text)
        off = r.json()['have']
        if r.json()['partial'] and (not partials or partials[-1] != r.json()['partial']): partials.append(r.json()['partial'])
        if kill_at is not None and off >= kill_at:
            w = eng_mod.get().get(tid).worker  # this take's preview worker only (never a live server's)
            if w is not None and w.proc is not None:
                os.kill(w.proc.pid, signal.SIGKILL)
            kill_at = None
        if pace:
            d = t0 + off / 32000 - time.monotonic()
            if d > 0: time.sleep(d)
    return partials

# 1. idempotent/retry + gap
tid = 'smoke-a'
c.post(B + '/takes', json={'take_id': tid, 'client_id': 'smoke'})
r = c.post(B + f'/takes/{tid}/audio?offset=0', files={'file': ('a', pcm[:16000])}); check('first chunk', r.json()['have'] == 16000)
r = c.post(B + f'/takes/{tid}/audio?offset=0', files={'file': ('a', pcm[:16000])}); check('retry is idempotent', r.json()['have'] == 16000)
r = c.post(B + f'/takes/{tid}/audio?offset=99999', files={'file': ('a', pcm[:100])}); check('gap -> 409', r.status_code == 409 and r.json()['have'] == 16000)
c.delete(B + f'/takes/{tid}')

# 2. two overlapping takes: B records while A is in turbo
a_p = run_take('smoke-1')
r = c.post(B + '/takes/smoke-1/end', json={'total_bytes': len(pcm)}); check('A end queued', r.json()['state'] in ('queued', 'finalizing'), r.json())
t_b = time.monotonic()
b_p = run_take('smoke-2')   # starts immediately; A is still in turbo
check('A had live partials', len(a_p) >= 3, f'{len(a_p)} updates')
check('B (overlapping) had live partials', len(b_p) >= 3, f'{len(b_p)} updates, last={b_p[-1] if b_p else None!r}')
r = c.post(B + '/takes/smoke-2/end', json={'total_bytes': len(pcm)})
res = {}
deadline = time.monotonic() + 120
while time.monotonic() < deadline and len(res) < 2:
    for tid in ('smoke-1', 'smoke-2'):
        j = c.get(B + f'/takes/{tid}').json()
        if j['state'] in ('done', 'error') and tid not in res: res[tid] = (time.monotonic(), j)
    time.sleep(0.3)
check('both takes finished', len(res) == 2)
check('A finished before B (FIFO order)', res['smoke-1'][0] <= res['smoke-2'][0])
for tid in ('smoke-1', 'smoke-2'): print(' ', tid, res[tid][1].get('source'), res[tid][1].get('engine'), '|', res[tid][1].get('text'))
check('final source is turbo', all(v[1].get('source') == 'turbo' for v in res.values()))
want = eng_mod._final_chain()[0][0]
check(f'final engine is {want}', all(v[1].get('engine') == want for v in res.values()), [v[1].get('engine') for v in res.values()])
for tid in ('smoke-1', 'smoke-2'): c.post(B + f'/takes/{tid}/ack')
check('ack removes take', c.get(B + '/takes/smoke-1').status_code == 404)

# 3. worker killed mid-take -> live stops, final still lands
b_p = run_take('smoke-3', kill_at=len(pcm) // 2)
c.post(B + '/takes/smoke-3/end', json={})
for _ in range(400):
    j = c.get(B + '/takes/smoke-3').json()
    if j['state'] in ('done', 'error'): break
    time.sleep(0.3)
check('worker kill: take still finished with turbo text', j['state'] == 'done' and j.get('source') == 'turbo' and j['text'], j)
c.post(B + '/takes/smoke-3/ack')

# 4. next take after the kill respawns the worker
p4 = run_take('smoke-4'); c.post(B + '/takes/smoke-4/end', json={})
check('worker respawned: live text again', len(p4) >= 3, f'{len(p4)} updates')
for _ in range(400):
    j = c.get(B + '/takes/smoke-4').json()
    if j['state'] in ('done', 'error'): break
    time.sleep(0.3)
c.post(B + '/takes/smoke-4/ack')

# 5. spool reload: a spooled-but-unacked take is re-queued on engine start
e = eng_mod.get()
e.spool_dir()
buf = os.path.join(e.spool_dir(), 'smoke-spool.wav')
with wave.open(buf, 'wb') as wf:
    wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(16000); wf.writeframes(pcm)
e._reload_spool()
for _ in range(400):
    t = e.get('smoke-spool')
    if t and t.state in ('done', 'error'): break
    time.sleep(0.3)
check('spool reload re-queues and transcribes', t and t.state == 'done' and t.text, t.text if t else None)
e.forget('smoke-spool')
check('no leftover spool files', not [f for f in os.listdir(e.spool_dir()) if f.startswith('smoke')])
print(c.get(B + '/health').json())
e.shutdown()
print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
