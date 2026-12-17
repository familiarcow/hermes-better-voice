"""stt.language plumbing: setup reads it (read-only) and records it; every engine gets a language instead of detecting it.

Usage: hermes-venv-python -I language.py      (pure logic: no workers, no audio, nothing written outside a temp dir)
"""
import importlib.util, json, os, sys, tempfile
from pathlib import Path

sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))
P = Path(__file__).resolve().parents[1]
import hermes_cli.config as hc
STT = {}
hc.load_config_readonly = lambda *a, **k: {'stt': json.loads(json.dumps(STT))}
spec = importlib.util.spec_from_file_location('_better_voice_engine', P / 'engine.py')
m = importlib.util.module_from_spec(spec); sys.modules['_better_voice_engine'] = m; spec.loader.exec_module(m)
sys.argv = [sys.argv[0]]
spec = importlib.util.spec_from_file_location('_bv_setup', P / 'setup_runtime.py')
setup = importlib.util.module_from_spec(spec); spec.loader.exec_module(setup)
bk = m._backends()
TMP = Path(tempfile.mkdtemp(prefix='bv-lang-'))
ok = True


def check(name, cond, extra=''):
    global ok
    ok &= bool(cond)
    print('PASS' if cond else 'FAIL', name, extra)


def yaml_lang(text, force_fallback=False):
    p = TMP / 'config.yaml'
    p.write_text(text)
    if force_fallback:
        saved = sys.modules.get('yaml')
        sys.modules['yaml'] = None   # makes `import yaml` raise ImportError
        try:
            return setup.read_stt_language(p)
        finally:
            if saved is None:
                sys.modules.pop('yaml', None)
            else:
                sys.modules['yaml'] = saved
    return setup.read_stt_language(p)


# ---- setup reads stt.language (PyYAML if present, else the small parser: both must agree) ----
cases = [
    ('stt:\n  enabled: true\n  local:\n    model: large-v3-turbo\n  language: en\n', 'en'),
    ('stt:\n  local:\n    language: de-DE\n  language: en\n', 'de'),            # stt.local.language wins, normalised
    ('stt:\n  language: "fr"   # comment\nother:\n  language: en\n', 'fr'),
    ('stt:\n  openai:\n    language: es\n  provider: x\n', ''),                   # another provider's key is not ours
    ('stt:\n  language: auto\n', ''),
    ('model: x\n', ''),
]
for text, want in cases:
    got = yaml_lang(text, force_fallback=True)
    check(f'setup parser: {want or "unset"!r}', got == want, f'got {got!r}')
    if importlib.util.find_spec('yaml'):
        got = yaml_lang(text)
        check(f'setup via PyYAML: {want or "unset"!r}', got == want, f'got {got!r}')
check('setup: missing config -> unset', setup.read_stt_language(TMP / 'nope.yaml') == '')

# ---- setup's auto pick honours the language ----
mac = {'os': 'darwin', 'arch': 'arm64', 'macos': 15, 'ram_gb': 32}
check('pick en: sherpa preview + mlx final', bk.pick(mac, 'en') == {'preview': ('sherpa-fastconformer', '80ms'), 'final': ('mlx-whisper', 'large-v3-turbo')})
check('pick de: no live preview (all preview engines are English-only), Whisper final', bk.pick(mac, 'de') == {'preview': ('none', None), 'final': ('mlx-whisper', 'large-v3-turbo')})
check('pick unset: unchanged', bk.pick(mac) == bk.pick(mac, 'en'))
check('norm_language', [bk.norm_language(v) for v in ('en-US', 'EN', 'pt_BR', 'auto', '', None, 3)] == ['en', 'en', 'pt', '', '', '', ''])

# ---- record_profile writes the language into the manifest ----
setup.RT = TMP
setup.record_profile(('none', None), ('mlx-whisper', 'large-v3-turbo'), 'de')
check('manifest records language', json.loads((TMP / 'backends.json').read_text()).get('language') == 'de')

# ---- the engine: config language > setup's recorded language ----
m._rt = lambda: TMP
m._ert = lambda: TMP  # the engine install too (never the live one)
STT.clear(); STT.update(language='en')
check('engine: config language wins', m._stt_language() == 'en')
STT.clear()
check('engine: no config language -> the one setup recorded', m._stt_language() == 'de')
STT.update(language='auto')
check('engine: language "auto" counts as unset', m._stt_language() == 'de')
STT.clear(); STT.update(provider='better_voice', local={'model': 'large-v3-turbo'})


class T:
    language, prompt = None, None


cfg = m.Turbo.settings_for(object.__new__(m.Turbo), T())
check('engine: settings_for passes the recorded language to every engine', cfg.get('language') == 'de', str(cfg.get('language')))
STT.update(language='fr')
cfg = m.Turbo.settings_for(object.__new__(m.Turbo), T())
check('engine: settings_for prefers config', cfg.get('language') == 'fr')
t = T(); t.language = 'it'
check('engine: a per-take language wins over both', m.Turbo.settings_for(object.__new__(m.Turbo), t).get('language') == 'it')

# ---- the live preview: English-only engines are skipped for another language (auto); an explicit pick is honoured ----
real_installed = bk.installed
bk.installed = lambda rt, kind, name, model: True
(TMP / 'backends.json').write_text(json.dumps({'language': 'de', 'profile': {'preview': {'backend': 'sherpa-fastconformer', 'model': '80ms'}}}))
STT.clear()
check('preview auto + de: none', m._preview_choice() == ('none', None), str(m._preview_choice()))
STT.update(language='en')
check('preview auto + en: the profile engine', m._preview_choice() == ('sherpa-fastconformer', '80ms'))
STT.clear(); STT.update(language='de', better_voice={'preview_backend': 'moonshine'})
check('preview: the saved Settings pick beats config preview_backend (still skipped for de: English-only)',
      m._preview_choice() == ('none', None), str(m._preview_choice()))
(TMP / 'backends.json').write_text(json.dumps({'language': 'de'}))
check('preview explicit moonshine (config, nothing saved) + de: honoured', m._preview_choice()[0] == 'moonshine')
(TMP / 'backends.json').write_text(json.dumps({'language': 'de', 'profile': {'preview': {'backend': 'sherpa-fastconformer', 'model': '80ms'}}}))
bk.installed = real_installed
print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
