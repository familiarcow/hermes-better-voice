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
    'sherpa-fastconformer': {
        'label': 'sherpa-onnx NeMo FastConformer streaming transducer (CPU)',
        'venv': 'venv-sherpa',
        'python': ['3.12', '3.13', '3.14', '3.11', '3.10'],
        'packages': ['sherpa-onnx==2.0.4', 'sherpa-onnx-core==2.0.4', 'numpy==2.5.5'],
        'no_deps': [],
        'worker': 'workers/preview_sherpa.py',
        'models': {
            '80ms': {
                'source': 'archive', 'dir': '80ms-int8',
                'url': 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/'
                       'sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-80ms-int8.tar.bz2',
                'sha256': '7bd33a914e93370a1ba9c2066d9e841bdcad8613fa2a00537c1ae15d851a14d8',
                'archive_size': 102_813_625,
                'top': 'sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-80ms-int8',
                'size': 136_883_520,
                'files': {
                    'encoder.int8.onnx': ('8b982c67b45e3b735d3fee49a4fea525b3149b450ba437f4c8a933f4aa6744c0', 131_507_579),
                    'decoder.int8.onnx': ('76eec598da07c204747a859a723b99077ef0bbdc19ef4b3f51eb43275662475d', 3_955_863),
                    'joiner.int8.onnx': ('67f4291dc170fd06b3695a8511f5199fd5965ee3c77cfbd59afc10e145f173f2', 1_408_182),
                    'tokens.txt': ('618dc110fc2213886b52e063ff42329bbdf37a266ca7705184090fa5f39f3131', 11_896),
                },
            },
        },
        'default_model': '80ms',
        'languages': ['en'],
        'platforms': {},              # sherpa-onnx wheels: macOS (arm64 + x86_64), Linux, Windows
        'licence': 'Apache-2.0 (sherpa-onnx) / CC-BY-4.0 (NVIDIA model)',
    },
}

FINAL = {
    'faster-whisper': {
        'label': 'faster-whisper (CTranslate2), in the Hermes process',
        'in_process': True,           # runs in Hermes' own Python via vendor/local_stt.py; needs faster_whisper there
        'whisper': True,
        'vad': True,                  # Silero VAD drops silence before decoding (stt.local.vad, on by default)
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
    'mlx-whisper': {
        'label': 'Whisper on the Apple GPU (mlx-whisper)',
        'venv': 'venv-mlx',
        'python': ['3.12', '3.13', '3.11', '3.10'],   # numba/llvmlite lag new Pythons; 3.12 is what was benchmarked
        # mlx-whisper declares torch as a dependency but never imports it at runtime: install it --no-deps and pin
        # what it really imports (versions as benchmarked in the STT spike, 2026-12-15).
        'packages': ['mlx==0.32.5', 'mlx-metal==0.32.5', 'numpy==2.5.5', 'numba==0.68.1', 'llvmlite==0.50.0',
                     'scipy==1.18.1', 'tiktoken==0.14.0', 'regex==2026.12.10', 'requests==2.34.2', 'tqdm==4.70.2',
                     'more-itertools==11.2.1', 'huggingface-hub==2.7.0'],
        'no_deps': ['mlx-whisper==0.4.3'],
        'worker': 'workers/final_mlx_whisper.py',
        'whisper': True,
        'prompt': True,
        'languages': 'all',
        'models': {
            'large-v3-turbo': {
                'source': 'hf', 'repo': 'mlx-community/whisper-large-v3-turbo',
                'revision': 'a4aaeec0636e6fef84abdcbe3544cb2bf7e9f6fb', 'size': 1_613_977_880,
                'files': {
                    'config.json': ('b34fc29e4e11e0a25e812775dd67f4dd16fc2c8eb43d28ae25ff7d660ecb6379', 268),
                    'weights.safetensors': ('951ed3fc1203e6a62467abb2144a96ce7eafca8fa77e3704fdb8635ff3e7f8a6', 1_613_977_612),
                },
            },
            'large-v3-turbo-q4': {
                'source': 'hf', 'repo': 'mlx-community/whisper-large-v3-turbo-q4',
                'revision': '660c343bbf4e52ac257f0b7d952e5388e6f93bef', 'size': 463_665_005,
                'files': {
                    'config.json': ('538e24557b8f9bc504700add5e7bbe32087c2353001ff563e64772ad4398671a', 341),
                    'weights.npz': ('862bbc832b05f3f4ec19dd632b701d61a6d3f5c7906360a10d72a79870642a80', 463_664_664),
                },
            },
        },
        'default_model': 'large-v3-turbo',
        'low_ram_model': 'large-v3-turbo-q4',          # Apple Silicon with <= 8 GB
        'platforms': {'os': ['darwin'], 'arch': ['arm64'], 'macos_min': 14},
        'est': {'window_s': 0.27, 'rate': 0.0075, 'load_s': 3.0},  # fitted on an M6 (0.26 s at 1 s, 0.78 s at 35 s);
                                                                    # load = spawn + imports + model + warm-up
        'licence': 'MIT / MIT',
    },
}

# auto-pick order when the manifest has no usable profile (first installed + supported wins)
PREVIEW_AUTO_ORDER = ['sherpa-fastconformer', 'moonshine']
FINAL_AUTO_ORDER = ['mlx-whisper', 'faster-whisper']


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


def speaks(e, language):
    """The engine handles this language (None/'' = unknown: assume yes)."""
    langs = (e or {}).get('languages', 'all')
    return not language or langs == 'all' or language in langs


def norm_language(v):
    """'en', 'en-US', 'EN' -> 'en'; '', 'auto', non-strings -> ''."""
    if not isinstance(v, str):
        return ''
    v = v.strip().split('-')[0].split('_')[0].lower()
    return '' if v in ('', 'auto') else v


def pick(machine, language=None):
    """Setup's automatic profile for this machine (and stt.language, if set): {'preview': (backend, model),
    'final': (backend, model)}. Every preview engine is English-only, so another language gets no live preview."""
    language = norm_language(language)
    preview = next(((n, PREVIEW[n]['default_model']) for n in PREVIEW_AUTO_ORDER
                    if supported(PREVIEW[n], machine) and speaks(PREVIEW[n], language)), ('none', None))
    final = ('faster-whisper', 'large-v3-turbo')
    for n in FINAL_AUTO_ORDER:
        e = FINAL[n]
        if supported(e, machine) and speaks(e, language):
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


def engines_dir(home, root):
    """Where the engines (venvs + model weights) are: this profile's runtime dir if setup ran here, else the one under
    the Hermes root. Engines are code and public model files, not profile data, so every profile can use one install."""
    rt = runtime_dir(home)
    if not has_engines(rt):
        other = runtime_dir(root)
        if other != rt and has_engines(other):
            return other
    return rt


SHARED_RUN = 'run'              # runtime_dir(<Hermes root>)/run: the shared speech engine's socket dir (shared_engine.py)


def runtime_dir(home):
    """The runtime dir (venvs, models, spool) under a Hermes home: better-voice/, or the pre-rename live-whisper/ when
    that is all there is. A better-voice/ that holds only the shared engine's run/ dir does not count as an install."""
    home = Path(home)
    new, old = home / 'better-voice', home / 'live-whisper'
    if old.exists() and not has_runtime(new):
        return old
    return new


def has_runtime(d):
    try:
        return any(p.name != SHARED_RUN for p in Path(d).iterdir())
    except OSError:
        return False


def has_engines(rt):
    """Setup installed at least one engine here (registry install, or the pre-registry Moonshine venv)."""
    return bool(read_manifest(rt).get('installed')) or (Path(rt) / 'venv').is_dir()
