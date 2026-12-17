"""Settings → Engines → "Transcribe while recording" (Automatic / On / Off): stored as profile.transcribe_while_recording
in backends.json through POST /engines, read per take (no restart). Settings is canonical: config
stt.better_voice.transcribe_while_recording is only a default, used (and reported as from_config) while nothing is saved. Runs against a TEMP runtime dir with a fake "installed" set: never touches
the live backends.json, config.yaml, venvs or models, and decodes nothing.

Usage: hermes-venv-python -I stream_setting.py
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
    for key in ('preview_backend', 'preview_engine', 'preview_model', 'final_backend', 'final_engine', 'final_model',
                'transcribe_while_recording'):
        bv.pop(key, None)  # start from "auto" whatever the live config says
    d['stt'].pop('live_whisper', None)
    bv.update(CFG)
    return d


hc.load_config_readonly = _patched
spec = importlib.util.spec_from_file_location('_better_voice_engine', P / 'engine.py')
m = importlib.util.module_from_spec(spec); sys.modules['_better_voice_engine'] = m; spec.loader.exec_module(m)
RT = Path(tempfile.mkdtemp(prefix='bv-stream-setting-'))
m._rt = lambda: RT
m._ert = lambda: RT  # the engine install too (else a profile without one uses the root's: the live install)
m.Engine._reload_spool = lambda self: None
m._MACHINE = {'os': 'darwin', 'arch': 'arm64', 'macos': 27, 'ram_gb': 32.0}
m._fw_available = lambda: True
bk = m._backends()
INSTALLED = {('preview', 'sherpa-fastconformer', '80ms'), ('final', 'faster-whisper', 'large-v3-turbo'),
             ('final', 'mlx-whisper', 'large-v3-turbo')}
bk.installed = lambda rt, kind, name, model: (kind, name, model) in INSTALLED
ok = True


def check(name, cond, extra=''):
    global ok
    ok &= bool(cond)
    print('PASS' if cond else 'FAIL', name, extra)


(RT / 'backends.json').write_text(json.dumps({'version': 1, 'installed': {'x': 1},
                                              'profile': {'preview': {'backend': 'sherpa-fastconformer', 'model': '80ms'},
                                                          'final': {'backend': 'mlx-whisper', 'model': 'large-v3-turbo'}}}))
sys.modules['_better_voice_duck'] = types.SimpleNamespace(recover_in_background=lambda: None)
api_spec = importlib.util.spec_from_file_location('bv_api_stream', P / 'dashboard' / 'plugin_api.py')
api = importlib.util.module_from_spec(api_spec); api_spec.loader.exec_module(api)
from fastapi import FastAPI
from starlette.testclient import TestClient
app = FastAPI(); app.include_router(api.router, prefix='/api/plugins/better-voice')
c = TestClient(app); B = '/api/plugins/better-voice/engines'
eng = m.Engine.__new__(m.Engine)  # only create() is exercised: give it what create() touches
import threading
eng.lock, eng.takes, eng.turbo = threading.Lock(), {}, types.SimpleNamespace(prewarm=lambda: None, touch=lambda: None)
eng.pool = types.SimpleNamespace(acquire=lambda take: None)  # take start loads the preview: none here


def take_stream():
    t = eng.create(f't{len(eng.takes)}')
    return t.stream


st = c.get(B).json()['stream']
check('default: Automatic, on with mlx-whisper', st['saved'] == 'auto' and st['effective'] is True and st['auto'] is True
      and st['final_engine'] == 'mlx-whisper' and st['from_config'] == [] and st['config_ignored'] == [], st)
check('...and a new take streams', take_stream() is True)

c.post(B, json={'final': 'faster-whisper:large-v3-turbo'})
st = c.get(B).json()['stream']
check('Automatic with faster-whisper: off', st['saved'] == 'auto' and st['effective'] is False and st['auto'] is False, st)
check('...and a new take does not stream (no restart)', take_stream() is False)

r = c.post(B, json={'transcribe_while_recording': 'on'})
d = json.loads((RT / 'backends.json').read_text())
check('POST on: saved in the profile, engines and other keys kept', r.status_code == 200
      and d['profile']['transcribe_while_recording'] == 'on' and d['profile']['final']['backend'] == 'faster-whisper'
      and d['installed'] == {'x': 1}, d)
check('On wins over Automatic: streams with faster-whisper too', r.json()['stream']['effective'] is True and take_stream() is True)

c.post(B, json={'final': 'mlx-whisper:large-v3-turbo'})
check('engine change keeps the stream choice', json.loads((RT / 'backends.json').read_text())['profile']['transcribe_while_recording'] == 'on')
c.post(B, json={'transcribe_while_recording': 'off'})
check('Off: no streaming even with mlx-whisper', c.get(B).json()['stream']['effective'] is False and take_stream() is False)

before = (RT / 'backends.json').read_text()
for v in ('yes', True, 1, ''):
    r = c.post(B, json={'transcribe_while_recording': v})
    check(f'POST {v!r} -> 400', r.status_code == 400 and r.json().get('error') in ('bad_transcribe_while_recording', 'nothing_to_set'), r.json())
check('rejected POSTs change nothing', (RT / 'backends.json').read_text() == before)

CFG['transcribe_while_recording'] = True
st = c.get(B).json()['stream']
check('saved Off beats config true; the config line is reported as not used', st['effective'] is False and st['saved'] == 'off'
      and st['from_config'] == [] and st['config_ignored'] == ['transcribe_while_recording=true'], st)
check('...a new take does not stream', take_stream() is False)
d = json.loads((RT / 'backends.json').read_text())
del d['profile']['transcribe_while_recording']
(RT / 'backends.json').write_text(json.dumps(d))
st = c.get(B).json()['stream']
check('nothing saved: config true is the default in use (from_config)', st['effective'] is True and st['saved'] == 'auto'
      and st['from_config'] == ['transcribe_while_recording=true'] and st['config_ignored'] == [], st)
check('...a new take streams', take_stream() is True)
CFG['transcribe_while_recording'] = 'off'
st = c.get(B).json()['stream']
check('nothing saved: config "off" (string) applies (mlx would be Automatic on)', st['effective'] is False
      and st['from_config'] == ['transcribe_while_recording=false'], st)
r = c.post(B, json={'transcribe_while_recording': 'auto'})
st = r.json()['stream']
check('picking Automatic in Settings takes over at once (no restart)', st['effective'] is True and st['from_config'] == []
      and st['config_ignored'] == ['transcribe_while_recording=false'] and take_stream() is True, st)
d = json.loads((RT / 'backends.json').read_text())
del d['profile']['transcribe_while_recording']
(RT / 'backends.json').write_text(json.dumps(d))
CFG['transcribe_while_recording'] = 'maybe'
st = c.get(B).json()['stream']
check('unparseable config value is ignored (auto)', st['from_config'] == [] and st['effective'] is True, st)
CFG.clear()
st = c.get(B).json()['stream']
check('neither saved nor config: Automatic', st['saved'] == 'auto' and st['effective'] is True and st['from_config'] == [], st)

(RT / 'backends.json').unlink()
r = c.post(B, json={'transcribe_while_recording': 'on'})
d = json.loads((RT / 'backends.json').read_text())
check('first save of only this setting does not pin the engines', r.status_code == 200 and d['profile'] == {'transcribe_while_recording': 'on'}, d)
check('...and the engines resolve exactly as with no profile', m._final_chain()[0] == ('faster-whisper', 'large-v3-turbo'), m._final_chain())
(RT / 'backends.json').write_text(json.dumps({'profile': {'transcribe_while_recording': 'sideways'}}))
check('garbage saved value reads as nothing saved (Automatic)', m._stream_saved() is None and m._stream_state('')['saved'] == 'auto')
check('no stray temp files', sorted(x.name for x in RT.iterdir()) == ['backends.json'])

print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
