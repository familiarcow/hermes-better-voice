"""One-step setup (setup_runtime.py): --dry-run plans per machine, the Hermes steps, idempotency, no-hermes fallback.
Never downloads or installs anything and never runs the real `hermes`: a stub `hermes` on PATH records every call.
Usage: python3 tests/setup_onboard.py"""
import importlib.util, json, os, subprocess, sys, tempfile
from pathlib import Path

P = Path(__file__).resolve().parents[1]
SETUP = P / 'setup_runtime.py'
ok = True


def check(name, cond, extra=''):
    global ok
    ok &= bool(cond)
    print(('PASS' if cond else 'FAIL'), name, extra if not cond else '')


tmp = Path(tempfile.mkdtemp(prefix='bv-onboard-'))
home, hf, stubdir = tmp / 'hermes-home', tmp / 'hf', tmp / 'bin'
for d in (home, hf, stubdir):
    d.mkdir()
state, log = tmp / 'stub-state.json', tmp / 'stub-log.jsonl'
STUB = f'''#!{sys.executable}
import json, sys
a = sys.argv[1:]
open({str(log)!r}, 'a').write(json.dumps(a) + '\\n')
s = json.load(open({str(state)!r}))
if a[:2] == ['config', 'get']:
    v = s['config'].get(a[2])
    if v is None:
        print('Config key not set: ' + a[2]); sys.exit(1)
    print(v); sys.exit(0)
if a[:2] == ['config', 'set']:
    s['config'][a[2]] = a[3]
elif a[:3] == ['plugins', 'list', '--json']:
    print(json.dumps([{{'name': 'other', 'status': 'enabled'}}, {{'name': 'better-voice', 'status': s['plugin']}}])); sys.exit(0)
elif a[:2] == ['plugins', 'enable']:
    s['plugin'] = 'enabled'; print('enabled ' + a[2])
elif a[:2] == ['tools', 'post-setup']:
    print('post-setup ' + a[2])
else:
    sys.exit(2)
json.dump(s, open({str(state)!r}, 'w'))
'''
(stubdir / 'hermes').write_text(STUB)
(stubdir / 'hermes').chmod(0o755)


def reset(provider='local', streaming=None, plugin='disabled', language=None):
    cfg = {'stt.provider': provider}
    if streaming is not None:
        cfg['stt.streaming'] = streaming
    if language:
        cfg['stt.language'] = language
    state.write_text(json.dumps({'config': cfg, 'plugin': plugin}))
    log.write_text('')


def calls():
    return [json.loads(l) for l in log.read_text().splitlines() if l.strip()]


def writes():
    return [c for c in calls() if c[:2] in (['config', 'set'], ['plugins', 'enable']) or c[:1] == ['tools']]


def env(machine=None, path_stub=True):
    e = {k: v for k, v in os.environ.items() if k not in ('PYTHONPATH', 'VIRTUAL_ENV')}
    e.update(HERMES_HOME=str(home), HF_HOME=str(hf), PATH=(str(stubdir) + os.pathsep if path_stub else '') + '/usr/bin:/bin')
    if machine is not None:
        e['BETTER_VOICE_SETUP_MACHINE'] = json.dumps(machine)
    else:
        e.pop('BETTER_VOICE_SETUP_MACHINE', None)
    return e


def run(*args, machine=None, path_stub=True):
    r = subprocess.run([sys.executable, '-I', str(SETUP), *args], capture_output=True, text=True, env=env(machine, path_stub), timeout=120)
    return r.returncode, r.stdout + r.stderr


M6 = {'os': 'darwin', 'arch': 'arm64', 'macos': 27, 'ram_gb': 32.0}
M8 = {'os': 'darwin', 'arch': 'arm64', 'macos': 15, 'ram_gb': 8.0}
M13 = {'os': 'darwin', 'arch': 'arm64', 'macos': 13, 'ram_gb': 16.0}
INTEL = {'os': 'darwin', 'arch': 'x86_64', 'macos': 14, 'ram_gb': 16.0}
LINUX = {'os': 'linux', 'arch': 'x86_64', 'ram_gb': 32.0, 'nvidia': False}
LINUX_NV = {'os': 'linux', 'arch': 'x86_64', 'ram_gb': 32.0, 'nvidia': True}
WIN = {'os': 'windows', 'arch': 'x86_64', 'ram_gb': 16.0}
WIN_ARM = {'os': 'windows', 'arch': 'arm64', 'ram_gb': 16.0}

# --- the "What setup picks" table, per machine ---------------------------------------------------------------------
cases = [
    ('Apple Silicon 32 GB', M6, 'final=mlx-whisper:large-v3-turbo', 'preview=sherpa-fastconformer:80ms', 'GPU'),
    ('Apple Silicon 8 GB', M8, 'final=mlx-whisper:large-v3-turbo-q4', 'preview=sherpa-fastconformer:80ms', '4-bit'),
    ('Apple Silicon macOS 13', M13, 'final=faster-whisper:large-v3-turbo', 'preview=sherpa-fastconformer:80ms', 'needs macOS 14+'),
    ('Linux CPU', LINUX, 'final=faster-whisper:large-v3-turbo', 'preview=sherpa-fastconformer:80ms', 'on the CPU'),
    ('Linux NVIDIA', LINUX_NV, 'final=faster-whisper:large-v3-turbo', 'preview=sherpa-fastconformer:80ms', 'NVIDIA GPU'),
    ('Windows x64', WIN, 'final=faster-whisper:large-v3-turbo', 'preview=sherpa-fastconformer:80ms', 'on the CPU'),
]
for name, m, fin, prev, why in cases:
    reset()
    rc, out = run('--dry-run', '--language', 'en', machine=m)
    check(f'dry-run {name}: picks {fin}, {prev}', rc == 0 and fin in out and prev in out and why in out, out)
    check(f'dry-run {name}: nothing written to Hermes', writes() == [], writes())
    check(f'dry-run {name}: no runtime dir created', not (home / 'better-voice').exists() and not any(hf.iterdir()))
    check(f'dry-run {name}: says it is a dry run', 'DRY RUN' in out and 'would run `hermes plugins enable better-voice`' in out, out)

reset()
rc, out = run('--dry-run', '--language', 'en', machine=LINUX)
check('faster-whisper final adds the Hermes local-Whisper step', 'hermes tools post-setup faster_whisper' in out, out)
rc, out = run('--dry-run', '--language', 'en', machine=M6)
check('mlx final: no faster-whisper install step', 'post-setup' not in out, out)
check('measured vs estimated is stated', 'measured on an M6' in out, out)
rc, out = run('--dry-run', '--language', 'en', machine=LINUX_NV)
check('NVIDIA speed is marked as an estimate', 'estimate' in out, out)

for name, m in (('Intel Mac', INTEL), ('Windows on ARM', WIN_ARM)):
    reset()
    rc, out = run('--dry-run', '--language', 'en', machine=m)
    check(f'{name}: dry-run explains there is no final engine and leaves Hermes alone',
          rc == 0 and "can't install faster-whisper" in out and 'plugins enable' not in out and writes() == [], out)

# --- language ----------------------------------------------------------------------------------------------------
reset()
rc, out = run('--dry-run', '--language', 'de', machine=M6)
check('--language de: no live preview, says why', 'preview=none' in out and 'English-only' in out, out)
check('--language de: stt.streaming false, stt.language step planned',
      'set stt.streaming to false' in out and 'hermes config set stt.language de' in out, out)
check('--language de: still nothing written', writes() == [])
reset(language='en')
rc, out = run('--dry-run', '--language', 'en', machine=M6)
check('stt.language already en: not re-set', 'set stt.language to en: already so' in out, out)
(home / 'config.yaml').write_text('stt:\n  language: fr\n')
reset()
rc, out = run('--dry-run', machine=M6)
check('reads stt.language from config.yaml', 'Language: fr' in out and 'preview=none' in out, out)
(home / 'config.yaml').unlink()
rc, out = run('--dry-run', machine=M6)
check('no language: tells you how to set it', 'not set' in out and '--language en' in out, out)

# --- already set up: idempotent --------------------------------------------------------------------------------
reset(provider='better_voice', streaming='true', plugin='enabled', language='en')
rc, out = run('--dry-run', '--language', 'en', machine=M6)
hermes_part = out.split('\nHermes:')[-1].split('\nNext:')[0]
check('already set up: every Hermes step "already so"',
      hermes_part.count('already so') == 4 and 'would run' not in hermes_part, out)  # language, plugin, provider, streaming
reset(provider='openai')
rc, out = run('--dry-run', '--language', 'en', machine=M6)
check('changing stt.provider shows how to undo it', "was 'openai'; to undo: hermes config set stt.provider openai" in out, out)

# --- flags ---------------------------------------------------------------------------------------------------------
reset()
rc, out = run('--dry-run', '--engines-only', '--language', 'en', machine=M6)
check('--engines-only: no Hermes section, no reads of plugin state', 'Hermes:' not in out and calls() == [], (out, calls()))
rc, out = run('--all', '--engines-only', machine=M6)
check('--all with --engines-only is refused', rc != 0 and 'contradict' in out, out)
reset()
rc, out = run('--language', 'en', machine=M6)
check('fake machine without --dry-run is refused before doing anything',
      rc != 0 and 'dry-run only' in out and writes() == [] and not (home / 'better-voice').exists(), out)
rc, out = run('--dry-run', '--language', '???', machine=M6)
check('bad --language is refused', rc != 0, out)
rc, out = run('--dry-run', '--preview', 'moonshine', '--final', 'faster-whisper:small.en', '--language', 'en', machine=LINUX)
check('explicit engines still work in the plan', 'preview=moonshine:small' in out and 'final=faster-whisper:small.en' in out, out)
rc, out = run('--dry-run', '--final', 'mlx-whisper', machine=LINUX)
check('an engine this machine cannot run is refused', rc != 0 and 'does not run on this machine' in out, out)

# --- no hermes on PATH ---------------------------------------------------------------------------------------------
reset()
rc, out = run('--dry-run', '--language', 'en', machine=M6, path_stub=False)
check('no hermes: prints the commands to run yourself', rc == 0 and 'not on PATH' in out
      and 'hermes plugins enable better-voice' in out and 'hermes config set stt.provider better_voice' in out
      and 'hermes config set stt.streaming true' in out and calls() == [], out)
check('dry-run prints the Desktop next step (same vs. other computer)',
      'Same computer as Hermes' in out and 'another computer' in out and 'Install from Git' in out, out)

# --- the real Hermes step (apply), against the stub only ----------------------------------------------------------
os.environ.update(HERMES_HOME=str(home), HF_HOME=str(hf), PATH=str(stubdir) + os.pathsep + '/usr/bin:/bin')
spec = importlib.util.spec_from_file_location('bv_setup', SETUP)
su = importlib.util.module_from_spec(spec)
spec.loader.exec_module(su)
reset(provider='local')
pv, fi = ('sherpa-fastconformer', '80ms'), ('mlx-whisper', 'large-v3-turbo')
steps = su.hermes_steps(M6, pv, fi, 'en')
failed = su.apply_hermes_steps(steps)
check('apply: enables the plugin and sets provider/streaming/language', failed == [] and sorted(map(tuple, writes())) == sorted([
    ('config', 'set', 'stt.language', 'en'), ('plugins', 'enable', 'better-voice'),
    ('config', 'set', 'stt.provider', 'better_voice'), ('config', 'set', 'stt.streaming', 'true')]), writes())
log.write_text('')
steps2 = su.hermes_steps(M6, pv, fi, 'en')
su.apply_hermes_steps(steps2)
check('apply again: idempotent (nothing re-run)', writes() == [] and all(s['state'] == 'done' for s in steps2), (writes(), steps2))
reset()
steps3 = su.hermes_steps(LINUX, pv, ('faster-whisper', 'large-v3-turbo'), None)
su.apply_hermes_steps(steps3)
check('apply on Linux: installs Hermes\'s faster-whisper first', writes()[:1] == [['tools', 'post-setup', 'faster_whisper']], writes())
reset()
check('Intel Mac: no Hermes steps that would switch the provider',
      [s['state'] for s in su.hermes_steps(INTEL, pv, ('faster-whisper', 'large-v3-turbo'))] == ['blocked'])
if sys.platform == 'darwin':
    check('real detection on a Mac: no NVIDIA probe, nvidia False', su.detect_machine().get('nvidia') is False)
check('the fake-machine env var never leaks into this test process', 'BETTER_VOICE_SETUP_MACHINE' not in os.environ)

print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
