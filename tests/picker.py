"""Engine picker tests: GET/POST /api/plugins/better-voice/engines and that the engine follows the saved pick on the
next take (no restart). Runs against a TEMP runtime dir with a fake "installed" set: never touches the live
backends.json, config.yaml, venvs or models, and decodes nothing.

Usage: hermes-venv-python -I picker.py
"""
import json, os, sys, types, tempfile, importlib.util
from pathlib import Path
sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))
P = Path(__file__).resolve().parents[1]
import hermes_cli.config as hc
_orig = hc.load_config_readonly
CFG = {}


def _patched(*a, **k):
    d = json.loads(json.dumps(_orig(*a, **k)))
    bv = d.setdefault('stt', {}).setdefault('better_voice', {})
    for key in ('preview_backend', 'preview_engine', 'preview_model', 'final_backend', 'final_engine', 'final_model'):
        bv.pop(key, None)  # start from "auto" whatever the live config says
    bv.update(CFG)
    return d


hc.load_config_readonly = _patched
spec = importlib.util.spec_from_file_location('_better_voice_engine', P / 'engine.py')
m = importlib.util.module_from_spec(spec); sys.modules['_better_voice_engine'] = m; spec.loader.exec_module(m)
RT = Path(tempfile.mkdtemp(prefix='bv-picker-'))
m._rt = lambda: RT
m._ert = lambda: RT  # the engine install too (else a profile without one uses the root's: the live install)
m.Engine._reload_spool = lambda self: None
m._MACHINE = {'os': 'darwin', 'arch': 'arm64', 'macos': 27, 'ram_gb': 32.0}
m._fw_available = lambda: True
bk = m._backends()
INSTALLED = {('preview', 'moonshine', 'small'), ('preview', 'sherpa-fastconformer', '80ms'),
             ('final', 'faster-whisper', 'large-v3-turbo'), ('final', 'faster-whisper', 'small.en'),
             ('final', 'mlx-whisper', 'large-v3-turbo')}
bk.installed = lambda rt, kind, name, model: (kind, name, model) in INSTALLED
ok = True


def check(name, cond, extra=''):
    global ok
    ok &= bool(cond)
    print('PASS' if cond else 'FAIL', name, extra)


manifest = {'installed': {'mlx-whisper': {'kind': 'final', 'models': ['large-v3-turbo']}}, 'version': 1,
            'profile': {'preview': {'backend': 'sherpa-fastconformer', 'model': '80ms'},
                        'final': {'backend': 'mlx-whisper', 'model': 'large-v3-turbo'}}}
(RT / 'backends.json').write_text(json.dumps(manifest))

# routes, through FastAPI (the duck module is stubbed: nothing here may touch the volume)
sys.modules['_better_voice_duck'] = types.SimpleNamespace(recover_in_background=lambda: None)
api_spec = importlib.util.spec_from_file_location('bv_api_picker', P / 'dashboard' / 'plugin_api.py')
api = importlib.util.module_from_spec(api_spec); api_spec.loader.exec_module(api)
from fastapi import FastAPI
from starlette.testclient import TestClient
app = FastAPI(); app.include_router(api.router, prefix='/api/plugins/better-voice')
c = TestClient(app); B = '/api/plugins/better-voice/engines'

r = c.get(B).json()
f, p = r['kinds']['final'], r['kinds']['preview']
check('GET: recommendation for a 32 GB Apple Silicon Mac', f['recommended'] == 'mlx-whisper:large-v3-turbo' and p['recommended'] == 'sherpa-fastconformer:80ms', (f['recommended'], p['recommended']))
check('GET: saved + effective', f['saved'] == f['effective'] == 'mlx-whisper:large-v3-turbo' and p['effective'] == 'sherpa-fastconformer:80ms')
q4 = next(o for o in f['options'] if o['id'] == 'mlx-whisper:large-v3-turbo-q4')
check('GET: missing engine carries its setup command', not q4['installed'] and q4['command'].endswith('setup_runtime.py --add final=mlx-whisper:large-v3-turbo-q4'), q4['command'])
check('GET: installed engines have no command', all(not o['command'] for o in f['options'] if o['installed']))
check('GET: no config keys, no last take yet', not f['from_config'] and not p['from_config'] and not f['config_ignored'] and r['last'] == {})

r = c.post(B, json={'final': 'faster-whisper:small.en'})
d = json.loads((RT / 'backends.json').read_text())
check('POST final: 200 + saved to the profile', r.status_code == 200 and d['profile']['final'] == {'backend': 'faster-whisper', 'model': 'small.en'}, r.json().get('kinds', {}).get('final', {}).get('saved'))
check('POST keeps the rest of the manifest', d['installed'] == manifest['installed'] and d['profile']['preview']['backend'] == 'sherpa-fastconformer')
check('next take routes to it (no restart), with its model', m._final_chain() == [('faster-whisper', 'small.en')], m._final_chain())
check('GET reflects it', c.get(B).json()['kinds']['final']['effective'] == 'faster-whisper:small.en')

c.post(B, json={'final': 'mlx-whisper'})
check('engine without model = its default model', m._final_chain()[0] == ('mlx-whisper', 'large-v3-turbo'), m._final_chain())
check('mlx keeps faster-whisper as the fallback', m._final_chain()[1][0] == 'faster-whisper')

c.post(B, json={'preview': 'moonshine:small'})
check('preview switch applies to the next take', m._preview_choice() == ('moonshine', 'small'), m._preview_choice())
c.post(B, json={'preview': 'none'})
check('preview Off', m._preview_choice() == ('none', None) and c.get(B).json()['kinds']['preview']['saved'] == 'none')

before = (RT / 'backends.json').read_text()
for body, code in (({'final': 'mlx-whisper:large-v3-turbo-q4'}, 'final_not_installed'), ({'final': 'nope'}, 'unknown_final_engine'),
                   ({'final': 'mlx-whisper:tiny'}, 'unknown_final_model'), ({'preview': 5}, 'bad_preview'),
                   ({}, 'nothing_to_set'), ({'final': 'none'}, 'unknown_final_engine')):
    r = c.post(B, json=body)
    check(f'POST {body} -> 400 {code}', r.status_code == 400 and r.json().get('error') == code, r.json())
check('rejected POSTs change nothing', (RT / 'backends.json').read_text() == before)

m._MACHINE = {'os': 'linux', 'arch': 'x86_64', 'macos': 0, 'ram_gb': 16.0}
r = c.post(B, json={'final': 'mlx-whisper:large-v3-turbo'})
check('unsupported on this machine -> 400', r.status_code == 400 and r.json()['error'] == 'final_not_supported', r.json())
g = c.get(B).json()['kinds']['final']
check('Linux: recommendation = faster-whisper, no mlx command', g['recommended'] == 'faster-whisper:large-v3-turbo' and
      not next(o for o in g['options'] if o['id'] == 'mlx-whisper:large-v3-turbo-q4')['command'])
m._MACHINE = {'os': 'darwin', 'arch': 'arm64', 'macos': 27, 'ram_gb': 32.0}

CFG.update(final_backend='faster-whisper', preview_model='medium')
g = c.get(B).json()['kinds']
check('saved picks beat config keys; the keys are reported as not used', g['final']['from_config'] == [] and g['preview']['from_config'] == []
      and g['final']['config_ignored'] == ['final_backend=faster-whisper'] and g['preview']['config_ignored'] == ['preview_model=medium'], (g['final'], g['preview']['config_ignored']))
check('...and the saved picks are what runs', g['final']['effective'] == g['final']['saved'] == 'mlx-whisper:large-v3-turbo'
      and g['preview']['effective'] == 'none' and m._final_chain()[0] == ('mlx-whisper', 'large-v3-turbo'))
d = json.loads((RT / 'backends.json').read_text())
saved_prof = d['profile']
d['profile'] = {}
(RT / 'backends.json').write_text(json.dumps(d))
CFG['preview_model'] = 'none'  # (Moonshine medium is not in the fake install set: 'none' shows the key deciding)
g = c.get(B).json()['kinds']
check('nothing saved: config keys are the defaults in use (from_config)', g['final']['from_config'] == ['final_backend=faster-whisper']
      and g['preview']['from_config'] == ['preview_model=none'] and not g['final']['config_ignored'], (g['final']['from_config'], g['preview']['from_config']))
check('...and they decide what runs', m._final_chain()[0] == ('faster-whisper', 'large-v3-turbo') and m._preview_choice() == ('none', None)
      and g['final']['effective'] == 'faster-whisper:large-v3-turbo', (m._final_chain(), m._preview_choice()))
r = c.post(B, json={'final': 'mlx-whisper:large-v3-turbo'})
d = json.loads((RT / 'backends.json').read_text())
check('picking final in Settings takes over at once; the config preview default is not frozen into the profile',
      m._final_chain()[0] == ('mlx-whisper', 'large-v3-turbo') and 'preview' not in d['profile']
      and m._preview_choice() == ('none', None) and r.json()['kinds']['final']['config_ignored'] == ['final_backend=faster-whisper'], d['profile'])
CFG.clear()
check('neither saved nor config (preview): auto (Moonshine small, the pre-registry default)', m._preview_choice() == ('moonshine', 'small'), m._preview_choice())
d['profile'] = saved_prof
(RT / 'backends.json').write_text(json.dumps(d))

# no manifest yet: the first save pins the other side to what is in use now
(RT / 'backends.json').unlink()
r = c.post(B, json={'final': 'faster-whisper:large-v3-turbo'})
d = json.loads((RT / 'backends.json').read_text())
check('first save creates the manifest with both sides', r.status_code == 200 and d['profile']['final']['backend'] == 'faster-whisper' and d['profile']['preview'] == {'backend': 'moonshine', 'model': 'small'}, d.get('profile'))
(RT / 'backends.json').write_text('{not json')
r = c.post(B, json={'final': 'mlx-whisper'})
check('unreadable manifest is never overwritten', r.status_code == 400 and r.json()['error'] == 'manifest_unreadable' and (RT / 'backends.json').read_text() == '{not json')

# last take: what the engine reports after a dictation
t = types.SimpleNamespace(wall=1.0, preview_engine='sherpa-fastconformer:80ms', source='turbo', engine='faster-whisper',
                          engine_model='large-v3-turbo', route=[('mlx-whisper', 'large-v3-turbo'), ('faster-whisper', 'large-v3-turbo')], error='')
m._note_last(t)
last = c.get(B).json()['last']
check('last take: engines + fallback flag', last['preview'] == 'sherpa-fastconformer:80ms' and last['final'] == 'faster-whisper:large-v3-turbo' and last['fallback'] is True, last)
check('no stray temp files', sorted(x.name for x in RT.iterdir()) == ['backends.json'], sorted(x.name for x in RT.iterdir()))

print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
