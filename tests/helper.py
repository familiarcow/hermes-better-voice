"""Laptop helper tests (desktop/helper/bv-helper.pl, install.sh, uninstall.sh). macOS only.

Usage: python3 -I tests/helper.py [--fake] [--launchagent]
  default        runs bv-helper.pl directly on a test port (47899) against the REAL output volume
  --fake         uses a fake volume file instead (BV_HELPER_FAKE_VOLUME), for machines without audio
  --launchagent  also installs a TEST copy as a LaunchAgent (label com.familiarcow.better-voice-helper-test,
                 port 47898, folder in a temp dir), tests it (incl. SIGKILL -> KeepAlive -> state-file restore),
                 then uninstalls it and checks nothing is left behind.
Records the volume first; asserts (and in a finally, forces) it is back to that value at the end.
"""
import http.client, json, os, plistlib, signal, subprocess, sys, tempfile, time
from pathlib import Path

H = Path(__file__).resolve().parents[1] / 'desktop' / 'helper'
FAKE = '--fake' in sys.argv
TOKEN = 'testtoken-' + os.urandom(8).hex()
ok = True
def check(name, cond, extra=''):
    global ok; ok &= bool(cond); print(('PASS' if cond else 'FAIL'), name, extra)

tmp = Path(tempfile.mkdtemp(prefix='bv-helper-'))
fake_file = tmp / 'fake-volume'
env = dict(os.environ)
if FAKE:
    fake_file.write_text('71\n'); env['BV_HELPER_FAKE_VOLUME'] = str(fake_file)

def vol_get():
    if FAKE:
        return int(fake_file.read_text())
    return int(subprocess.run(['/usr/bin/osascript', '-e', 'output volume of (get volume settings)'],
                              capture_output=True, text=True).stdout.strip())
def vol_set(v):
    if FAKE:
        fake_file.write_text(f'{v}\n'); return
    subprocess.run(['/usr/bin/osascript', '-e', f'set volume output volume {int(v)}'], check=True)

def req(port, method, path, body=None, headers=None, host=None):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
    h = {'Host': host or f'127.0.0.1:{port}'}
    h.update(headers or {})
    data = json.dumps(body).encode() if body is not None else None
    if data is not None: h['Content-Type'] = 'application/json'
    c.request(method, path, body=data, headers=h)
    r = c.getresponse(); raw = r.read(); c.close()
    try: j = json.loads(raw) if raw else None
    except ValueError: j = raw
    return r.status, {k.lower(): v for k, v in r.getheaders()}, j

def wait_up(port, secs=5):
    end = time.time() + secs
    while time.time() < end:
        try:
            if req(port, 'GET', '/status')[0] == 200: return True
        except OSError: pass
        time.sleep(0.1)
    return False

T = {'X-BV-Token': TOKEN}
before = vol_get()
print('volume before:', before, '(fake)' if FAKE else '(real output volume)')
procs = []
try:
    # ── direct run ──
    d = tmp / 'direct'; d.mkdir(); (d / 'token').write_text(TOKEN)
    PORT = 47899
    start = lambda: subprocess.Popen(['/usr/bin/perl', str(H / 'bv-helper.pl'), '--port', str(PORT), '--dir', str(d)],
                                     env=env, stderr=open(tmp / 'direct.log', 'ab'))
    p = start(); procs.append(p)
    check('helper starts and answers /status', wait_up(PORT))
    s, h, j = req(PORT, 'GET', '/status')
    check('/status: version, not holding, no token -> token_ok null', s == 200 and j['version'] == '1.0' and j['holding'] is False and j['token_ok'] is None, j)
    check('/status with right token -> token_ok true', req(PORT, 'GET', '/status', headers=T)[2]['token_ok'] is True)
    check('/status with wrong token -> token_ok false', req(PORT, 'GET', '/status', headers={'X-BV-Token': 'x' * 30})[2]['token_ok'] is False)
    # security
    check('hold without token -> 401', req(PORT, 'POST', '/hold', {'level': 15})[0] == 401)
    check('hold with wrong token -> 401', req(PORT, 'POST', '/hold', {'level': 15}, {'X-BV-Token': 'nope' * 5})[0] == 401)
    check('web page Origin -> 403', req(PORT, 'POST', '/hold', {'level': 15}, {**T, 'Origin': 'https://evil.example'})[0] == 403)
    check('web page Origin on /status -> 403', req(PORT, 'GET', '/status', headers={'Origin': 'http://localhost:3000'})[0] == 403)
    check('DNS-rebinding Host -> 403', req(PORT, 'GET', '/status', host=f'evil.example:{PORT}')[0] == 403)
    check('volume untouched by refused requests', vol_get() == before)
    s, h, _ = req(PORT, 'OPTIONS', '/hold', headers={'Origin': 'null', 'Access-Control-Request-Method': 'POST',
                  'Access-Control-Request-Headers': 'content-type,x-bv-token', 'Access-Control-Request-Private-Network': 'true'})
    check('CORS preflight from Origin null: 204 + allow origin/headers + PNA',
          s == 204 and h.get('access-control-allow-origin') == 'null' and 'x-bv-token' in h.get('access-control-allow-headers', '')
          and h.get('access-control-allow-private-network') == 'true', h)
    s, h, _ = req(PORT, 'OPTIONS', '/hold', headers={'Origin': 'file://'})
    check('CORS preflight from file:// allowed', s == 204 and h.get('access-control-allow-origin') == 'file://')
    check('bad level -> 400', req(PORT, 'POST', '/hold', {'level': 'loud'}, T)[0] == 400)
    check('unknown path -> 404', req(PORT, 'GET', '/nope')[0] == 404)
    # behaviour
    s, h, j = req(PORT, 'POST', '/hold', {'level': 15, 'lease_ms': 3000}, {**T, 'Origin': 'null'})
    want = round(before * 15 / 100)
    print(f'hold 15%: {j}  read {vol_get()}')
    check('from/to are JSON numbers', isinstance(j.get('from'), int) and isinstance(j.get('to'), int), j)
    check(f'hold lowers to 15% of current ({before} -> {want}), CORS header on response',
          s == 200 and j['holding'] and vol_get() == want and h.get('access-control-allow-origin') == 'null', j)
    check('state file written', (d / 'state.json').exists())
    s, _, j = req(PORT, 'POST', '/hold', {'level': 15}, T)
    check('second hold renews (no re-lower)', j.get('renewed') and vol_get() == want)
    s, _, j = req(PORT, 'POST', '/release', None, T)
    print('release:', j, 'read', vol_get())
    check('release restores', vol_get() == before and not (d / 'state.json').exists())
    # lease expiry
    req(PORT, 'POST', '/hold', {'level': 15, 'lease_ms': 1000}, T)
    low = vol_get(); time.sleep(1.8)
    st = req(PORT, 'GET', '/status')[2]
    print(f'lease: lowered to {low}, after 1.8 s without renew -> {vol_get()} ({st["last"]})')
    check('lease expiry restores', vol_get() == before and 'lease expired' in st['last'])
    # renewals keep it
    req(PORT, 'POST', '/hold', {'level': 15, 'lease_ms': 1000}, T)
    for _ in range(4):
        time.sleep(0.5); req(PORT, 'POST', '/hold', {'level': 15, 'lease_ms': 1000}, T)
    check('renewing every 0.5 s keeps it lowered past the lease', vol_get() == want)
    req(PORT, 'POST', '/release', None, T)
    # manual change
    req(PORT, 'POST', '/hold', {'level': 15}, T)
    manual = max(0, before - 20) if before >= 25 else before + 5
    vol_set(manual); j = req(PORT, 'POST', '/release', None, T)[2]
    print('manual change:', j, 'read', vol_get())
    check('manual change mid-take respected', vol_get() == manual)
    vol_set(before)
    # SIGTERM restores
    req(PORT, 'POST', '/hold', {'level': 15}, T); low = vol_get()
    p.terminate(); p.wait(5)
    print(f'SIGTERM mid-hold: {low} -> {vol_get()}')
    check('SIGTERM restores', vol_get() == before)
    # SIGKILL -> state file -> restart restores
    p = start(); procs.append(p); wait_up(PORT)
    req(PORT, 'POST', '/hold', {'level': 15}, T); low = vol_get()
    p.kill(); p.wait(5)
    dead = vol_get()
    check('SIGKILL leaves it lowered + state file (the gap launchd closes)', dead == low and (d / 'state.json').exists())
    p = start(); procs.append(p); wait_up(PORT)
    st = req(PORT, 'GET', '/status')[2]
    print(f'SIGKILL mid-hold: {low}, dead {dead}, after restart {vol_get()} ({st["last"]})')
    check('restart replays the state file and restores', vol_get() == before and not (d / 'state.json').exists())
    # muted / not lower
    vol_set(0); j = req(PORT, 'POST', '/hold', {'level': 15}, T)[2]
    check('volume 0: nothing to lower', j['holding'] is False and vol_get() == 0, j)
    vol_set(before)
    p.terminate(); p.wait(5)

    # ── LaunchAgent install / uninstall (TEST label + port) ──
    if '--launchagent' in sys.argv:
        print('--- LaunchAgent test copy ---')
        LABEL, LPORT = 'com.familiarcow.better-voice-helper-test', 47898
        la_tmp = Path(tempfile.mkdtemp(prefix='bv-helper-la-', dir=Path.home() / 'Library' / 'Caches'))  # install.sh wants $HOME
        dest = la_tmp / 'Better Voice' / 'helper'
        plist = Path.home() / 'Library' / 'LaunchAgents' / f'{LABEL}.plist'
        assert not plist.exists(), 'test plist already exists'
        e2 = dict(env, BV_HELPER_LABEL=LABEL, BV_HELPER_PORT=str(LPORT), BV_HELPER_DIR=str(dest))
        uid = os.getuid()
        r = subprocess.run(['/bin/bash', str(H / 'install.sh'), TOKEN], env=e2, capture_output=True, text=True)
        print('install.sh:', r.returncode, r.stdout.strip(), r.stderr.strip())
        check('install.sh succeeds', r.returncode == 0)
        pl = plistlib.load(open(plist, 'rb'))
        check('plist: RunAtLoad + KeepAlive + perl + 127.0.0.1 port', pl['RunAtLoad'] and pl['KeepAlive'] and pl['ProgramArguments'][0] == '/usr/bin/perl' and str(LPORT) in pl['ProgramArguments'])
        check('token file is 0600', oct((dest / 'token').stat().st_mode & 0o777) == '0o600')
        lp = subprocess.run(['launchctl', 'print', f'gui/{uid}/{LABEL}'], capture_output=True, text=True).stdout
        pid1 = next((l.split('=')[1].strip() for l in lp.splitlines() if l.strip().startswith('pid =')), None)
        print('launchd job pid:', pid1)
        check('job is running under launchd (gui domain)', pid1 is not None)
        lsof = subprocess.run(['lsof', '-nP', f'-iTCP:{LPORT}', '-sTCP:LISTEN'], capture_output=True, text=True).stdout
        print(lsof.strip())
        check('listens on 127.0.0.1 only', '127.0.0.1:%d' % LPORT in lsof and '*:%d' % LPORT not in lsof)
        s, _, j = req(LPORT, 'POST', '/hold', {'level': 15}, T)
        print('LaunchAgent hold:', j, 'read', vol_get())
        check('LaunchAgent: osascript lowers the volume from launchd context', j.get('holding') and vol_get() == round(before * 0.15))
        req(LPORT, 'POST', '/release', None, T)
        check('LaunchAgent: release restores', vol_get() == before)
        # crash mid-hold: launchd KeepAlive restarts it and the state file restores
        req(LPORT, 'POST', '/hold', {'level': 15}, T); low = vol_get()
        os.kill(int(pid1), signal.SIGKILL); t0 = time.time()
        restored_at = None
        while time.time() - t0 < 10:
            if vol_get() == before: restored_at = time.time() - t0; break
            time.sleep(0.2)
        lp = subprocess.run(['launchctl', 'print', f'gui/{uid}/{LABEL}'], capture_output=True, text=True).stdout
        pid2 = next((l.split('=')[1].strip() for l in lp.splitlines() if l.strip().startswith('pid =')), None)
        print(f'SIGKILL pid {pid1} at {low} -> launchd restarted pid {pid2}, volume {vol_get()} after {restored_at and round(restored_at, 1)} s')
        check('LaunchAgent crash: KeepAlive restart restores the volume', restored_at is not None and pid2 and pid2 != pid1)
        # update keeps the token
        r = subprocess.run(['/bin/bash', str(H / 'install.sh')], env=e2, capture_output=True, text=True)
        check('re-install without token (update/repair) keeps the token', r.returncode == 0 and (dest / 'token').read_text() == TOKEN, r.stderr)
        # uninstall mid-hold: must restore
        req(LPORT, 'POST', '/hold', {'level': 15}, T); low = vol_get()
        r = subprocess.run(['/bin/bash', str(H / 'uninstall.sh')], env=e2, capture_output=True, text=True)
        print('uninstall.sh:', r.returncode, r.stdout.strip(), r.stderr.strip(), f'volume {low} -> {vol_get()}')
        check('uninstall.sh mid-hold restores the volume', r.returncode == 0 and vol_get() == before)
        gone = subprocess.run(['launchctl', 'print', f'gui/{uid}/{LABEL}'], capture_output=True).returncode != 0
        check('uninstall: job unloaded, plist and files gone', gone and not plist.exists() and not dest.exists())
        try:
            req(LPORT, 'GET', '/status'); listening = True
        except OSError:
            listening = False
        check('uninstall: port closed', not listening)
    # ── 30-day self-removal (TEST label; takes ~70 s: the first idle check runs 60 s after start) ──
    if '--self-remove' in sys.argv:
        print('--- self-removal after 30 unused days ---')
        LABEL, LPORT = 'com.familiarcow.better-voice-helper-test', 47898
        la_tmp = Path(tempfile.mkdtemp(prefix='bv-helper-la-', dir=Path.home() / 'Library' / 'Caches'))
        dest = la_tmp / 'Better Voice' / 'helper'
        plist = Path.home() / 'Library' / 'LaunchAgents' / f'{LABEL}.plist'
        e2 = dict(env, BV_HELPER_LABEL=LABEL, BV_HELPER_PORT=str(LPORT), BV_HELPER_DIR=str(dest))
        r = subprocess.run(['/bin/bash', str(H / 'install.sh'), TOKEN], env=e2, capture_output=True, text=True)
        check('install.sh (self-removal test copy)', r.returncode == 0, r.stderr)
        old = time.time() - 31 * 86400
        os.utime(dest / 'last-seen', (old, old))
        subprocess.run(['launchctl', 'kickstart', '-k', f'gui/{os.getuid()}/{LABEL}'], check=True)  # restart: idle check at +60 s
        t0 = time.time()
        while time.time() - t0 < 90 and (plist.exists() or dest.exists()):
            time.sleep(2)
        time.sleep(2)
        gone = subprocess.run(['launchctl', 'print', f'gui/{os.getuid()}/{LABEL}'], capture_output=True).returncode != 0
        print(f'after {round(time.time() - t0)} s: plist {plist.exists()}, files {dest.exists()}, job loaded {not gone}')
        check('unused 30+ days: helper unloaded and deleted itself', gone and not plist.exists() and not dest.exists())
finally:
    for p in procs:
        if p.poll() is None: p.kill()
    if '--launchagent' in sys.argv or '--self-remove' in sys.argv:
        subprocess.run(['launchctl', 'bootout', f'gui/{os.getuid()}/com.familiarcow.better-voice-helper-test'], capture_output=True)
        lp = Path.home() / 'Library' / 'LaunchAgents' / 'com.familiarcow.better-voice-helper-test.plist'
        if lp.exists(): lp.unlink()
        if 'la_tmp' in globals():
            import shutil; shutil.rmtree(la_tmp, ignore_errors=True)
    vol_set(before)
    after = vol_get()
    print('volume after:', after)
    check('volume restored to its starting value', after == before, f'{before} -> {after}')
print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
