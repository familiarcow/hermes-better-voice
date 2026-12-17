"""Engine-registry tests: routing, the subprocess final worker, fallback, timeout kill/respawn, ETA per backend.

Usage: hermes-venv-python -I engines.py <16k mono wav>
Needs setup_runtime.py to have installed the engines it exercises (it skips, loudly, what is not installed).
The timing model goes to a temp eta.json; spool files it creates are removed.
"""
import json, os, sys, time, wave, uuid, shutil, subprocess, tempfile, importlib.util
from pathlib import Path
sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))
P = Path(__file__).resolve().parents[1]
import hermes_cli.config as hc
_orig = hc.load_config_readonly
CFG = {}


def _patched(*a, **k):
    d = json.loads(json.dumps(_orig(*a, **k)))
    bv = d.setdefault('stt', {}).setdefault('better_voice', {})
    for key, v in CFG.items():
        if v is None:
            bv.pop(key, None)
        else:
            bv[key] = v
    return d


hc.load_config_readonly = _patched
spec = importlib.util.spec_from_file_location('_better_voice_engine', P / 'engine.py')
m = importlib.util.module_from_spec(spec); sys.modules['_better_voice_engine'] = m; spec.loader.exec_module(m)
TMP = Path(tempfile.mkdtemp(prefix='bv-engines-'))
m.Turbo._eta_path = staticmethod(lambda: TMP / 'eta.json')
m.Engine._reload_spool = lambda self: None
bk = m._backends()
RT = m._rt()
pcm = wave.open(sys.argv[1]).readframes(10 ** 9)
RUN = uuid.uuid4().hex[:6]
ok = True


def check(name, cond, extra=''):
    global ok
    ok &= bool(cond)
    print('PASS' if cond else 'FAIL', name, extra)


def cfg(**kw):
    CFG.clear()
    CFG.update(kw)


have_mlx = bk.installed(RT, 'final', 'mlx-whisper', 'large-v3-turbo')
have_sherpa = bk.installed(RT, 'preview', 'sherpa-fastconformer', '80ms')
have_fw = m._fw_available()
print(f'runtime {RT}: mlx-whisper={have_mlx} sherpa-fastconformer={have_sherpa} faster-whisper(in-process)={have_fw}')

# ---- 1. registry is complete and self-consistent ----
for kind, reg in (('preview', bk.PREVIEW), ('final', bk.FINAL)):
    for name, e in reg.items():
        check(f'registry {kind}/{name}: default model listed', e['default_model'] in e['models'])
        if not e.get('in_process'):
            check(f'registry {kind}/{name}: worker script exists', (P / e['worker']).exists() if name != 'moonshine' else (P / 'worker.py').exists())
        for mo, spec_ in e['models'].items():
            if spec_['source'] in ('hf', 'archive'):
                good = all(len(sha) == 64 and sz > 0 for sha, sz in spec_['files'].values())
                if spec_['source'] == 'hf':
                    good &= len(spec_.get('revision', '')) == 40
                else:
                    good &= len(spec_.get('sha256', '')) == 64 and spec_['url'].startswith('https://')
                check(f'registry {name}:{mo}: pinned (sha256, size{", revision" if spec_["source"] == "hf" else ", archive sha256"})', good)
mac = {'os': 'darwin', 'arch': 'arm64', 'macos': 15, 'ram_gb': 32}
check('pick: Apple Silicon 32 GB -> sherpa + mlx turbo', bk.pick(mac) == {'preview': ('sherpa-fastconformer', '80ms'), 'final': ('mlx-whisper', 'large-v3-turbo')})
check('pick: Apple Silicon 8 GB -> q4', bk.pick(dict(mac, ram_gb=8))['final'] == ('mlx-whisper', 'large-v3-turbo-q4'))
check('pick: macOS 13 -> no MLX', bk.pick(dict(mac, macos=13))['final'][0] == 'faster-whisper')
check('pick: Linux x86 -> sherpa + faster-whisper', bk.pick({'os': 'linux', 'arch': 'x86_64', 'macos': 0, 'ram_gb': 16}) ==
      {'preview': ('sherpa-fastconformer', '80ms'), 'final': ('faster-whisper', 'large-v3-turbo')})

# ---- 2. resolution ----
real_manifest = bk.read_manifest
cfg()
bk.read_manifest = lambda rt: {}
check('no manifest, no keys -> faster-whisper (pre-registry behaviour)', m._final_chain()[:1] == [('faster-whisper', 'large-v3-turbo')], m._final_chain())
check('no manifest, no keys -> Moonshine small preview', m._preview_choice() == ('moonshine', 'small'), m._preview_choice())
bk.read_manifest = lambda rt: {'profile': {'preview': {'backend': 'sherpa-fastconformer', 'model': '80ms'},
                                           'final': {'backend': 'mlx-whisper', 'model': 'large-v3-turbo'}}}
if have_mlx:
    check('profile -> mlx-whisper first, faster-whisper fallback', m._final_chain() == [('mlx-whisper', 'large-v3-turbo')] + ([('faster-whisper', 'large-v3-turbo')] if have_fw else []), m._final_chain())
    cfg(final_backend='faster-whisper')
    check('the saved profile (Settings) beats final_backend=faster-whisper', m._final_chain()[0] == ('mlx-whisper', 'large-v3-turbo'))
    bk.read_manifest = lambda rt: {'profile': {'preview': {'backend': 'sherpa-fastconformer', 'model': '80ms'}}}
    check('final_backend=faster-whisper applies while Settings has no final pick', m._final_chain()[0] == ('faster-whisper', 'large-v3-turbo'))
    cfg(final_model='small.en')
    check('older final_model small.en (a faster-whisper model) -> faster-whisper', m._final_chain()[0] == ('faster-whisper', 'small.en'), m._final_chain())
    cfg(final_backend='mlx-whisper', final_model='large-v3-turbo-q4')
    q4 = bk.installed(RT, 'final', 'mlx-whisper', 'large-v3-turbo-q4')
    check('mlx q4 configured but not installed -> falls through' if not q4 else 'mlx q4 configured', m._final_chain()[0][0] == ('mlx-whisper' if q4 else 'faster-whisper'), m._final_chain())
    cfg(final_engine='mlx-whisper')
    check('final_engine (report spelling) accepted', m._final_chain()[0][0] == 'mlx-whisper')
if have_sherpa:
    cfg()
    check('profile -> sherpa preview', m._preview_choice() == ('sherpa-fastconformer', '80ms'))
    cfg(preview_model='medium')
    check('the saved preview (Settings) beats preview_model=medium', m._preview_choice() == ('sherpa-fastconformer', '80ms'))
    cfg()
bk.read_manifest = lambda rt: {}  # from here on nothing is saved in Settings: config keys are the defaults in use
if have_sherpa:
    cfg(preview_model='medium')
    check('older preview_model medium -> Moonshine medium', m._preview_choice() == ('moonshine', 'medium'))
    cfg(preview_backend='moonshine')
    check('preview_backend=moonshine', m._preview_choice() == ('moonshine', 'small'))
cfg(preview_model='none')
check('older preview_model none -> off', m._preview_choice() == ('none', None))
cfg(preview_backend='none')
check('preview_backend none -> off', m._preview_choice() == ('none', None))
cfg()

# ---- 3. decodes through the engine ----
e = m.Engine()


def take(data, tag, **kw):
    t = e.create(f'eng-{RUN}-{tag}')
    t.live = False
    t.pcm = bytearray(data)
    for k, v in kw.items():
        setattr(t, k, v)
    t.end()
    t.done.wait(300)
    e.forget(t.id)
    return t


if have_mlx:
    cfg(final_backend='mlx-whisper')
    t = take(pcm, 'mlx1')
    check('mlx-whisper take', t.state == 'done' and t.engine == 'mlx-whisper' and t.text, f'{t.engine}: {t.text!r}')
    t0 = time.monotonic(); t = take(pcm, 'mlx2'); dt = time.monotonic() - t0
    check('mlx-whisper warm take', t.engine == 'mlx-whisper' and t.text, f'{dt:.2f}s')
    t = take(pcm, 'mlxp', prompt='Capybara, Hermes', language='en')
    check('mlx-whisper with prompt + language', t.engine == 'mlx-whisper' and t.text, repr(t.text))

    # 3b. a non-WAV input (stock transcribe(file) path) is converted for the worker
    ff = shutil.which('ffmpeg') or next(iter(sorted(Path.home().glob('.hermes/tools/ffmpeg-*/bin/ffmpeg'))), None)
    if ff:
        src = TMP / 'in.wav'
        with wave.open(str(src), 'wb') as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes(pcm)
        ogg = TMP / 'in.ogg'
        subprocess.run([str(ff), '-loglevel', 'error', '-y', '-i', str(src), '-ar', '48000', '-c:a', 'libopus', str(ogg)], check=True)
        t = e.transcribe_file(str(ogg), language='en')
        check('non-WAV file through mlx-whisper (converted in-process)', t.state == 'done' and t.engine == 'mlx-whisper' and t.text, repr(t.text))
        e.forget(t.id)
    else:
        print('SKIP non-WAV test (no ffmpeg)')

    # 3c. a broken worker -> fallback to in-process faster-whisper, same take
    if have_fw:
        good = bk.FINAL['mlx-whisper']['worker']
        bad = TMP / 'broken_worker.py'
        bad.write_text('import sys, json\nprint(json.dumps({"t":"error","msg":"simulated load failure"}), flush=True)\nsys.exit(1)\n')
        e.turbo.backend('mlx-whisper').kill()
        bk.FINAL['mlx-whisper']['worker'] = str(bad)  # absolute path: PLUGIN_DIR / abs == abs
        t = take(pcm, 'fb')
        bk.FINAL['mlx-whisper']['worker'] = good
        check('mlx worker fails to start -> faster-whisper fallback', t.state == 'done' and t.source == 'turbo' and t.engine == 'faster-whisper' and t.text, f'{t.engine}: {t.text!r}')

    # 3d. a take that blows its cap kills the worker; the next take respawns it
    caps = (m.TURBO_CAP_MIN_S, m.TURBO_CAP_MULT, m.TURBO_CAP_PAD_S)
    e.turbo.backend('mlx-whisper').ensure('large-v3-turbo')
    proc0 = e.turbo.backend('mlx-whisper').proc   # (with the shared engine .pid is the daemon's: compare the object)
    m.TURBO_CAP_MIN_S, m.TURBO_CAP_MULT, m.TURBO_CAP_PAD_S = 0.05, 0, 0
    t = e.create(f'eng-{RUN}-to'); t.pcm = bytearray(pcm); t.partial = 'preview words'; t.end(); t.done.wait(60); e.forget(t.id)
    m.TURBO_CAP_MIN_S, m.TURBO_CAP_MULT, m.TURBO_CAP_PAD_S = caps
    b = e.turbo.backend('mlx-whisper')
    check('timeout -> preview text, error=timeout, worker killed', t.source == 'preview' and t.error == 'timeout' and not b.alive(), f'{t.source} {t.error} alive={b.alive()}')
    t = take(pcm, 'after')
    check('next take respawns the worker', t.engine == 'mlx-whisper' and t.text and b.alive() and b.proc is not proc0)
    check('turbo not reported wedged after a subprocess timeout', e.health()['turbo'] != 'wedged', e.health())
else:
    print('SKIP mlx-whisper tests (not installed)')

if have_fw:
    cfg(final_backend='faster-whisper')
    t = take(pcm, 'fw')
    check('faster-whisper in-process take', t.state == 'done' and t.engine == 'faster-whisper' and t.text, repr(t.text))
    if have_mlx:
        check('switching final_backend away stops the idle mlx worker', not e.turbo.backend('mlx-whisper').alive())
    if have_mlx:
        cfg(final_backend='mlx-whisper')
        real_inst = bk.installed
        bk.installed = lambda rt, kind, name, model: False if name == 'mlx-whisper' else real_inst(rt, kind, name, model)
        t = take(pcm, 'hidden')
        bk.installed = real_inst
        check('mlx venv missing -> faster-whisper', t.engine == 'faster-whisper' and t.text)

# ---- 4. ETA keyed by backend ----
cfg()
tm = e.turbo.tm
check('timing history kept per backend', all(tm.get(n, {}).get('hist') for n in (['mlx-whisper'] if have_mlx else []) + (['faster-whisper'] if have_fw else [])),
      {n: (len(s['hist']), s['base'] and round(s['base'], 3)) for n, s in tm.items()})
d = json.loads((TMP / 'eta.json').read_text())
check('eta.json: faster-whisper at top level, others under backends', 'hist' in d and (not have_mlx or 'mlx-whisper' in d.get('backends', {})))
check('Whisper backends use 30 s windows', e.turbo._win('mlx-whisper', 65) == 3 and e.turbo._win('faster-whisper', 65) == 3)
bk.FINAL['_linear-test'] = {'whisper': False, 'models': {'x': {}}, 'default_model': 'x'}
check('non-Whisper backends are linear (one window)', e.turbo._win('_linear-test', 65) == 1)
del bk.FINAL['_linear-test']
if have_mlx:
    cfg(final_backend='mlx-whisper')
    e.turbo.backend('mlx-whisper').ensure('large-v3-turbo')  # warm: the estimate is then just two queued decodes
    a = e.create(f'eng-{RUN}-qa'); a.live = False; a.pcm = bytearray(pcm)
    b2 = e.create(f'eng-{RUN}-qb'); b2.live = False; b2.pcm = bytearray(pcm)
    a.end(); b2.end()
    etas = []
    while not b2.done.wait(0.02):
        j = b2.info()
        if 'eta_ms' in j:
            etas.append(j['eta_ms'])
    for x in (a, b2): e.forget(x.id)
    check('eta_ms sane for a queued take behind a warm mlx worker (0 < eta < 2 s)', etas and 0 < max(etas) < 2000, f'eta_ms first={etas[:1]} max={max(etas) if etas else None}')
    # cold engine: its load is counted once for the queue, not once per queued take
    e.turbo.backend('mlx-whisper').kill()
    a = e.create(f'eng-{RUN}-ca'); a.live = False; a.pcm = bytearray(pcm)
    b2 = e.create(f'eng-{RUN}-cb'); b2.live = False; b2.pcm = bytearray(pcm)
    e.turbo.backend('mlx-whisper').kill()  # create() prewarms; keep it cold for the estimate
    with e.turbo.q.mutex:
        e.turbo.q.queue.extend([a, b2])  # queued but not yet picked up (no FIFO thread wake-up)
    a.state = b2.state = 'queued'
    st = e.turbo._st('mlx-whisper')
    one_load = (st['load_s'] or 3.0) * 1000
    eta_b = b2.info().get('eta_ms', 0)
    with e.turbo.q.mutex:
        for x in (a, b2):
            try: e.turbo.q.queue.remove(x)
            except ValueError: pass
    a.state = b2.state = 'cancelled'
    for x in (a, b2): e.forget(x.id)
    check('cold queue: the load is counted once', one_load < eta_b < one_load + 2000, f'eta_ms={eta_b} load_ms={one_load:.0f}')

left = [x for x in os.listdir(e.spool_dir()) if x.startswith(f'eng-{RUN}')]
check('no leftover spool files', not left, left)
e.shutdown()
bk.read_manifest = real_manifest
shutil.rmtree(TMP, ignore_errors=True)
print('ALL PASS' if ok else 'SOME FAILED')
sys.exit(0 if ok else 1)
