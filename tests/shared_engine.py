"""Shared speech engine (shared_engine.py + engine.py as its client). No models needed: tests/fake_worker.py stands in
for the preview and final workers (same protocols), so this runs anywhere in a few seconds.

Usage: hermes-venv-python -I tests/shared_engine.py

Checks: two simulated profiles (separate processes, separate HERMES_HOMEs, different language/prompt) share ONE daemon
and ONE loaded model each, config travels with each request, spool/takes stay per profile, the daemon and workers carry
no HERMES_* environment; spawn lock race; daemon crash (killed mid-take: retried; next take restarts it) and worker
crash; a hung decode gets its worker killed; idle unload on a fake clock (5 min setting, keep loaded, config override);
the Unload-when-idle setting saved/read via set_engines; in-process fallback (disabled / unusable run dir); peer uid.
"""
import importlib.util
import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

P = Path(__file__).resolve().parents[1]
FW = str(P / 'tests' / 'fake_worker.py')
HA = os.path.expanduser('~/.hermes/hermes-agent')
os.environ['BETTER_VOICE_ENGINE_EXIT_S'] = '2'
ok = True


def check(name, cond, extra=''):
    global ok
    ok &= bool(cond)
    print('PASS' if cond else 'FAIL', name, extra, flush=True)


def load_se():
    spec = importlib.util.spec_from_file_location('_bv_se_test', P / 'shared_engine.py')
    se = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(se)
    return se


def load_engine(home, run, cfg):
    """engine.py as one profile's plugin would run it, with the fake workers and this profile's config."""
    os.environ['HERMES_HOME'] = str(home)
    sys.path.insert(0, HA)
    import hermes_cli.config as hc
    hc.load_config_readonly = lambda *a, **k: json.loads(json.dumps(cfg))
    spec = importlib.util.spec_from_file_location('_better_voice_engine', P / 'engine.py')
    m = importlib.util.module_from_spec(spec)
    sys.modules['_better_voice_engine'] = m
    spec.loader.exec_module(m)
    m._run_dir = lambda: Path(run)
    m._final_chain = lambda *a, **k: [('mlx-whisper', 'large-v3-turbo')]
    m._preview_choice = lambda: ('sherpa-fastconformer', '80ms')
    m._fw_available = lambda: False
    m.Worker.command = lambda self: [sys.executable, '-I', FW, 'preview']
    m.SubprocessFinal.command = lambda self, model: ([sys.executable, '-I', FW, 'final'], None)
    m.Engine._reload_spool = lambda self: None
    return m


def cfg_for(lang, prompt, **bv):
    return {'stt': {'language': lang, 'prompt': prompt, 'better_voice': dict({'transcribe_while_recording': False}, **bv)}}


PCM = (b'\x10\x00\xf0\xff' * 8000) * 3          # 1.5 s


def one_take(e, tid, prompt=None, timeout=30):
    t = e.create(tid, client_id=f'c-{tid}', prompt=prompt)
    t0 = time.monotonic()
    while t.worker is None and time.monotonic() - t0 < 10:
        time.sleep(0.02)
    t.add_audio(PCM)
    while not t.partial and time.monotonic() - t0 < 10:
        time.sleep(0.02)
    t.end()
    t.done.wait(timeout)
    return t


# ---------------------------------------------------------------- a profile, run as its own process
def profile_main(name, home, run, lang, prompt):
    m = load_engine(home, run, cfg_for(lang, prompt))
    e = m.Engine()
    t = one_take(e, f'take-{name}')
    res = json.loads(t.text) if t.state == 'done' and t.text.startswith('{') else {}
    b = e.turbo.backends.get('mlx-whisper')
    spool = sorted(os.listdir(e.spool_dir()))
    print(json.dumps({'state': t.state, 'error': t.error, 'final': res, 'partial': t.partial,
                      'daemon_pid': getattr(b.proc, 'pid', None) if b else None,
                      'shared': bool(getattr(getattr(b, 'proc', None), 'shared', False)),
                      'spool': spool, 'takes': [r['take_id'] for r in e.list()], 'rt': str(m._rt())}))
    time.sleep(float(os.environ.get('HOLD_S', '0')))


if len(sys.argv) > 1 and sys.argv[1] == '--profile':
    profile_main(*sys.argv[2:7])
    sys.exit(0)


def daemon_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def daemons_for(run):
    out = subprocess.run(['pgrep', '-f', f'shared_engine.py serve {run}'], capture_output=True, text=True).stdout
    return [int(x) for x in out.split()]


def wait(cond, s=5.0):
    t0 = time.monotonic()
    while time.monotonic() - t0 < s:
        if cond():
            return True
        time.sleep(0.05)
    return cond()


se = load_se()
TMP = Path(tempfile.mkdtemp(prefix='bvse-', dir='/tmp'))     # short path: AF_UNIX has a ~104-byte limit
ROOT = TMP / 'root'
RUN = ROOT / 'live-whisper' / 'run'
(ROOT / 'live-whisper').mkdir(parents=True)
HA_ = ROOT / 'profiles' / 'a'
HB = ROOT / 'profiles' / 'b'
for h in (HA_, HB):
    h.mkdir(parents=True)

# ---- 0. peer uid + run dir permissions ----
import socket
a, b = socket.socketpair(socket.AF_UNIX)
check('peer uid is readable on this platform and is ours', se.peer_uid(a) == os.getuid(), str(se.peer_uid(a)))
a.close(); b.close()

# ---- 1. two profiles, two processes, at the same time: one daemon, one model each ----
env = dict(os.environ, HOLD_S='1.5')
procs = [subprocess.Popen([sys.executable, '-I', __file__, '--profile', n, str(h), str(RUN), lang, pr],
                          stdout=subprocess.PIPE, text=True, env=env)
         for n, h, lang, pr in (('a', HA_, 'de', 'alpha words'), ('b', HB, 'fr', 'beta words'))]
time.sleep(0.8)
stats = se.ping(RUN)
outs = [json.loads(p.communicate(timeout=60)[0].strip().splitlines()[-1]) for p in procs]
A, B = outs
check('both profiles finished their take on the shared engine', A['state'] == B['state'] == 'done' and A['shared'] and B['shared'],
      f"{A['state']}/{A['error']} {B['state']}/{B['error']}")
check('one daemon process served both', A['daemon_pid'] == B['daemon_pid'] and A['daemon_pid'] is not None, f"{A['daemon_pid']} {B['daemon_pid']}")
check('one final model process served both', A['final'].get('pid') == B['final'].get('pid') is not None,
      f"{A['final'].get('pid')} {B['final'].get('pid')}")
check('preview came from the shared engine (partial from a daemon-owned worker)',
      A['partial'] and B['partial'] and stats and all(int(x['partial'].split(':')[0]) in sum(
          [v['pids'] for v in stats['stats']['preview'].values()], []) for x in (A, B)), f"{A['partial']} {B['partial']} {stats and stats['stats']['preview']}")
check('the daemon saw both profiles on the one final model', stats and any(v['users'] == 2 for v in stats['stats']['final'].values()),
      str(stats and stats['stats']['final']))
check('config travels per request: A got de / its prompt', A['final'].get('language') == 'de' and A['final'].get('prompt') == 'alpha words', str(A['final']))
check('config travels per request: B got fr / its prompt', B['final'].get('language') == 'fr' and B['final'].get('prompt') == 'beta words', str(B['final']))
check('workers carry no HERMES_* environment', A['final'].get('hermes_env') == [] == B['final'].get('hermes_env'), str(A['final'].get('hermes_env')))
check('the worker read the audio from the run dir (sent as bytes), not from a profile spool',
      A['final'].get('wav_dir') == str(RUN / 'tmp') == B['final'].get('wav_dir'), A['final'].get('wav_dir', ''))
check('request audio is deleted from the run dir', list((RUN / 'tmp').iterdir()) == [])
check("spool stays per profile: A's spool has only A's take", all(f.startswith('take-a.') for f in A['spool']) and A['spool'], str(A['spool']))
check("spool stays per profile: B's spool has only B's take", all(f.startswith('take-b.') for f in B['spool']) and B['spool'], str(B['spool']))
check('takes listing stays per profile', A['takes'] == ['take-a'] and B['takes'] == ['take-b'], f"{A['takes']} {B['takes']}")
check("each profile's runtime dir is its own home", A['rt'].startswith(str(HA_.resolve())) and B['rt'].startswith(str(HB.resolve())),
      f"{A['rt']} {B['rt']}")
dpid = A['daemon_pid']
denv = subprocess.run(['ps', 'eww', '-o', 'command=', '-p', str(dpid)], capture_output=True, text=True).stdout
check('the daemon has no HERMES_HOME / profile env', denv and 'HERMES_HOME' not in denv and str(HA_) not in denv and str(HB) not in denv)
check('run dir is 0700 and the socket 0600', (RUN.stat().st_mode & 0o777) == 0o700 and ((RUN / 'engine.sock').stat().st_mode & 0o777) == 0o600)
check('both profiles gone -> models unloaded, then the daemon exits', wait(lambda: not daemon_alive(dpid), 8), f'pid {dpid}')
check('...and its socket is removed', not (RUN / 'engine.sock').exists())

# ---- 2. spawn lock race: 10 threads + 3 processes connect to a fresh run dir at once -> one daemon ----
RUN2 = TMP / 'r2'
pids, errs = [], []


def dial():
    try:
        s, rf, rep = se.connect(RUN2, {'op': 'ping'})
        pids.append(rep['pid'])
        s.close()
    except Exception as ex:  # noqa: BLE001
        errs.append(repr(ex))


code = (f"import importlib.util as u,sys;s=u.spec_from_file_location('x',{str(P / 'shared_engine.py')!r});m=u.module_from_spec(s);"
        f"s.loader.exec_module(m);c,r,h=m.connect({str(RUN2)!r},{{'op':'ping'}});print(h['pid'])")
ext = [subprocess.Popen([sys.executable, '-I', '-c', code], stdout=subprocess.PIPE, text=True) for _ in range(3)]
ths = [threading.Thread(target=dial) for _ in range(10)]
[t.start() for t in ths]
[t.join() for t in ths]
pids += [int(p.communicate(timeout=30)[0].strip() or 0) for p in ext]
check('lock race: all 13 clients reached the same daemon', len(set(pids)) == 1 and len(pids) == 13 and not errs, f'{set(pids)} {errs[:2]}')
check('lock race: exactly one daemon process for that run dir', len(daemons_for(RUN2)) == 1, str(daemons_for(RUN2)))

# ---- 2b. updated plugin code: a client with a different code tag retires the old daemon and starts its own ----
RUN3 = TMP / 'r3'
OLDDIR = TMP / 'oldcode'
OLDDIR.mkdir()
(OLDDIR / 'shared_engine.py').write_text((P / 'shared_engine.py').read_text() + '\n# older build\n')
ospec = importlib.util.spec_from_file_location('_bv_se_old', OLDDIR / 'shared_engine.py')
old_se = importlib.util.module_from_spec(ospec); ospec.loader.exec_module(old_se)
held = old_se.open_proc('final', RUN3, [sys.executable, '-I', FW, 'final'])    # an old-code client keeps a model loaded
next(iter(held.stdout))
old_pid = held.pid
s3, rf3, rep3 = se.connect(RUN3, {'op': 'ping'})
s3.close()
check('different code: the new client gets a fresh daemon', rep3['pid'] != old_pid and daemon_alive(old_pid), f'{old_pid} -> {rep3["pid"]}')
held.terminate()
check('the retired daemon exits once its last connection is gone', wait(lambda: not daemon_alive(old_pid), 6))
check('the new daemon keeps serving', (se.ping(RUN3) or {}).get('pid') == rep3['pid'])

# ---- 3. this process as profile C: crash restart, worker crash, hang, idle unload on a fake clock, setting ----
HC = ROOT / 'profiles' / 'c'
HC.mkdir(parents=True)
CFG = cfg_for('en', '')
m = load_engine(HC, RUN, CFG)
import time as _real_time


class FakeTime:
    off = 0.0

    def monotonic(self):
        return _real_time.monotonic() + self.off

    def __getattr__(self, k):
        return getattr(_real_time, k)


clock = FakeTime()
m.time = clock
e = m.Engine()
e.stop.set()                     # no background sweeper: the test calls e.sweep() itself
fin = e.turbo.backend('mlx-whisper')

t = one_take(e, 'c1')
d1 = getattr(fin.proc, 'pid', None)
check('profile C: take done via the shared engine', t.state == 'done' and getattr(fin.proc, 'shared', False), t.error)

os.kill(d1, signal.SIGKILL)       # the daemon crashes between takes
wait(lambda: not daemon_alive(d1), 3)
t = one_take(e, 'c2')
d2 = getattr(fin.proc, 'pid', None)
check('daemon killed between takes: the next take restarts it transparently', t.state == 'done' and d2 and d2 != d1, f'{t.state} {t.error} {d1}->{d2}')

# killed in the middle of a decode: the take is retried once on a fresh daemon
calls = []
orig_run = m.SubprocessFinal._run


def spy_run(self, *a, **k):
    calls.append(1)
    if len(calls) == 1:
        pid = getattr(self.proc, 'pid', None)
        threading.Timer(0.4, lambda: os.kill(pid, signal.SIGKILL)).start()   # while the SLOW decode runs
    return orig_run(self, *a, **k)


m.SubprocessFinal._run = spy_run
t = one_take(e, 'c3', prompt='SLOW')
m.SubprocessFinal._run = orig_run
check('daemon killed mid-decode: retried once on a restarted engine, final text delivered',
      t.state == 'done' and t.source == 'turbo' and len(calls) == 2 and getattr(fin.proc, 'pid', None) != d2,
      f'{t.state} {t.source} {t.error} calls={len(calls)}')

d3 = getattr(fin.proc, 'pid', None)
t = one_take(e, 'c4', prompt='CRASH')
check('worker crash: that take falls back to its preview text', t.state == 'done' and t.source == 'preview', f'{t.state} {t.source} {t.error}')
t = one_take(e, 'c5')
check('worker crash: the daemon survived and the next take reloads the worker', t.state == 'done' and getattr(fin.proc, 'pid', None) == d3,
      f'{t.state} {t.error}')

st = se.ping(RUN)
wpid = list(st['stats']['final'].values())[0]['pid'] if st and st['stats']['final'] else None
m.TURBO_CAP_MIN_S, m.TURBO_CAP_MULT, m.TURBO_CAP_PAD_S = 1.5, 0, 0
t = one_take(e, 'c6', prompt='HANG', timeout=20)
m.TURBO_CAP_MIN_S, m.TURBO_CAP_MULT, m.TURBO_CAP_PAD_S = 120, 3, 60
check('hung decode: the take times out (preview text kept)', t.error == 'timeout' and t.source == 'preview', f'{t.state} {t.source} {t.error}')
check('hung decode: the daemon killed the wedged worker', wpid and wait(lambda: not daemon_alive(wpid), 5), str(wpid))
t = one_take(e, 'c7')
check('after a hang the next take works', t.state == 'done', t.error)

# ---- idle unload, fake clock ----
m.set_engines(idle='5')
check('setting saved in the backends.json profile', m._backends().read_manifest(m._rt())['profile'].get('idle_unload_minutes') == 5)
check('setting read: 5 min -> 300 s', m._idle_unload_s() == 300.0, str(m._idle_unload_s()))


def loaded():
    s = se.ping(RUN)
    return s and (bool(s['stats']['final']) or any(v['pids'] for v in s['stats']['preview'].values()))


one_take(e, 'c8')
for tid in list(e.takes):
    e.forget(tid)
check('models loaded after a take', loaded())
clock.off += 4 * 60
e.sweep()
time.sleep(0.5)
check('idle 4 min (< 5): still loaded', loaded() and fin.alive())
clock.off += 61
e.sweep()
check('idle 5 min 1 s: this profile let go -> the daemon unloaded both models', wait(lambda: not loaded(), 5), str(se.ping(RUN)))
dpid = (se.ping(RUN) or {}).get('pid')
check('nothing connected and nothing loaded: the daemon exits', dpid and wait(lambda: not daemon_alive(dpid), 8))

t = one_take(e, 'c9')
check('next take after unload: models load on demand again', t.state == 'done' and loaded(), t.error)
m.set_engines(idle='0')
clock.off += 24 * 3600
e.sweep()
time.sleep(0.5)
check('Keep loaded: still loaded after a day idle', loaded() and fin.alive())
CFG['stt']['better_voice']['idle_unload_minutes'] = 3
r = m.engines_report()
check('saved Keep loaded beats config idle_unload_minutes=3 (reported as not used)',
      r['idle'] == {'saved': 0, 'effective': 0, 'from_config': [], 'config_ignored': ['idle_unload_minutes=3']}, str(r['idle']))
mani = m._backends().read_manifest(m._rt())
del mani['profile']['idle_unload_minutes']
(m._rt() / 'backends.json').write_text(json.dumps(mani))
r = m.engines_report()
check('nothing saved: config idle_unload_minutes=3 is the default in use (from_config)',
      r['idle'] == {'saved': 10, 'effective': 3, 'from_config': ['idle_unload_minutes=3'], 'config_ignored': []}, str(r['idle']))
clock.off += 181
e.sweep()
check('config default 3 min: unloaded after 3 min idle', wait(lambda: not loaded(), 5))
del CFG['stt']['better_voice']['idle_unload_minutes']
for bad in ('7', 'x', True, 2.5, None.__class__):
    try:
        m._parse_idle(bad)
        check(f'bad idle value {bad!r} refused', False)
    except ValueError as ex:
        check(f'bad idle value {bad!r} refused', str(ex) == 'bad_idle_unload_minutes')
check("'keep' -> 0 and '30' -> 30", m._parse_idle('keep') == 0 and m._parse_idle('30') == 30)
r = m.set_engines(idle=10)
check('set_engines returns the report with the new value', r['idle']['saved'] == 10 and r['idle']['effective'] == 10, str(r['idle']))
mani = m._backends().read_manifest(m._rt())
check('the setting lives in this profile only (A and B have no idle setting)',
      not (HA_ / 'better-voice' / 'backends.json').exists() and not (HB / 'better-voice' / 'backends.json').exists() and mani['profile']['idle_unload_minutes'] == 10)

# ---- the same through the REST route Settings uses ----
import types
sys.modules['_better_voice_duck'] = types.SimpleNamespace(recover_in_background=lambda: None)
api_spec = importlib.util.spec_from_file_location('bv_api_shared', P / 'dashboard' / 'plugin_api.py')
api = importlib.util.module_from_spec(api_spec); api_spec.loader.exec_module(api)
from fastapi import FastAPI
from starlette.testclient import TestClient
app = FastAPI(); app.include_router(api.router, prefix='/api/plugins/better-voice')
c = TestClient(app); EP = '/api/plugins/better-voice/engines'
r = c.post(EP, json={'idle_unload_minutes': '30'})
check('POST /engines idle_unload_minutes=30 saves it', r.status_code == 200 and r.json()['idle']['saved'] == 30, r.text[:120])
check('GET /engines reads it back', c.get(EP).json()['idle'] == {'saved': 30, 'effective': 30, 'from_config': [], 'config_ignored': []})
r = c.post(EP, json={'idle_unload_minutes': '7'})
check('POST /engines refuses a value Settings does not offer', r.status_code == 400 and r.json()['error'] == 'bad_idle_unload_minutes', r.text)
r = c.post(EP, json={'idle_unload_minutes': '0'})
check('POST /engines Keep loaded (0)', r.status_code == 200 and r.json()['idle']['saved'] == 0)
m.set_engines(idle=10)
if m.ENGINE is not None:
    m.ENGINE.shutdown()

# ---- fallback ----
CFG['stt']['better_voice']['shared_engine'] = False
fin.kill()
t = one_take(e, 'c10')
check('shared_engine: false -> workers run in this process (plain Popen)', t.state == 'done' and not getattr(fin.proc, 'shared', False)
      and isinstance(fin.proc, subprocess.Popen), t.error)
CFG['stt']['better_voice']['shared_engine'] = True
fin.kill()
(TMP / 'afile').write_text('x')
m._run_dir = lambda: TMP / 'afile' / 'run'           # cannot be a directory
t = one_take(e, 'c11')
check('unusable run dir -> falls back to running the workers here', t.state == 'done' and isinstance(fin.proc, subprocess.Popen), t.error)
e.shutdown()

# ---- the runtime-dir rule: a better-voice/ holding only run/ never hides a live-whisper/ install ----
bk = m._backends()
H = TMP / 'h'
(H / 'live-whisper').mkdir(parents=True)
(H / 'better-voice' / 'run').mkdir(parents=True)
check('runtime_dir: better-voice/run alone does not hide live-whisper/', bk.runtime_dir(H) == H / 'live-whisper')
(H / 'better-voice' / 'backends.json').write_text('{}')
check('runtime_dir: a real better-voice/ install wins', bk.runtime_dir(H) == H / 'better-voice')

# ---- engines (venvs + model files) come from the root install when this profile has none of its own ----
(ROOT / 'live-whisper' / 'backends.json').write_text(json.dumps({'installed': {'mlx-whisper': {'kind': 'final', 'models': ['large-v3-turbo']}}}))
check('_ert: profile C (no install) -> the root runtime dir', m._ert() == (ROOT / 'live-whisper').resolve(), str(m._ert()))
check('_rt: profile C keeps its own runtime dir for its data', str(m._rt()).startswith(str(HC.resolve())), str(m._rt()))

(ROOT / 'live-whisper' / 'backends.json').write_text(json.dumps({
    'installed': {'mlx-whisper': {'kind': 'final', 'models': ['large-v3-turbo']}},
    'profile': {'final': {'backend': 'mlx-whisper', 'model': 'large-v3-turbo'}, 'preview': {'backend': 'none'},
                'idle_unload_minutes': 30, 'transcribe_while_recording': 'on'}}))
m.set_engines(idle=10)                                    # C's own manifest: an idle setting, no engine picks
own = json.loads((m._rt() / 'backends.json').read_text())['profile']
check('_pick: a profile that never chose an engine gets the install\'s (setup\'s) picks',
      'final' not in own and m._pick('final') == {'backend': 'mlx-whisper', 'model': 'large-v3-turbo'} and m._pick('preview') == {'backend': 'none'})
check("_pick: nothing else is inherited (C's idle stays its own 10, stream its own auto)",
      m._idle_saved() == 10 and m._stream_saved() is None, f'{m._idle_saved()} {m._stream_saved()}')
mp = json.loads((m._rt() / 'backends.json').read_text())
mp['profile']['final'] = {'backend': 'faster-whisper', 'model': 'small'}
(m._rt() / 'backends.json').write_text(json.dumps(mp))
check("_pick: the profile's own choice wins", m._pick('final') == {'backend': 'faster-whisper', 'model': 'small'})

for pid in daemons_for(RUN) + daemons_for(RUN2) + daemons_for(RUN3):
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
