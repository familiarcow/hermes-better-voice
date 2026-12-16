"""Single-computer "lower other audio" tests: dashboard/duck.py + the /duck/* routes.

Usage: hermes-venv-python -I tests/duck.py [--real]
Without --real everything runs against a fake volume. --real also drives the REAL output volume through osascript
(macOS only): it records the volume first and asserts it is back to that value at the end (and restores it in a
`finally` regardless).
"""
import importlib.util, json, os, sys, tempfile, threading, time
from pathlib import Path

sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))
P = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('_better_voice_duck', P / 'dashboard' / 'duck.py')
duck = importlib.util.module_from_spec(spec); sys.modules['_better_voice_duck'] = duck; spec.loader.exec_module(duck)

ok = True
def check(name, cond, extra=''):
    global ok; ok &= bool(cond); print(('PASS' if cond else 'FAIL'), name, extra)


class FakeVol:
    def __init__(self, v=75, muted=False, quantum=1):
        self.v, self.muted, self.quantum, self.sets = v, muted, quantum, []
    def get(self):
        return self.v, self.muted
    def set(self, v):
        self.sets.append(v); self.v = int(round(v / self.quantum) * self.quantum)


class Clock:
    def __init__(self): self.t = 1000.0
    def __call__(self): return self.t


tmp = Path(tempfile.mkdtemp(prefix='bv-duck-'))
def mk(vol=None, **kw):
    vol = vol or FakeVol(**kw); clk = Clock()
    d = duck.Ducker(get=vol.get, set_=vol.set, state_path=tmp / f's{time.monotonic_ns()}.json', clock=clk)
    d._ensure_thread = lambda: None  # tests drive expire() with the fake clock
    return d, vol, clk

# relative level
check('target_for: 15% of 75 -> 11', duck.target_for(75, 15) == 11)
check('target_for: never raises (50% of 1 = 0.5 -> rounds to 0... 1 stays)', duck.target_for(1, 50) in (0, None))
check('target_for: 0 volume -> nothing', duck.target_for(0, 15) is None)
check('target_for: level clamps to 50', duck.target_for(80, 90) == 40)

d, v, clk = mk(v=75)
r = d.hold(15, 3000)
check('hold lowers to 15% of current (75 -> 11)', r.get('holding') and v.v == 11 and r['from'] == 75 and r['to'] == 11, r)
check('state file written while holding', d.state_path.exists() and json.loads(d.state_path.read_text())['orig'] == 75)
r = d.hold(15, 3000)
check('second hold renews, does not re-lower', r.get('renewed') and v.sets == [11], v.sets)
r = d.release()
check('release restores 75', v.v == 75 and not d.held, r)
check('state file removed after release', not d.state_path.exists())

d, v, clk = mk(v=60)
d.hold(15, 3000); clk.t += 2.0; d.hold(15, 3000); clk.t += 2.0; d.expire()
check('renewals keep the hold alive past the first lease', d.held is not None and v.v == 9)
clk.t += 3.01; r = d.expire()
check('lease expiry restores (3 s without renew)', v.v == 60 and d.held is None and 'lease expired' in d.last, d.last)

d, v, clk = mk(v=70)
d.hold(15, 3000); v.v = 40; d.release()
check('manual change mid-take is respected', v.v == 40 and 'changed by the user' in d.last, d.last)

d, v, clk = mk(v=70)
d.hold(15, 3000); v.v = 12; d.release()   # within tolerance of 11 (quantisation) -> still restore
check('read-back tolerance (+-2) still restores', v.v == 70, d.last)

d, v, clk = mk(v=64, quantum=4)            # Bluetooth-like 1/16 steps: 15% of 64 = 10 -> device reads back 8
d.hold(15, 3000); d.release()
check('quantised device: compares against read-back, restores', v.v == 64, d.last)

d, v, clk = mk(v=5)
r = d.hold(50, 3000)
check('50% of 5 = 2 (lowered, never raised)', v.v == 2 or v.v == 3, (r, v.v)); d.release()
d, v, clk = mk(v=0)
r = d.hold(15, 3000)
check('volume 0: nothing to lower', not r['holding'] and v.sets == [], r)
d, v, clk = mk(v=70, muted=True)
r = d.hold(15, 3000)
check('muted output: left alone', not r['holding'] and v.sets == [], r)
d, v, clk = mk(FakeVol(70)); v.v = None
r = d.hold(15, 3000)
check('device without volume control: left alone', not r['holding'] and r['reason'] == 'no_volume_control', r)

d, v, clk = mk(v=80)
r = d.hold(0, 3000)
check('0% = mute level', v.v == 0 and r['holding']); d.release(); check('restored from 0', v.v == 80)

d, v, clk = mk(v=80)
d.hold(15, 3000, owner='a'); r = d.release(owner='b')
check('release from another client is ignored (its lease still covers it)', r.get('reason') == 'not_owner' and v.v == 12)
d.release(owner='a'); check('owner release restores', v.v == 80)

# crash restore: a process lowered the volume, then died without releasing
vol = FakeVol(72)
d, _, _ = mk(vol); d.hold(15, 3000)
check('crash sim: volume lowered and state file present', vol.v == 11 and d.state_path.exists())
d2 = duck.Ducker(get=vol.get, set_=vol.set, state_path=d.state_path)
msg = d2.recover()
check('crash restore on next start-up', vol.v == 72 and not d.state_path.exists(), msg)
check('recover with no state file is a no-op', d2.recover() == '')
vol.v = 11; d3 = duck.Ducker(get=vol.get, set_=vol.set, state_path=tmp / 'x.json')
d3._write_state({'orig': 72, 'target': 11, 'ducked': 11}); vol.v = 30
msg = d3.recover()
check('crash restore respects a manual change made while dead', vol.v == 30, msg)

# another live process's fresh state file is not a crash: left for that process
vol = FakeVol(11); sp = tmp / 'live.json'
d4 = duck.Ducker(get=vol.get, set_=vol.set, state_path=sp)
import subprocess as _sp
other = _sp.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])
try:
    d4._write_state({'orig': 70, 'ducked': 11, 'pid': other.pid, 'at': time.time()})
    msg = d4.recover()
    check('live hold of another process is left alone', vol.v == 11 and sp.exists() and msg == '')
    d4._write_state({'orig': 70, 'ducked': 11, 'pid': other.pid, 'at': time.time() - 60})
    msg = d4.recover()
    check('same pid but not renewed for 60 s -> treated as a crash, restored', vol.v == 70 and not sp.exists(), msg)
finally:
    other.kill()
vol.v = 11; d4._write_state({'orig': 70, 'ducked': 11, 'pid': other.pid, 'at': time.time()}); other.wait()
msg = d4.recover()
check('fresh state file of a dead process -> restored', vol.v == 70, msg)
d, v, clk = mk(v=80); d.hold(15, 3000); t0 = json.loads(d.state_path.read_text())['at']; time.sleep(0.05); d.hold(15, 3000)
check('renewal refreshes the state file timestamp', json.loads(d.state_path.read_text())['at'] > t0); d.release()

# set failure: never leaves it lowered
class Boom(FakeVol):
    def set(self, v):
        if v != self.v and len(self.sets) == 0:
            self.sets.append(v); self.v = v; raise RuntimeError('boom')
        super().set(v)
bv = Boom(70); d, _, _ = mk(bv)
try:
    d.hold(15, 3000); raised = False
except RuntimeError:
    raised = True
check('failed lower is undone and reported', raised and bv.v == 70 and not d.state_path.exists() and not d.held)

# the real lease watcher thread (wall clock)
vol = FakeVol(66)
d = duck.Ducker(get=vol.get, set_=vol.set, state_path=tmp / 'w.json')
d.hold(15, 1000)
time.sleep(1.6)
check('watcher thread restores after a real 1 s lease', vol.v == 66 and not d.held, d.last)

# ── routes ──
from fastapi import FastAPI
from starlette.testclient import TestClient
api_spec = importlib.util.spec_from_file_location('lw_api_duck', P / 'dashboard' / 'plugin_api.py')
fake = FakeVol(50)
duck._ducker = duck.Ducker(get=fake.get, set_=fake.set, state_path=tmp / 'route.json')  # never the real volume here
api = importlib.util.module_from_spec(api_spec); sys.modules['lw_api_duck'] = api; api_spec.loader.exec_module(api)
app = FastAPI(); app.include_router(api.router, prefix='/api/plugins/better-voice')
c = TestClient(app); B = '/api/plugins/better-voice'
s = c.get(B + '/duck/status').json()
check('GET /duck/status', s['supported'] == (sys.platform == 'darwin') and s['holding'] is False, s)
if sys.platform == 'darwin':
    r = c.post(B + '/duck/hold', json={'level': 20, 'lease_ms': 3000, 'owner': 'desk-x'})
    check('POST /duck/hold lowers relative (20% of 50 = 10)', r.status_code == 200 and fake.v == 10, r.json())
    check('status says holding', c.get(B + '/duck/status').json()['holding'] is True)
    r = c.post(B + '/duck/release', json={'owner': 'desk-x'})
    check('POST /duck/release restores', r.status_code == 200 and fake.v == 50, r.json())
    check('bad level -> 400', c.post(B + '/duck/hold', json={'level': 'x'}).status_code == 400)
    check('bool level -> 400', c.post(B + '/duck/hold', json={'level': True}).status_code == 400)
    check('no body -> 400', c.post(B + '/duck/hold').status_code == 400)
    check('nothing changed by bad requests', fake.v == 50 and not duck._ducker.held)

# ── --real: the actual output volume ──
if '--real' in sys.argv and duck.supported():
    print('--- real output volume (osascript) ---')
    before, muted = duck.osa_get()
    print('volume before:', before, 'muted:', muted)
    try:
        d = duck.Ducker(state_path=tmp / 'real.json')
        r = d.hold(15, 3000); mid = duck.osa_get()[0]
        print('hold 15% ->', r, 'read:', mid)
        check('real: lowered to 15% of current', r['holding'] and mid == duck.target_for(before, 15), mid)
        d.release(); after = duck.osa_get()[0]
        print('release ->', d.last, 'read:', after)
        check('real: release restores', after == before)
        d.hold(15, 1000); time.sleep(1.7); after = duck.osa_get()[0]
        print('lease expiry ->', d.last, 'read:', after)
        check('real: lease expiry restores', after == before and 'lease expired' in d.last)
        d.hold(15, 3000); duck.osa_set(before - 20 if before >= 25 else before + 5); manual = duck.osa_get()[0]
        d.release(); kept = duck.osa_get()[0]
        print('manual change ->', d.last, 'read:', kept)
        check('real: manual change respected', kept == manual)
        duck.osa_set(before)
        d.hold(15, 3000); d.held = None  # simulate a crash: the in-memory hold is lost, only the state file remains
        mid = duck.osa_get()[0]
        msg = duck.Ducker(state_path=tmp / 'real.json').recover(); after = duck.osa_get()[0]
        print('crash restore ->', msg, f'{mid} -> {after}')
        check('real: crash restore from state file', after == before)
    finally:
        duck.osa_set(before)
        final = duck.osa_get()[0]
        print('volume after:', final)
        check('real: volume restored to its starting value', final == before, f'{before} -> {final}')

print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
