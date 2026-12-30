"""better-voice backend routes (/api/plugins/better-voice/*). Local only; no network.

Audio arrives as s16le mono 16 kHz in a multipart `file`. Uploads are offset-addressed and idempotent, so the
desktop can safely retry. Order of takes is enforced by the client, never here.
"""
import asyncio
import importlib.util
import sys
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

MAX_CHUNK = 2 * 1024 * 1024
MAX_WAV = 20 * 1024 * 1024


def _engine():
    m = sys.modules.get('_better_voice_engine')
    if m is None:
        path = Path(__file__).resolve().parents[1] / 'engine.py'
        spec = importlib.util.spec_from_file_location('_better_voice_engine', path)
        m = importlib.util.module_from_spec(spec)
        sys.modules['_better_voice_engine'] = m
        spec.loader.exec_module(m)
    return m.get()


def _duck_mod():
    m = sys.modules.get('_better_voice_duck')
    if m is None:
        path = Path(__file__).resolve().with_name('duck.py')
        spec = importlib.util.spec_from_file_location('_better_voice_duck', path)
        m = importlib.util.module_from_spec(spec)
        sys.modules['_better_voice_duck'] = m
        spec.loader.exec_module(m)
    return m


router = APIRouter()
_duck_mod().recover_in_background()  # a restarted gateway puts back a volume its previous process left lowered


def _bad(code, status=400, **extra):
    return JSONResponse({'error': code, **extra}, status_code=status)


async def _json(request):
    try:
        b = await request.json()
        return b if isinstance(b, dict) else {}
    except Exception:
        return {}


class _TooLarge(Exception):
    pass


async def _file_bytes(request, limit):
    """The uploaded file's bytes, None if there is no file, or _TooLarge above limit."""
    n = request.headers.get('content-length')
    if n and n.isdigit() and int(n) > limit + 65536:
        raise _TooLarge
    form = await request.form()
    f = form.get('file')
    if f is None or not hasattr(f, 'read'):
        return None
    data = await f.read(limit + 1)
    if len(data) > limit:
        raise _TooLarge
    return data


def _safe_id(v):
    return isinstance(v, str) and 0 < len(v) <= 64 and all(c.isalnum() or c in '-_' for c in v)


@router.get('/health')
async def health():
    return _engine().health()


@router.post('/takes')
async def create_take(request: Request):
    b = await _json(request)
    tid = b.get('take_id')
    if not _safe_id(tid) or tid.startswith(('stock-', 'file-')):
        return _bad('bad_take_id')
    if b.get('sample_rate', 16000) != 16000:
        return _bad('sample_rate_must_be_16000')
    lang = b.get('language')
    try:
        t = _engine().create(tid, client_id=str(b.get('client_id') or '')[:64], language=lang if isinstance(lang, str) else None)
    except RuntimeError as ex:
        if str(ex) == 'too_many_takes':
            return _bad('too_many_takes', 429)
        raise
    return {'take_id': t.id, 'live': t.live, 'state': t.state}


@router.post('/takes/{take_id}/audio')
async def audio(take_id: str, request: Request, offset: int = 0):
    if not _safe_id(take_id):
        return _bad('bad_take_id')
    if offset < 0:
        return _bad('bad_offset')
    t = _engine().get(take_id)
    if t is None:
        return _bad('unknown_take', 404)
    if t.state != 'recording':
        return _bad('not_recording', 409, state=t.state, have=t.have())
    try:
        data = await _file_bytes(request, MAX_CHUNK)
    except _TooLarge:
        return _bad('chunk_too_large', 413, limit=MAX_CHUNK, have=t.have())  # send it in slices of at most `limit`
    if data is None:
        return _bad('bad_audio')
    got = await asyncio.to_thread(t.add_audio, data, offset)  # offset is checked under the take's lock
    if got == 'gap':
        return _bad('gap', 409, have=t.have())
    if got == 'not_recording':  # it ended while this chunk was uploading
        return _bad('not_recording', 409, state=t.state, have=t.have())
    r = {'have': t.have(), 'partial': t.partial, 'live': bool(t.live)}
    if t.full:
        r['full'] = True  # length cap reached: the rest is dropped, /end finishes with what is here
    c = t.confirmed() if hasattr(t, 'confirmed') else ''
    if c:
        r['confirmed'] = c  # live corrections: final-engine text of the stretches decoded so far
    return r


@router.post('/takes/{take_id}/end')
async def end(take_id: str, request: Request):
    if not _safe_id(take_id):
        return _bad('bad_take_id')
    t = _engine().get(take_id)
    if t is None:
        return _bad('unknown_take', 404)
    b = await _json(request)
    total = b.get('total_bytes')
    if isinstance(total, int) and total > t.have() and not t.full:
        if t.state == 'recording':
            return _bad('missing_bytes', 409, have=t.have())
        if t.state != 'cancelled':  # ended early (upload gap): its text covers only `have` bytes -> /recover the whole take
            return _bad('truncated', 409, have=t.have(), state=t.state, auto_ended=t.auto_ended)
    await asyncio.to_thread(t.end)
    return t.info()


@router.get('/takes/{take_id}')
async def get_take(take_id: str):
    if not _safe_id(take_id):
        return _bad('bad_take_id')
    t = _engine().get(take_id)
    if t is None:
        return _bad('unknown_take', 404)
    return t.info()


@router.post('/takes/{take_id}/ack')
async def ack(take_id: str):
    if not _safe_id(take_id):
        return _bad('bad_take_id')
    _engine().forget(take_id)
    return {'ok': True}


@router.delete('/takes/{take_id}')
async def cancel(take_id: str):
    if not _safe_id(take_id):
        return _bad('bad_take_id')
    t = _engine().get(take_id)
    if t is None:
        return {'ok': True}
    await asyncio.to_thread(t.cancel)
    _engine().forget(take_id)
    return {'ok': True}


@router.post('/recover')
async def recover(request: Request, take_id: str = '', client_id: str = ''):
    """Whole-take recovery (e.g. after a gateway restart): upload the full audio as a WAV, get it queued."""
    import io
    import wave
    if not _safe_id(take_id) or take_id.startswith(('stock-', 'file-')):
        return _bad('bad_take_id')
    try:
        data = await _file_bytes(request, MAX_WAV)
    except _TooLarge:
        return _bad('take_too_long', 413, limit=MAX_WAV)
    if data is None:
        return _bad('bad_audio')
    try:
        with wave.open(io.BytesIO(data)) as w:
            if w.getframerate() != 16000 or w.getnchannels() != 1 or w.getsampwidth() != 2:
                return _bad('wav_must_be_16k_mono_s16')
            pcm = w.readframes(w.getnframes())
    except Exception:
        return _bad('bad_wav')
    eng = _engine()
    if len(pcm) > sys.modules['_better_voice_engine'].MAX_TAKE_BYTES:
        return _bad('take_too_long', 413)
    try:
        t = await asyncio.to_thread(eng.recover, take_id, client_id[:64], pcm)
    except RuntimeError as ex:
        if str(ex) == 'too_many_takes':
            return _bad('too_many_takes', 429)
        raise
    return t.info()


# ── engine picker (Settings → Engines). Saves to the backends.json profile, never to config.yaml; no installs. ──
def _engine_mod():
    _engine()
    return sys.modules['_better_voice_engine']


@router.get('/engines')
async def engines():
    return await asyncio.to_thread(_engine_mod().engines_report)


@router.post('/engines')
async def set_engines(request: Request):
    b = await _json(request)
    pv, fn, st = b.get('preview'), b.get('final'), b.get('transcribe_while_recording')
    idle = b.get('idle_unload_minutes')  # Settings → Engines → Unload when idle: 5 | 10 | 30 | 0 (keep loaded)
    try:
        return await asyncio.to_thread(_engine_mod().set_engines, pv, fn, st, idle)
    except ValueError as ex:
        return _bad(str(ex)[:80])


# ── lower other audio while dictating (single-computer mode; see duck.py) ──
def _duck_unsupported():
    m = _duck_mod()
    return None if m.supported() else _bad('unsupported', 501, platform=sys.platform)


@router.get('/duck/status')
async def duck_status():
    m = _duck_mod()
    return m.get().status() if m.supported() else {'version': m.VERSION, 'supported': False, 'platform': sys.platform,
                                                    'holding': False, 'last': ''}


@router.post('/duck/hold')
async def duck_hold(request: Request):
    bad = _duck_unsupported()
    if bad:
        return bad
    b = await _json(request)
    level, lease = b.get('level'), b.get('lease_ms', 3000)
    if not isinstance(level, (int, float)) or isinstance(level, bool) or not 0 <= level <= 100:
        return _bad('bad_level')
    if not isinstance(lease, (int, float)) or isinstance(lease, bool):
        return _bad('bad_lease')
    owner = b.get('owner') if _safe_id(b.get('owner')) else ''
    m = _duck_mod()
    try:
        return await asyncio.to_thread(m.get().hold, level, lease, owner)
    except Exception as ex:
        return _bad('volume_failed', 500, detail=str(ex)[:200])


@router.post('/duck/release')
async def duck_release(request: Request):
    bad = _duck_unsupported()
    if bad:
        return bad
    b = await _json(request)
    owner = b.get('owner') if _safe_id(b.get('owner')) else ''
    try:
        return await asyncio.to_thread(_duck_mod().get().release, owner)
    except Exception as ex:
        return _bad('volume_failed', 500, detail=str(ex)[:200])


# ── hands-free mode ──
@router.post('/keepwarm')
async def keep_warm(request: Request):
    """An open hands-free mic counts as use: restart the models' idle clock; {load: true} also loads the final engine."""
    b = await _json(request)
    return await asyncio.to_thread(_engine().keep_warm, b.get('load') is True)


def _speak_mod():
    m = sys.modules.get('_better_voice_speak')
    if m is None:
        path = Path(__file__).resolve().with_name('speak.py')
        spec = importlib.util.spec_from_file_location('_better_voice_speak', path)
        m = importlib.util.module_from_spec(spec)
        sys.modules['_better_voice_speak'] = m
        spec.loader.exec_module(m)
    return m


@router.post('/speak')
async def speak(request: Request):
    """Spoken replies (off by default): {text} -> {audio: base64 WAV}. macOS `say` only; nothing is played here."""
    import base64
    m = _speak_mod()
    if not m.supported():
        return _bad('unsupported', 501, platform=sys.platform)
    b = await _json(request)
    if not m.clean(b.get('text')):
        return _bad('empty_text')
    try:
        wav = await asyncio.to_thread(m.synth, b.get('text'), b.get('rate'))
    except RuntimeError as ex:
        return _bad(str(ex)[:40], 500)
    return {'format': 'wav', 'audio': base64.b64encode(wav).decode('ascii')}


@router.get('/takes')
async def list_takes(client_id: str = '', unacked: int = 1):
    """Orphan-recovery listing: [{take_id, state, text (done takes only), created}], oldest first, no audio.
    With client_id, only that client's takes are ever returned. Acked takes are already forgotten."""
    if client_id and not _safe_id(client_id):
        return _bad('bad_client_id')
    rows = _engine().list(client_id or None)
    if client_id:
        rows = [r for r in rows if r.get('client_id') == client_id]  # belt and braces; client_id stripped below
    return [{'take_id': r['take_id'], 'state': r['state'], 'text': r['text'] if r['state'] == 'done' else '',
             'created': r['created']} for r in rows if _safe_id(r.get('take_id'))]
