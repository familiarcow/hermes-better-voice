#!/usr/bin/env python3
"""Better Voice setup. Run it yourself; the plugin never downloads anything on its own.

    python3 setup_runtime.py                       # ONE STEP: pick + install this machine's engines, enable the plugin,
                                                   #   point Hermes's speech-to-text at it, print the Desktop next step
    python3 setup_runtime.py --dry-run             # the same plan, printed; nothing is downloaded or changed
    python3 setup_runtime.py --engines-only        # engines only; don't touch Hermes's plugin list or config
    python3 setup_runtime.py --language de         # set stt.language first (engines are then picked for it)
    python3 setup_runtime.py --list                # every engine/model: supported here? installed? size? licence
    python3 setup_runtime.py --check               # verify what is installed (sha256 + a 1 s smoke decode); no downloads
    python3 setup_runtime.py --preview sherpa-fastconformer --final mlx-whisper:large-v3-turbo   # explicit pair
    python3 setup_runtime.py --add final=faster-whisper:small.en     # install an extra engine, keep the profile
    python3 setup_runtime.py --live small|medium|none                # (older flag) Moonshine preview size, or none
    python3 setup_runtime.py --final large-v3-turbo|small.en|base.en # (older flag) a faster-whisper model

What it does (all under $HERMES_HOME, default ~/.hermes; the runtime dir is better-voice/, or live-whisper/ on
installs from before the rename). On Windows, Hermes's folder is %LOCALAPPDATA%\\hermes: set HERMES_HOME to it first
(see docs/SETUP.md):
  - each engine gets its own virtualenv in the runtime dir (venv = Moonshine, venv-sherpa, venv-mlx) with exact
    package pins from backends.py;
  - model files are downloaded once and checked against the sha256 pinned in backends.py (archives are unpacked
    with path checks). Files already in your Hugging Face cache are reused when their sha256 matches;
  - faster-whisper models go to the Hugging Face cache as before (faster-whisper itself lives in the Hermes env);
  - the chosen engines are recorded in backends.json, which the plugin's `auto` setting reads;
  - unless --engines-only: `hermes plugins enable better-voice`, `hermes config set stt.provider better_voice` and
    `stt.streaming` (true with a live preview), each only if it isn't already so. Needs `hermes` on PATH; without it
    those steps are skipped and printed for you to run.
Needs internet for downloads only. Re-running is safe; verified files are reused and settings already right are left.
"""
import argparse
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
def _hermes_home():
    """$HERMES_HOME, else the Hermes folder this plugin is installed in (<home>/plugins/better-voice — right on Windows,
    where Hermes uses %LOCALAPPDATA%\\hermes), else ~/.hermes."""
    if os.environ.get('HERMES_HOME'):
        return Path(os.environ['HERMES_HOME'])
    if HERE.parent.name == 'plugins' and (HERE.parent.parent / 'config.yaml').exists():
        return HERE.parent.parent
    return Path.home() / '.hermes'


HOME = _hermes_home()
_spec = importlib.util.spec_from_file_location('_better_voice_backends', HERE / 'backends.py')
bk = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bk)
RT = bk.runtime_dir(HOME)  # better-voice/, or a pre-rename live-whisper/ install (an empty better-voice/run/ does not count)

HUB_PIN = 'huggingface_hub>=0.24,<2'
MIN_PY = (3, 10)
UA = 'better-voice-setup'
OLD_FINAL = list(bk.FINAL['faster-whisper']['models'])


# ---- stt.language (read-only) ------------------------------------------------------------------------------------
def read_stt_language(path=None):
    """stt.local.language or stt.language from $HERMES_HOME/config.yaml, normalised ('en-US' -> 'en'); '' if unset.
    Read-only. PyYAML if this Python has it, otherwise a small parser for the two keys (setup runs on any python3)."""
    p = Path(path) if path else HOME / 'config.yaml'
    try:
        text = p.read_text()
    except OSError:
        return ''
    try:
        import yaml
        stt = (yaml.safe_load(text) or {}).get('stt') or {}
        loc = stt.get('local') if isinstance(stt.get('local'), dict) else {}
        return bk.norm_language(loc.get('language') or stt.get('language'))
    except ImportError:
        pass
    except Exception:
        return ''
    found, block, child, sub_ind = {}, False, None, None
    for raw in text.splitlines():
        line = raw.split(' #')[0].rstrip()
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        ind = len(line) - len(line.lstrip())
        key, _, val = line.strip().partition(':')
        val = val.strip().strip('"\'')
        if ind == 0:
            block, child = key == 'stt', None
            continue
        if not block:
            continue
        if sub_ind is None or ind <= sub_ind:
            sub_ind, child = ind, key
            if key == 'language':
                found.setdefault('stt', val)
        elif child == 'local' and key == 'language':
            found['local'] = val
    return bk.norm_language(found.get('local') or found.get('stt'))


# ---- pythons and venvs ----------------------------------------------------------------------------------------
def _py_ver(exe):
    try:
        out = subprocess.run([str(exe), '-c', 'import sys;print(sys.version_info[0], sys.version_info[1])'],
                             capture_output=True, text=True, timeout=20).stdout.split()
        return int(out[0]), int(out[1])
    except Exception:
        return None


def _py_ok(exe):
    v = _py_ver(exe)
    return bool(v) and v >= MIN_PY


def find_python(prefer=None):
    """A Python for an engine venv: the engine's preferred versions first (via uv if present, then PATH), else any >= 3.10."""
    cands = []
    for v in prefer or []:
        if shutil.which('uv'):
            try:
                p = subprocess.run(['uv', 'python', 'find', v], capture_output=True, text=True, timeout=30).stdout.strip()
                if p:
                    cands.append(p)
            except Exception:
                pass
        cands.append(shutil.which(f'python{v}'))
    cands += [sys.executable] + [shutil.which(f'python3.{m}') for m in range(14, 9, -1)] + [shutil.which('python3')]
    for c in cands:
        if c and _py_ok(c):
            return c
    sys.exit('Setup needs Python 3.10 or newer for the engine virtualenvs, and none was found.\n'
             'Install one (for example `brew install python@3.12` or `uv python install 3.12`) and re-run.')


def run(*cmd):
    print('  $', ' '.join(str(c) for c in cmd))
    env = {k: v for k, v in os.environ.items() if k not in ('PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV')}  # keep the venv self-contained
    subprocess.run([str(c) for c in cmd], check=True, env=env)


def ensure_venv(e):
    """Create $RT/<venv> (if missing) and install the engine's pinned packages. Returns the venv python."""
    RT.mkdir(parents=True, exist_ok=True)
    py = bk.venv_python(RT, e['venv'])
    if py.exists() and not _py_ok(py):
        print(f'The existing {e["venv"]} uses a Python that is too old; recreating it...')
        shutil.rmtree(RT / e['venv'])
    if not py.exists():
        print(f'Creating {RT / e["venv"]} ...')
        run(find_python(e.get('python')), '-m', 'venv', RT / e['venv'])
    pip = [py, '-m', 'pip', 'install', '--quiet', '--disable-pip-version-check']
    if e.get('packages'):
        print('Installing', ' '.join(e['packages']))
        run(*pip, *e['packages'])
    if e.get('no_deps'):
        print('Installing (no dependencies)', ' '.join(e['no_deps']))
        run(*pip, '--no-deps', *e['no_deps'])
    return py


# ---- verified downloads ---------------------------------------------------------------------------------------
def sha256_file(p, chunk=1 << 22):
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        while True:
            b = f.read(chunk)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def download(url, dest, sha, size=None):
    """Stream url to dest, verifying sha256 (and size). Never leaves an unverified file at dest."""
    dest = Path(dest)
    part = dest.with_name(dest.name + '.part')
    print(f'  downloading {url}' + (f' ({size / 1e6:.0f} MB)' if size else ''))
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    h, n, last = hashlib.sha256(), 0, time.monotonic()
    with urllib.request.urlopen(req, timeout=60) as r, open(part, 'wb') as f:
        total = size or int(r.headers.get('Content-Length') or 0)
        while True:
            b = r.read(1 << 20)
            if not b:
                break
            f.write(b)
            h.update(b)
            n += len(b)
            if time.monotonic() - last > 3 and total:
                last = time.monotonic()
                print(f'    {n / 1e6:.0f} / {total / 1e6:.0f} MB')
    if h.hexdigest() != sha or (size and n != size):
        part.unlink()
        raise RuntimeError(f'checksum mismatch for {url}: got sha256 {h.hexdigest()} ({n} bytes), expected {sha}')
    os.replace(part, dest)


def _hf_cache_file(repo, rev, name):
    hub = Path(os.environ.get('HF_HOME') or Path.home() / '.cache' / 'huggingface') / 'hub'
    p = hub / ('models--' + repo.replace('/', '--')) / 'snapshots' / rev / name
    return p if p.exists() else None


def _place(src, dest):
    """Hard-link (same disk, no extra space) or copy a verified file into the model dir."""
    tmp = Path(str(dest) + '.part')
    if tmp.exists():
        tmp.unlink()
    try:
        os.link(os.path.realpath(src), tmp)
    except OSError:
        shutil.copyfile(src, tmp)
    os.replace(tmp, dest)


def fetch_hf(name, model, m):
    d = bk.model_dir(RT, 'final' if name in bk.FINAL else 'preview', name, model)
    d.mkdir(parents=True, exist_ok=True)
    try:
        (d / bk.VERIFIED).unlink()  # re-verified below
    except OSError:
        pass
    for fn, (sha, size) in m['files'].items():
        dest = d / fn
        if dest.is_file() and dest.stat().st_size == size and sha256_file(dest) == sha:
            print(f'  {fn}: already present (sha256 ok)')
            continue
        cached = _hf_cache_file(m['repo'], m['revision'], fn)
        if cached and os.path.getsize(cached) == size and sha256_file(cached) == sha:
            print(f'  {fn}: reusing the verified copy in your Hugging Face cache')
            _place(cached, dest)
            continue
        download(f'https://huggingface.co/{m["repo"]}/resolve/{m["revision"]}/{fn}', dest, sha, size)
    (d / bk.VERIFIED).write_text(json.dumps({'source': f'{m["repo"]}@{m["revision"]}', 'at': int(time.time())}))
    return d


def _safe_member(t, top, fn):
    """The tar member <top>/<fn>, only if it is a plain file with a safe relative path."""
    want = f'{top}/{fn}'
    for mem in t.getmembers():
        if mem.name.lstrip('./') == want:
            p = Path(mem.name)
            if p.is_absolute() or '..' in p.parts or not mem.isfile():
                raise RuntimeError(f'unsafe archive member {mem.name!r}')
            return mem
    raise RuntimeError(f'{want} missing from the archive')


def fetch_archive(name, model, m):
    d = bk.model_dir(RT, 'preview' if name in bk.PREVIEW else 'final', name, model)
    d.mkdir(parents=True, exist_ok=True)
    ok = all((d / fn).is_file() and (d / fn).stat().st_size == sz and sha256_file(d / fn) == sha
             for fn, (sha, sz) in m['files'].items())
    if not ok:
        with tempfile.TemporaryDirectory(prefix='better-voice-dl-') as tmp:
            arc = Path(tmp) / m['url'].rsplit('/', 1)[-1]
            download(m['url'], arc, m['sha256'], m.get('archive_size'))
            print(f'  unpacking {arc.name}')
            with tarfile.open(arc) as t:
                for fn, (sha, sz) in m['files'].items():
                    mem = _safe_member(t, m['top'], fn)
                    src = t.extractfile(mem)
                    part = d / (fn + '.part')
                    with open(part, 'wb') as f:
                        shutil.copyfileobj(src, f)
                    if part.stat().st_size != sz or sha256_file(part) != sha:
                        part.unlink()
                        raise RuntimeError(f'{fn}: checksum mismatch after unpacking')
                    os.replace(part, d / fn)
    else:
        print('  model files already present (sha256 ok)')
    (d / bk.VERIFIED).write_text(json.dumps({'source': m['url'], 'archive_sha256': m['sha256'], 'at': int(time.time())}))
    return d


# ---- per-engine installers ------------------------------------------------------------------------------------
def setup_moonshine(arch):
    e = bk.PREVIEW['moonshine']
    py = ensure_venv(e)
    link = RT / 'worker.py'
    if link.exists() or link.is_symlink():
        link.unlink()
    link.symlink_to(HERE / 'worker.py')  # follows plugin updates
    print(f'Downloading the Moonshine {arch} streaming model...')
    code = ('import sys,pathlib,moonshine_voice as m;'
            'a={"small":m.ModelArch.SMALL_STREAMING,"medium":m.ModelArch.MEDIUM_STREAMING}[sys.argv[2]];'
            'print(m.get_model_for_language("en",a,cache_root=pathlib.Path(sys.argv[1]))[0])')
    run(py, '-I', '-c', code, RT / 'models', arch)


def have_final(repo):
    hub = Path(os.environ.get('HF_HOME') or Path.home() / '.cache' / 'huggingface') / 'hub'
    snaps = hub / ('models--' + repo.replace('/', '--')) / 'snapshots'
    return snaps.is_dir() and any((s / 'model.bin').exists() for s in snaps.iterdir())


def setup_faster_whisper(name):
    repo = bk.FINAL['faster-whisper']['models'][name]['repo']
    if have_final(repo):
        print(f'faster-whisper model {name} already present.')
        return
    print(f'Downloading faster-whisper model {name} ({repo})...')
    tmp = HOME / 'better-voice-setup-venv'
    py = bk.venv_python(HOME, 'better-voice-setup-venv')  # Scripts\python.exe on Windows
    try:
        if not py.exists():
            run(find_python(), '-m', 'venv', tmp)
        run(py, '-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', HUB_PIN)
        run(py, '-I', '-c', 'import sys;from huggingface_hub import snapshot_download as s;s(sys.argv[1])', repo)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def install(kind, name, model):
    e = bk.entry(kind, name)
    print(f'\n== {kind}: {name} ({model}) ==')
    if name == 'moonshine':
        setup_moonshine(model)
    elif name == 'faster-whisper':
        setup_faster_whisper(model)
    else:
        ensure_venv(e)
        m = e['models'][model]
        if m['source'] == 'hf':
            fetch_hf(name, model, m)
        elif m['source'] == 'archive':
            fetch_archive(name, model, m)
    record_install(kind, name, model)


# ---- manifest ---------------------------------------------------------------------------------------------------
def _pip_versions(e):
    py = bk.venv_python(RT, e.get('venv', ''))
    if e.get('in_process') or not py.exists():
        return {}
    try:
        out = subprocess.run([str(py), '-m', 'pip', 'list', '--format=json', '--disable-pip-version-check'],
                             capture_output=True, text=True, timeout=60).stdout
        norm = lambda n: n.lower().replace('_', '-')  # noqa: E731
        want = {norm(p.split('==')[0]) for p in e.get('packages', []) + e.get('no_deps', [])}
        return {norm(d['name']): d['version'] for d in json.loads(out) if norm(d['name']) in want}
    except Exception:
        return {}


def write_manifest(d):
    RT.mkdir(parents=True, exist_ok=True)
    p = RT / bk.MANIFEST
    tmp = p.with_suffix('.tmp')
    tmp.write_text(json.dumps(d, indent=2) + '\n')
    os.replace(tmp, p)


def record_install(kind, name, model):
    d = bk.read_manifest(RT)
    inst = d.setdefault('installed', {})
    e = bk.entry(kind, name)
    cur = inst.get(name) or {}
    models = sorted(set(cur.get('models', [])) | {model})
    inst[name] = {'kind': kind, 'models': models, 'venv': e.get('venv'), 'packages': _pip_versions(e),
                  'at': int(time.time())}
    d['detected'] = bk.detect()
    write_manifest(d)


def record_profile(preview, final, language=''):
    """Save setup's engine pick where Settings reads it (profile in backends.json; Settings is canonical, so setup
    never writes stt.better_voice.* config keys). The other Settings choices in the profile are kept."""
    d = bk.read_manifest(RT)
    d['version'] = 1
    prof = d.get('profile') if isinstance(d.get('profile'), dict) else {}
    prof.update(preview={'backend': preview[0], 'model': preview[1]}, final={'backend': final[0], 'model': final[1]})
    d['profile'] = prof
    d['language'] = language or None   # stt.language at setup time; the engine uses it when config has none
    d['detected'] = bk.detect()
    write_manifest(d)


# ---- --list / --check ---------------------------------------------------------------------------------------------
def list_engines():
    mach = bk.detect()
    print(f'machine: {mach}\nruntime dir: {RT}\n')
    for kind, reg in (('preview', bk.PREVIEW), ('final', bk.FINAL)):
        for name, e in reg.items():
            sup = bk.supported(e, mach)
            for model, m in e['models'].items():
                inst = bk.installed(RT, kind, name, model) if not e.get('in_process') else bk.model_installed(RT, kind, name, model)
                print(f'  {kind:<7} {name:<22} {model:<20} {"supported" if sup else "not supported":<14} '
                      f'{"installed" if inst else "-":<10} {m.get("size", 0) / 1e9:5.2f} GB  {e.get("licence", "")}')
    prof = bk.read_manifest(RT).get('profile')
    print(f'\nprofile (auto): {json.dumps(prof) if prof else "none recorded (auto = Moonshine + faster-whisper, as before)"}')


def _silence_wav():
    fd, p = tempfile.mkstemp(suffix='.wav')
    os.close(fd)
    with wave.open(p, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(b'\0\0' * 16000)
    return p


def smoke_final(name, model, language='en'):
    e = bk.FINAL[name]
    py, d = bk.venv_python(RT, e['venv']), bk.model_dir(RT, 'final', name, model)
    t0 = time.monotonic()
    p = subprocess.Popen([str(py), '-I', str(HERE / e['worker']), str(d)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, text=True, env=dict(os.environ, HF_HUB_OFFLINE='1'))
    wav = _silence_wav()
    try:
        ready = json.loads(p.stdout.readline() or '{}')
        if ready.get('t') != 'ready':
            return f'FAIL (start: {ready.get("msg", "no ready")})'
        t1 = time.monotonic()
        p.stdin.write(json.dumps({'id': 1, 'wav': wav, 'language': language or 'en'}) + '\n')
        p.stdin.flush()
        while True:
            msg = json.loads(p.stdout.readline() or '{"t":"eof"}')
            if msg.get('t') == 'result':
                return f'ok (start {t1 - t0:.2f}s incl. warm-up, 1 s decode {msg.get("decode_s")}s)'
            if msg.get('t') in ('error', 'eof'):
                return f'FAIL ({msg.get("msg", "worker exited")})'
    finally:
        os.unlink(wav)
        p.kill()


def smoke_preview(name, model):
    import struct
    e = bk.PREVIEW[name]
    py = bk.venv_python(RT, e['venv'])
    if name == 'moonshine':
        cmd = [str(py), '-I', str(RT / 'worker.py'), str(RT / 'models'), model]
    else:
        cmd = [str(py), '-I', str(HERE / e['worker']), str(bk.model_dir(RT, 'preview', name, model))]
    t0 = time.monotonic()
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        ready = json.loads(p.stdout.readline() or b'{}')
        if ready.get('t') != 'ready':
            return f'FAIL (start: {ready.get("msg", "no ready")})'
        t1 = time.monotonic()
        for kind, payload in ((b'B', b''), (b'A', b'\0\0' * 16000), (b'E', b'')):
            p.stdin.write(kind + struct.pack('>I', len(payload)) + payload)
        p.stdin.flush()
        while True:
            msg = json.loads(p.stdout.readline() or b'{"t":"eof"}')
            if msg.get('t') == 'final':
                return f'ok (start {t1 - t0:.2f}s, 1 s of audio finalized)'
            if msg.get('t') in ('error', 'eof'):
                return f'FAIL ({msg.get("msg", "worker exited")})'
    finally:
        p.kill()


def verify_model(kind, name, model):
    m = bk.entry(kind, name)['models'][model]
    if m['source'] not in ('hf', 'archive'):
        return 'present' if bk.model_installed(RT, kind, name, model) else 'missing'
    d = bk.model_dir(RT, kind, name, model)
    bad = [fn for fn, (sha, sz) in m['files'].items()
           if not ((d / fn).is_file() and (d / fn).stat().st_size == sz and sha256_file(d / fn) == sha)]
    return 'sha256 ok' if not bad else f'BAD ({", ".join(bad)})'


def check(smoke=True):
    mach = bk.detect()
    man = bk.read_manifest(RT)
    lang = read_stt_language()
    print(f'runtime dir: {RT}\nmachine: {mach}')
    print(f'stt.language: {lang or "not set (Whisper detects the language on every take: slower; set it with hermes config set stt.language en)"}'
          + (f'; setup recorded {man["language"]!r}' if man.get('language') else ''))
    print(f'profile: {json.dumps(man.get("profile")) if man.get("profile") else "none (auto = Moonshine + faster-whisper)"}')
    ok = True
    for kind, reg in (('preview', bk.PREVIEW), ('final', bk.FINAL)):
        for name, e in reg.items():
            if e.get('in_process'):
                print(f'  {kind} {name}: runs inside Hermes (faster-whisper {"importable here" if importlib.util.find_spec("faster_whisper") else "not in this python; needed in the Hermes env"})')
                for model in e['models']:
                    print(f'    model {model:<20} {"present" if bk.model_installed(RT, kind, name, model) else "-"}')
                continue
            venv_ok = bk.runtime_ok(RT, kind, name)
            models = [mo for mo in e['models'] if bk.model_installed(RT, kind, name, mo) or (venv_ok and (bk.model_dir(RT, kind, name, mo)).exists())]
            print(f'  {kind} {name}: venv {"ok" if venv_ok else "-"}{"" if bk.supported(e, mach) else " (not supported on this machine)"}')
            for model in models:
                v = verify_model(kind, name, model)
                line = f'    model {model:<20} {v}'
                if smoke and venv_ok and v in ('sha256 ok', 'present'):
                    r = smoke_final(name, model, lang) if kind == 'final' else smoke_preview(name, model)
                    line += f'; worker {r}'
                    ok &= r.startswith('ok')
                ok &= not v.startswith('BAD')
                print(line)
    print('\nall checks passed' if ok else '\nSOME CHECKS FAILED')
    return ok


# ---- one-step setup: why this pick, the Hermes side, the Desktop next step -----------------------------------------
PLUGIN = 'better-voice'
REPO = 'FamiliarCow/hermes-better-voice'
MACHINE_ENV = 'BETTER_VOICE_SETUP_MACHINE'   # tests: pretend to be another machine (JSON; only with --dry-run)


def detect_machine():
    """bk.detect() plus 'nvidia' (an NVIDIA GPU that nvidia-smi can see). MACHINE_ENV overrides it for --dry-run tests."""
    fake = os.environ.get(MACHINE_ENV)
    if fake:
        m = {'os': 'linux', 'arch': 'x86_64', 'macos': 0, 'ram_gb': 16.0, 'nvidia': False}
        m.update(json.loads(fake))
        return m
    m = bk.detect()
    m['nvidia'] = False
    if m['os'] in ('linux', 'windows') and shutil.which('nvidia-smi'):
        try:
            r = subprocess.run(['nvidia-smi', '-L'], capture_output=True, text=True, timeout=10)
            m['nvidia'] = r.returncode == 0 and 'GPU' in r.stdout
        except Exception:
            pass
    return m


def machine_label(m):
    if m['os'] == 'darwin':
        chip = 'Apple Silicon' if m['arch'] == 'arm64' else 'Intel'
        return f'{chip} Mac, macOS {m["macos"] or "?"}, {m["ram_gb"]:g} GB RAM'
    gpu = ', NVIDIA GPU' if m.get('nvidia') else ', no NVIDIA GPU'
    return f'{m["os"].capitalize()} {m["arch"]}, {m["ram_gb"]:g} GB RAM{gpu}'


def hermes_ships_faster_whisper(m):
    """Hermes's local-STT extra (faster-whisper) has no wheels for Intel Macs or Windows on ARM (its pyproject gates them off)."""
    return not ((m['os'] == 'darwin' and m['arch'] == 'x86_64') or (m['os'] == 'windows' and m['arch'] == 'arm64'))


def explain(m, lang, preview, final):
    """Plain-language reasons for this pick, with honest speeds (measured on an M6 Mac mini unless it says estimate)."""
    out = []
    fin, model = final
    if fin == 'mlx-whisper':
        out.append('Final text: Whisper large-v3-turbo on the Mac\'s GPU (mlx-whisper). About 0.3-0.4 s after you stop '
                   'for takes up to ~12 s, ~1 s at 35 s (measured on an M6; older chips are slower).')
        if model == 'large-v3-turbo-q4':
            out.append(f'This Mac has {m["ram_gb"]:g} GB of RAM, so setup picks the 4-bit model (0.46 GB instead of '
                       '1.6 GB, about 1.1 GB of memory in use instead of 2.2 GB). Same speed; its accuracy was only '
                       'checked on a few clips. For full accuracy: --final mlx-whisper:large-v3-turbo.')
    elif fin == 'faster-whisper':
        if m['os'] == 'darwin' and m['arch'] == 'arm64':
            out.append(f'Final text: faster-whisper on the CPU, because the GPU engine (mlx-whisper) needs macOS 14+ '
                       f'and this Mac has macOS {m["macos"]}. About 4 s per take (measured on an M6 CPU). Update '
                       'macOS and re-run setup for ~0.3 s.')
        elif m.get('nvidia'):
            out.append('Final text: Whisper large-v3-turbo with faster-whisper on your NVIDIA GPU (Hermes uses CUDA '
                       'automatically when it can; stt.local.device cuda forces it). About 0.2-0.6 s per take on a '
                       'recent card (estimate, not measured).')
        else:
            out.append('Final text: Whisper large-v3-turbo with faster-whisper on the CPU. About 4 s per take on a '
                       'fast CPU (measured on an M6), more on older or laptop CPUs (estimate). Faster options: '
                       '--final faster-whisper:small.en (English only, less accurate).')
    if preview[0] == 'sherpa-fastconformer':
        out.append('Live preview: sherpa-onnx FastConformer. Words appear about 0.3-0.4 s after you say them, '
                   'lowercase without punctuation, using about half a CPU core (measured on an M6). English only.')
    elif preview[0] == 'moonshine':
        out.append('Live preview: Moonshine. Punctuated, about 0.5-0.6 s behind you, about one CPU core (measured on an M6). English only.')
    elif lang and lang != 'en':
        out.append(f'No live preview: your language is {lang!r} and every preview engine is English-only. '
                   'You still get the accurate final text in your language.')
    else:
        out.append('No live preview (you chose none): text appears when you stop.')
    return out


def _hermes_exe():
    return shutil.which('hermes')


def _hermes(*args, timeout=120):
    """Run a read-only hermes CLI query; (returncode, stdout), or (None, '') if it can't run."""
    exe = _hermes_exe()
    if not exe:
        return None, ''
    try:
        r = subprocess.run([exe, *args], capture_output=True, text=True, timeout=timeout)
        return r.returncode, r.stdout
    except Exception:
        return None, ''


def hermes_get(key):
    rc, out = _hermes('config', 'get', key)
    return out.strip() if rc == 0 else None


def plugin_enabled():
    """True / False, or None when Hermes can't say (no CLI, error, or the plugin isn't installed in Hermes)."""
    rc, out = _hermes('plugins', 'list', '--json')
    if rc != 0:
        return None
    try:
        rows = json.loads(out)
    except ValueError:
        return None
    for r in rows if isinstance(rows, list) else []:
        if isinstance(r, dict) and r.get('name') == PLUGIN:
            return r.get('status') == 'enabled'
    return None


def hermes_steps(m, preview, final, language=None):
    """The Hermes-side changes as [{'what', 'cmd', 'state': 'done'|'todo'|'blocked', 'note'}]. Reads only."""
    steps, have = [], bool(_hermes_exe())
    if language:
        cur = bk.norm_language(hermes_get('stt.language')) if have else None
        steps.append({'what': f'set stt.language to {language}', 'cmd': ['config', 'set', 'stt.language', language],
                      'state': 'done' if cur == language else 'todo', 'note': ''})
    if final[0] == 'faster-whisper' and not hermes_ships_faster_whisper(m):
        steps.append({'what': 'final engine', 'cmd': None, 'state': 'blocked',
                      'note': 'Hermes can\'t install faster-whisper on this machine (no Intel-Mac / Windows-on-ARM '
                              'wheels), and the GPU engine needs Apple Silicon. Better Voice has no final engine here '
                              'yet, so setup leaves Hermes\'s speech-to-text as it is. docs/SETUP.md in the plugin '
                              'folder lists what to use instead.'})
        return steps
    if final[0] == 'faster-whisper':
        steps.append({'what': 'faster-whisper in Hermes\'s own Python (Hermes\'s local Whisper extra)',
                      'cmd': ['tools', 'post-setup', 'faster_whisper'], 'state': 'todo',
                      'note': 'installs it if missing; a no-op when it is already there'})
    en = plugin_enabled() if have else None
    steps.append({'what': f'enable the {PLUGIN} plugin', 'cmd': ['plugins', 'enable', PLUGIN],
                  'state': 'done' if en else 'todo', 'note': ''})
    want = {'stt.provider': 'better_voice', 'stt.streaming': 'false' if preview[0] == 'none' else 'true'}
    for key, val in want.items():
        cur = hermes_get(key) if have else None
        same = cur is not None and cur.strip().strip('"\'').lower() == val
        note = (f'was {cur!r}; to undo: hermes config set {key} {cur}'
                if key == 'stt.provider' and cur and not same else '')
        steps.append({'what': f'set {key} to {val}', 'cmd': ['config', 'set', key, val],
                      'state': 'done' if same else 'todo', 'note': note})
    return steps


def print_hermes_steps(steps, dry):
    have = bool(_hermes_exe())
    print('\nHermes:' if have else '\nHermes: the `hermes` command is not on PATH, so setup can\'t change Hermes for '
          'you. Run these yourself (on the computer Hermes runs on):')
    for s in steps:
        cmd = 'hermes ' + ' '.join(s['cmd']) if s['cmd'] else ''
        if s['state'] == 'blocked':
            print(f'  ! {s["note"]}')
        elif s['state'] == 'done':
            print(f'  - {s["what"]}: already so')
        elif not have:
            print(f'    {cmd}')
        else:
            print(f'  - {s["what"]}: {"would run" if dry else "running"} `{cmd}`' + (f' ({s["note"]})' if s['note'] else ''))


def apply_hermes_steps(steps):
    """Run the 'todo' steps with the hermes CLI (output shown). Returns the commands that failed."""
    exe, failed = _hermes_exe(), []
    if not exe:
        return []
    for s in steps:
        if s['state'] != 'todo' or not s['cmd']:
            continue
        try:
            rc = subprocess.run([exe, *s['cmd']], timeout=1800).returncode
        except Exception as ex:
            print(f'  {ex}')
            rc = 1
        if rc != 0:
            failed.append('hermes ' + ' '.join(s['cmd']))
    return failed


def desktop_next_steps():
    return ('\nNext: the Desktop half (where you use Hermes Desktop)\n'
            '  - Same computer as Hermes: open Hermes Desktop > Capabilities > Plugins, click Rescan, turn on\n'
            '    Better Voice, then Cmd+K (Ctrl+K on Windows/Linux) > "Reload desktop plugins".\n'
            '  - Hermes Desktop on another computer: there, Capabilities > Plugins > Install from Git >\n'
            f'    {REPO}, with Desktop checked. Nothing else to install on that computer.\n'
            '  Then hold Space in the composer and talk. Settings > Plugins > Better Voice > Engines shows what is in use.')


# ---- CLI --------------------------------------------------------------------------------------------------------
def parse_choice(kind, s):
    """'name[:model]' -> (name, model); also the older forms: --live small|medium|none, --final <faster-whisper model>."""
    reg = bk.PREVIEW if kind == 'preview' else bk.FINAL
    if s == 'none' and kind == 'preview':
        return ('none', None)
    if kind == 'preview' and s in bk.PREVIEW['moonshine']['models']:
        return ('moonshine', s)
    if kind == 'final' and s in OLD_FINAL:
        return ('faster-whisper', s)
    name, _, model = s.partition(':')
    if name not in reg:
        sys.exit(f'unknown {kind} engine {name!r}; choose from: {", ".join(reg)}' + (', none' if kind == 'preview' else ''))
    model = model or reg[name]['default_model']
    if model not in reg[name]['models']:
        sys.exit(f'unknown model {model!r} for {name}; choose from: {", ".join(reg[name]["models"])}')
    return (name, model)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--preview', help='live preview engine[:model], or none (default: auto for this machine)')
    ap.add_argument('--final', help='final engine[:model] (default: auto). A bare faster-whisper model name still works.')
    ap.add_argument('--live', choices=['small', 'medium', 'none'], help='older flag: Moonshine preview size, or none')
    ap.add_argument('--add', action='append', default=[], metavar='KIND=ENGINE[:MODEL]',
                    help='install an extra engine without changing the profile (repeatable)')
    ap.add_argument('--list', action='store_true')
    ap.add_argument('--check', action='store_true')
    ap.add_argument('--no-smoke', action='store_true', help='with --check: skip starting the workers')
    ap.add_argument('--dry-run', action='store_true', help='print the plan (engines, downloads, Hermes changes); change nothing')
    ap.add_argument('--engines-only', action='store_true',
                    help="install engines only; don't enable the plugin or set stt.provider / stt.streaming")
    ap.add_argument('--all', action='store_true', help='the default: engines + plugin + Hermes speech-to-text settings')
    ap.add_argument('--language', metavar='CODE', help='set stt.language (en, de, fr...) first; engines are picked for it')
    a = ap.parse_args()
    if a.list:
        return list_engines()
    if a.check:
        sys.exit(0 if check(smoke=not a.no_smoke) else 1)
    if a.all and a.engines_only:
        sys.exit('--all and --engines-only contradict each other; pick one.')
    if os.environ.get(MACHINE_ENV) and not a.dry_run:
        sys.exit(f'{MACHINE_ENV} is for --dry-run only.')
    if a.add and a.dry_run:
        sys.exit('--add has no dry run; see --list for sizes.')
    mach = detect_machine()
    try:
        if a.add:
            for spec in a.add:
                kind, _, val = spec.partition('=')
                if kind not in ('preview', 'final') or not val:
                    sys.exit(f'--add wants preview=ENGINE[:MODEL] or final=ENGINE[:MODEL], got {spec!r}')
                name, model = parse_choice(kind, val)
                if name != 'none':
                    install(kind, name, model)
            if not (a.preview or a.final or a.live):
                print('\nDone. Your engine choice is unchanged; pick the new engine in Settings > Plugins > Better Voice > '
                      'Engines to use it.')
                return
        set_lang = bk.norm_language(a.language) if a.language else ''
        if a.language and not (set_lang.isalpha() and 2 <= len(set_lang) <= 3):
            sys.exit(f'--language wants a language code like en or de, got {a.language!r}')
        lang = set_lang or read_stt_language()
        auto = bk.pick(mach, lang)
        preview = parse_choice('preview', a.live or a.preview) if (a.live or a.preview) else auto['preview']
        final = parse_choice('final', a.final) if a.final else auto['final']
        for kind, (name, model) in (('preview', preview), ('final', final)):
            if name != 'none' and not bk.supported(bk.entry(kind, name), mach):
                sys.exit(f'{name} does not run on this machine ({machine_label(mach)}). See --list.')
            if name != 'none' and not bk.speaks(bk.entry(kind, name), lang):
                print(f'note: {name} only understands {", ".join(bk.entry(kind, name)["languages"])}, and stt.language is {lang!r}')

        print(('DRY RUN: nothing will be downloaded or changed.\n\n' if a.dry_run else '')
              + f'This computer: {machine_label(mach)}')
        if lang:
            print(f'Language: {lang} (every engine gets it; no per-take language detection)')
        else:
            print('Language: not set. Whisper then detects it on every take, which is slower (about +4 s per take on\n'
                  '  faster-whisper). Re-run with --language en (or your language) to set it.')
        print('\nWhat setup picks, and why:')
        for line in explain(mach, lang, preview, final):
            print('  - ' + line)
        print(f'  (profile: preview={preview[0]}{":" + preview[1] if preview[1] else ""}  final={final[0]}:{final[1]})')
        todo = [(k, n, mo) for k, (n, mo) in (('preview', preview), ('final', final)) if n != 'none']
        missing = [(k, n, mo) for k, n, mo in todo if not bk.installed(RT, k, n, mo)]
        print('\nEngines:')
        for k, n, mo in todo:
            size = bk.entry(k, n)['models'][mo].get('size', 0) / 1e9
            print(f'  - {k} {n}:{mo}: ' + ('already installed (re-checked, nothing re-downloaded)'
                                         if (k, n, mo) not in missing else f'download ~{size:.2f} GB plus Python packages'))
        print(f'  into {RT}')
        if not missing:
            print('  Nothing to download.')

        steps = []
        if not a.engines_only:
            steps = hermes_steps(mach, preview, final, set_lang)
            print_hermes_steps(steps, a.dry_run)
        elif set_lang:
            print(f'\n--engines-only: stt.language is not written; setup records {set_lang!r} for Better Voice only.')
        no_final = final[0] == 'faster-whisper' and not hermes_ships_faster_whisper(mach)
        if no_final and a.engines_only:
            print('\n! Hermes can\'t install faster-whisper on this machine, so Better Voice would have no final engine here.')
        if a.dry_run:
            nothing = not missing and not any(s['state'] == 'todo' for s in steps)
            print(('\nAlready set up: a real run would only re-check the files.' if nothing else
                   '\nRun it without --dry-run to do this.') +('' if a.engines_only or no_final else '\n' + desktop_next_steps()))
            return
        if no_final:
            sys.exit('\nStopped before downloading anything: Better Voice has no final engine for this machine yet '
                     '(see above). Nothing was changed. docs/SETUP.md lists what to use instead.')

        print()
        for k, n, mo in todo:
            install(k, n, mo)
        record_profile(preview, final, lang)
    except (subprocess.CalledProcessError, OSError, RuntimeError) as ex:
        sys.exit(f'\nSetup step failed ({ex}). This usually means no internet or a blocked download. Fix that and re-run; finished steps are reused.')
    print('\nEngines done. Recorded in', RT / bk.MANIFEST)
    failed = apply_hermes_steps(steps) if steps else []
    if a.engines_only:
        print('Hermes was not changed (--engines-only). To use Better Voice:')
        print(f'  hermes plugins enable {PLUGIN}')
        print('  hermes config set stt.provider better_voice')
        print('  hermes config set stt.streaming', 'false' if preview[0] == 'none' else 'true')
    elif failed:
        print('\nThese Hermes steps failed; run them yourself:\n  ' + '\n  '.join(failed))
    elif _hermes_exe():
        print('\nHermes is set up. If Hermes printed a restart or reload hint above, do that once.')
    print(desktop_next_steps())
    print('\nCheck everything any time with: python3 ' + str(HERE / 'setup_runtime.py') + ' --check')


if __name__ == '__main__':
    main()
