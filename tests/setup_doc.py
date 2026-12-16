#!/usr/bin/env python3
"""docs/SETUP.md stays honest and in sync with setup_runtime.py. No network, no downloads, no Hermes changes.

    python3 tests/setup_doc.py
"""
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

P = Path(__file__).resolve().parent.parent
DOC = (P / 'docs' / 'SETUP.md').read_text()
README = (P / 'README.md').read_text()
SKILL = (P / 'skills' / 'better-voice-setup' / 'SKILL.md').read_text()
SETUP_SRC = (P / 'setup_runtime.py').read_text()
fails = 0


def check(name, ok, detail=''):
    global fails
    print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else f'\n     {str(detail)[:600]}'))
    fails += not ok


def anchor(title):
    """GitHub's heading anchor: lowercase, punctuation dropped, spaces -> '-'."""
    t = title.strip().lower()
    t = re.sub(r'[^\w\- ]', '', t)
    return t.replace(' ', '-')


heads = re.findall(r'^#{1,6} (.+)$', DOC, re.M)
anchors = {anchor(h) for h in heads}

# --- one section per kind of computer ------------------------------------------------------------------------
for h in ('Apple Silicon Mac', 'Intel Mac', 'Windows x64', 'Windows on ARM', 'Linux x64', 'Linux ARM',
          'Hermes on another computer', 'Memory: the shared engine and Unload when idle',
          'Switching chats while dictating'):
    check(f'SETUP.md has a section "{h}"', h in heads, heads)

# --- every in-page link points at a real heading; README / skill link the guide --------------------------------
bad = [a for a in re.findall(r'\]\(#([^)]+)\)', DOC) if a not in anchors]
check('SETUP.md: every #anchor link resolves', not bad, bad)
bad = [a for a in re.findall(r'\]\(docs/SETUP\.md#([^)]+)\)', README) if a not in anchors]
check('README: every docs/SETUP.md#anchor link resolves', not bad, bad)
check('README links docs/SETUP.md', '(docs/SETUP.md)' in README)
check('setup skill points at docs/SETUP.md', 'docs/SETUP.md' in SKILL)

# --- labels: every timing row says measured or estimate; untested platforms say so -----------------------------
table = [ln for ln in DOC.split('## At a glance', 1)[1].split('\n## ', 1)[0].splitlines() if ln.startswith('| [')]
check('at-a-glance table has 9 rows', len(table) == 9, table)
for ln in table:
    timed = re.search(r'\d s', ln)
    check(f'timing is labelled: {ln[:40]}', not timed or 'measured' in ln or 'estimate' in ln, ln)
    if any(k in ln for k in ('Windows', 'Linux')) and 'none in Better Voice' not in ln:
        check(f'not tested is said: {ln[:40]}', 'untested' in ln, ln)

# --- every setup flag the guide names exists -----------------------------------------------------------------
flags = {f for ln in DOC.splitlines() if 'pip install' not in ln for f in re.findall(r'(--[a-z][a-z-]+)', ln)}
missing = [f for f in flags if f"'{f}'" not in SETUP_SRC]
check('SETUP.md only names setup flags that exist', not missing, missing)

# --- engine/model names the guide uses are real --------------------------------------------------------------
spec = importlib.util.spec_from_file_location('bk', P / 'backends.py')
bk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bk)
for name, model in re.findall(r'--(?:final|preview) ([a-z-]+):([\w.-]+)', DOC):
    reg = bk.FINAL if name in bk.FINAL else bk.PREVIEW
    check(f'{name}:{model} exists in backends.py', name in reg and model in reg[name]['models'])

# --- what the guide quotes from setup is what setup prints (dry runs on faked machines) ------------------------
def dry(machine):
    env = dict(os.environ, BETTER_VOICE_SETUP_MACHINE=json.dumps(machine), HERMES_HOME=tempfile.mkdtemp(prefix='bvdoc-'),
               HF_HOME=tempfile.mkdtemp(prefix='bvdoc-hf-'), PATH='/usr/bin:/bin')   # no `hermes`: nothing can change
    r = subprocess.run([sys.executable, '-I', str(P / 'setup_runtime.py'), '--dry-run', '--language', 'en'],
                       capture_output=True, text=True, env=env, timeout=60)
    return r.returncode, r.stdout + r.stderr


QUOTE = "Hermes can't install faster-whisper on this machine"
check('SETUP.md quotes the no-engine message', f'"{QUOTE}"' in DOC)
for name, m in (('Intel Mac', {'os': 'darwin', 'arch': 'x86_64', 'macos': 14}),
                ('Windows on ARM', {'os': 'windows', 'arch': 'arm64'})):
    rc, out = dry(m)
    check(f'{name}: setup prints the quoted message and points at docs/SETUP.md',
          rc == 0 and QUOTE in out and 'docs/SETUP.md' in out, out)
for name, m, fin in (('Linux ARM', {'os': 'linux', 'arch': 'arm64'}, 'final=faster-whisper:large-v3-turbo'),
                     ('Windows x64', {'os': 'windows', 'arch': 'x86_64'}, 'final=faster-whisper:large-v3-turbo'),
                     ('Apple Silicon macOS 13', {'os': 'darwin', 'arch': 'arm64', 'macos': 13}, 'final=faster-whisper'),
                     ('Apple Silicon', {'os': 'darwin', 'arch': 'arm64', 'macos': 15, 'ram_gb': 32.0}, 'final=mlx-whisper')):
    rc, out = dry(m)
    check(f'{name}: setup picks what SETUP.md says ({fin} + sherpa preview)',
          rc == 0 and fin in out and 'preview=sherpa-fastconformer' in out, out)
rc, out = dry({'os': 'darwin', 'arch': 'arm64', 'macos': 15, 'ram_gb': 32.0})
check('mlx 35 s figure matches the guide (~1 s)', '~1 s at 35 s' in out and '~1 s at 35 s' in DOC.replace('about 1 s at 35 s', '~1 s at 35 s'), out)
check('Desktop step names Ctrl+K for Windows/Linux', 'Ctrl+K' in out, out)

# --- the Windows notes match the code they describe -----------------------------------------------------------
check('Windows: shared engine is really off on non-POSIX (engine.py)',
      "os.name != 'posix'" in (P / 'engine.py').read_text())
check("Windows: setup's model-download helper uses the platform venv python (no download workaround in the docs)",
      "tmp / 'bin' / 'python'" not in SETUP_SRC and "bk.venv_python(HOME, 'better-voice-setup-venv')" in SETUP_SRC
      and 'snapshot_download' not in DOC)
check('setup finds the Hermes folder from where the plugin is installed (Windows %LOCALAPPDATA%\\hermes)',
      "HERE.parent.parent" in SETUP_SRC)

print('\nALL PASS' if not fails else f'\n{fails} FAILED')
sys.exit(1 if fails else 0)
