"""Better Voice engine registry: plain data shared by setup_runtime.py (installs) and engine.py (runtime).

Stdlib only, no I/O at import. Every engine is one entry: what it is, where it runs, how setup installs it (pinned
packages into its own venv under the runtime dir, sha256-pinned model files) and how the engine launches it.
The engine never downloads: it only uses what setup installed and recorded in $RT/backends.json.
"""
import json
import os
import platform
from pathlib import Path

MANIFEST = 'backends.json'
VERIFIED = '.verified'          # written into a model dir by setup after every file's sha256 matched

# ---- registry ------------------------------------------------------------------------------------------------
# platforms: {} = everywhere; keys: os (list), arch (list), macos_min (major version).
# models[*].source: 'hf' (files from a pinned Hugging Face revision) | 'archive' (one release tarball) |
#   'moonshine' (moonshine-voice's own downloader) | 'hf-cache' (faster-whisper's own cache layout).
# files: {name: (sha256, size)} of what must end up in the model dir.

PREVIEW = {
    'moonshine': {
        'label': 'Moonshine streaming (moonshine-voice)',
        'venv': 'venv',
        'packages': ['moonshine-voice==0.1.6', 'requests==2.34.2', 'tqdm==4.70.1', 'filelock==4.2.6'],
        'no_deps': [],
        'worker': 'worker.py',        # launched as $RT/worker.py (a symlink setup makes to the plugin's worker.py)
        'models': {
            'small': {'source': 'moonshine', 'size': 136_000_000},
            'medium': {'source': 'moonshine', 'size': 267_000_000},
        },
        'default_model': 'small',
        'languages': ['en'],
        'platforms': {},              # wheels: macOS 15+ arm64, Linux x64/arm64, Windows x64 (pip decides)
        'licence': 'MIT (code and English streaming models)',
    },
}

FINAL = {
    'faster-whisper': {
        'label': 'faster-whisper (CTranslate2), in the Hermes process',
        'in_process': True,           # runs in Hermes' own Python via vendor/local_stt.py; needs faster_whisper there
        'whisper': True,
        'prompt': True,
        'languages': 'all',
        'models': {
            'large-v3-turbo': {'source': 'hf-cache', 'repo': 'mobiuslabsgmbh/faster-whisper-large-v3-turbo', 'size': 1_620_000_000},
            'small.en': {'source': 'hf-cache', 'repo': 'Systran/faster-whisper-small.en', 'size': 490_000_000},
            'base.en': {'source': 'hf-cache', 'repo': 'Systran/faster-whisper-base.en', 'size': 145_000_000},
        },
        'default_model': 'large-v3-turbo',
        'platforms': {},
        'est': {'window_s': 4.0, 'load_s': 3.0},   # first-guess timings before this machine has measured any
        'licence': 'MIT / MIT',
    },
}

# auto-pick order when the manifest has no usable profile (first installed wins)
PREVIEW_AUTO_ORDER = ['moonshine']
FINAL_AUTO_ORDER = ['faster-whisper']


def entry(kind, name):
    return (PREVIEW if kind == 'preview' else FINAL).get(name)


# ---- machine detection -----------------------------------------------------------------------------------------
def _ram_bytes():
    try:
        if platform.system() == 'Darwin':
            import subprocess
            return int(subprocess.run(['sysctl', '-n', 'hw.memsize'], capture_output=True, text=True, timeout=5).stdout)
        if platform.system() == 'Linux':
            for line in open('/proc/meminfo'):
                if line.startswith('MemTotal:'):
                    return int(line.split()[1]) * 1024
        if platform.system() == 'Windows':
            import ctypes

            class MS(ctypes.Structure):
                _fields_ = [('l', ctypes.c_ulong), ('load', ctypes.c_ulong), ('total', ctypes.c_ulonglong),
                            ('avail', ctypes.c_ulonglong), ('a', ctypes.c_ulonglong), ('b', ctypes.c_ulonglong),
                            ('c', ctypes.c_ulonglong), ('d', ctypes.c_ulonglong), ('e', ctypes.c_ulonglong)]
            m = MS()
            m.l = ctypes.sizeof(MS)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
            return int(m.total)
    except Exception:
        pass
    return 0


def detect():
    osn = platform.system().lower()
    arch = platform.machine().lower()
    arch = {'aarch64': 'arm64', 'amd64': 'x86_64'}.get(arch, arch)
    macos = 0
    if osn == 'darwin':
        try:
            macos = int((platform.mac_ver()[0] or '0').split('.')[0])
        except ValueError:
            macos = 0
    return {'os': osn, 'arch': arch, 'macos': macos, 'ram_gb': round(_ram_bytes() / 2 ** 30, 1)}


def supported(e, machine):
    p = (e or {}).get('platforms') or {}
    if p.get('os') and machine['os'] not in p['os']:
        return False
    if p.get('arch') and machine['arch'] not in p['arch']:
        return False
    if p.get('macos_min') and machine['os'] == 'darwin' and machine['macos'] < p['macos_min']:
        return False
    return True


def pick(machine):
    """Setup's automatic profile for this machine: {'preview': (backend, model), 'final': (backend, model)}."""
    preview = next(((n, PREVIEW[n]['default_model']) for n in PREVIEW_AUTO_ORDER if supported(PREVIEW[n], machine)), ('none', None))
    final = ('faster-whisper', 'large-v3-turbo')
    for n in FINAL_AUTO_ORDER:
        e = FINAL[n]
        if supported(e, machine):
            model = e['default_model']
            if machine.get('ram_gb') and machine['ram_gb'] <= 8 and e.get('low_ram_model'):
                model = e['low_ram_model']
            final = (n, model)
            break
    return {'preview': preview, 'final': final}


# ---- runtime layout (what setup installs, where the engine looks) ----------------------------------------------
def venv_python(rt, venv):
    rt = Path(rt)
    return rt / venv / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')


def model_dir(rt, kind, name, model):
    e = entry(kind, name)
    m = e['models'][model]
    if m['source'] == 'moonshine':
        return Path(rt) / 'models' / 'download.moonshine.ai' / 'model' / f'{model}-streaming-en'
    return Path(rt) / 'models' / name / m.get('dir', model)


def model_installed(rt, kind, name, model):
    e = entry(kind, name)
    if not e or model not in e.get('models', {}):
        return False
    m = e['models'][model]
    if m['source'] == 'moonshine':
        d = model_dir(rt, kind, name, model)
        return d.is_dir() and any(d.rglob('encoder.ort'))
    if m['source'] == 'hf-cache':
        hub = Path(os.environ.get('HF_HOME') or Path.home() / '.cache' / 'huggingface') / 'hub'
        snaps = hub / ('models--' + m['repo'].replace('/', '--')) / 'snapshots'
        return snaps.is_dir() and any((s / 'model.bin').exists() for s in snaps.iterdir())
    d = model_dir(rt, kind, name, model)
    return (d / VERIFIED).is_file() and all((d / f).is_file() and (d / f).stat().st_size == sz
                                            for f, (_, sz) in m.get('files', {}).items())


def runtime_ok(rt, kind, name):
    """The engine's venv + worker script exist (models checked separately). In-process engines need no venv."""
    e = entry(kind, name)
    if not e:
        return False
    if e.get('in_process'):
        return True
    if not venv_python(rt, e['venv']).exists():
        return False
    if name == 'moonshine':
        return (Path(rt) / 'worker.py').exists()
    return True


def installed(rt, kind, name, model):
    return runtime_ok(rt, kind, name) and model_installed(rt, kind, name, model)


def read_manifest(rt):
    try:
        d = json.loads((Path(rt) / MANIFEST).read_text())
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}
