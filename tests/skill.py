"""The setup and helper skills are registered by register(), its name matches what plugin.js's Set up request asks for,
and the helper paths it names match the shipped files. Usage: hermes-venv-python -I tests/skill.py"""
import importlib.util, os, re, sys, types
from pathlib import Path

sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))
P = Path(__file__).resolve().parents[1]
ok = True
def check(name, cond, extra=''):
    global ok; ok &= bool(cond); print(('PASS' if cond else 'FAIL'), name, extra)

# provider import is heavy; stub it so only register()'s skill wiring runs
stub = types.ModuleType('_better_voice_provider')
class _Prov:
    def __init__(self, ctx): pass
    def close(self): pass
calls = []
class Ctx:
    def register_transcription_provider(self, p): pass
    def on_unload(self, f): pass
    def register_skill(self, name, path, description=''):
        calls.append((name, Path(path), description))
spec = importlib.util.spec_from_file_location('bv_init', P / '__init__.py')
init = importlib.util.module_from_spec(spec); spec.loader.exec_module(init)
real_sffl = importlib.util.spec_from_file_location
def fake_sffl(name, path, *a, **k):
    if name == '_better_voice_provider':
        s = real_sffl(name, path, *a, **k)
        s.loader = types.SimpleNamespace(exec_module=lambda m: setattr(m, 'LiveWhisperProvider', _Prov), create_module=lambda s: None)
        return s
    return real_sffl(name, path, *a, **k)
importlib.util.spec_from_file_location = fake_sffl
try:
    init.register(Ctx())
finally:
    importlib.util.spec_from_file_location = real_sffl
names = sorted(c[0] for c in calls)
check('register() registers both skills', names == ['better-voice-helper', 'better-voice-setup'] and all(c[1].exists() and c[2] for c in calls), calls)
for n in names:
    check(f'{n}: SKILL.md frontmatter name matches the folder',
          re.search(rf'^name: {n}$', (P / 'skills' / n / 'SKILL.md').read_text(), re.M) is not None)
md = (P / 'skills' / 'better-voice-helper' / 'SKILL.md').read_text()
setup_md = (P / 'skills' / 'better-voice-setup' / 'SKILL.md').read_text()
su = (P / 'setup_runtime.py').read_text()
check('setup skill only names setup flags that exist', all(f"'{f}'" in su for f in re.findall(r'(--[a-z][a-z-]+)', setup_md)
      if f not in ('--yes', '--help')), re.findall(r'(--[a-z][a-z-]+)', setup_md))
check('setup skill asks before downloading and covers both Desktop cases',
      'ask before downloading' in setup_md.lower() and 'Same computer' in setup_md and 'Different computer' in setup_md
      and 'Install from Git' in setup_md and '--dry-run' in setup_md)
js = (P / 'desktop' / 'plugin.js').read_text()
check('plugin.js Set up request names the qualified skill', 'better-voice:better-voice-helper' in js)
check('skill and plugin.js agree on the helper path', 'desktop-plugins/better-voice/helper/install.sh' in md
      and '~/.hermes/desktop-plugins/${PLUGIN_ID}/helper' in js and '${dir}/install.sh' in js and '${dir}/uninstall.sh' in js)
check('skill names the port the helper uses', '127.0.0.1:47821' in md and 'HELPER_PORT = 47821' in js and "port  => 47821" in (P / 'desktop/helper/bv-helper.pl').read_text())
v_pl = re.search(r"my \$VERSION = '([\d.]+)'", (P / 'desktop/helper/bv-helper.pl').read_text()).group(1)
v_js = re.search(r"const HELPER_VERSION = '([\d.]+)'", js).group(1)
check('helper version matches plugin.js HELPER_VERSION', v_pl == v_js, f'{v_pl} vs {v_js}')
# older Hermes without register_skill: register() must still work
class OldCtx:
    def register_transcription_provider(self, p): pass
    def on_unload(self, f): pass
o = OldCtx(); del calls[:]
importlib.util.spec_from_file_location = fake_sffl
try:
    init.register(o); survived = True
except Exception as ex:
    survived = False; print(ex)
finally:
    importlib.util.spec_from_file_location = real_sffl
check('register() works on a Hermes without register_skill', survived and not calls)
print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
