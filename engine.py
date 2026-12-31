"""better-voice engine: one shared singleton for the stock provider path AND the plugin REST routes.

Loaded once per process via sys.modules['_better_voice_engine'] (see get_engine() in provider.py /
dashboard/plugin_api.py). No network. Local only.

- Take: audio buffer + state machine (recording -> queued -> finalizing -> done / error / cancelled).
- Pool: up to 2 preview worker processes, one stream each: sherpa-onnx FastConformer (workers/preview_sherpa.py)
  or Moonshine (worker.py), picked by _preview_choice(). A worker is released as soon as its end-of-audio flush
  returns (<= ~1 s), NOT after the final pass.
- Turbo: one FIFO thread; each take goes to a FinalBackend picked by _final_chain() (config > backends.json profile
  > in-process faster-whisper): SubprocessFinal (a persistent worker in a plugin-owned venv, JSON lines, killed and
  respawned on timeout) or InProcessFasterWhisper (the vendored vendor/local_stt.py), which is also the fallback.
- Every ended take is spooled to $HERMES_HOME/better-voice/spool/<id>.wav (0600) BEFORE it is queued, and
  unacked spool files are re-queued on engine start.
- Shared engine (shared_engine.py): the model worker processes (preview + subprocess final) run in ONE daemon per user,
  shared by every Hermes profile, instead of one copy per profile's plugin host. _open_proc() swaps the Popen for a
  connection to it; everything else here (takes, spool, ETA, history, config) stays in this profile's process. Each
  request carries its own language/prompt; the daemon keeps nothing between requests. If the daemon cannot be used,
  the workers run here as before.
- Load on demand: a take's creation starts the preview model, then the final one, while the user talks; both are
  let go after this profile's idle window (Settings > Engines > Unload when idle; stt.better_voice.idle_unload_minutes
  wins).
"""
import copy
import importlib.util
import json
import logging
import os
import queue
import struct
import subprocess
import threading
import time
import uuid
import wave
from pathlib import Path

def _read_version(root=None):
    try:
        for line in ((root or Path(__file__).resolve().parent) / 'plugin.yaml').read_text().splitlines():
            if line.startswith('version:'):
                return line.split(':', 1)[1].strip().strip('"\'')
    except OSError:
        pass
    return '0.0.0'



VERSION = _read_version()             # the code this process is running; the files on disk may be newer (update_info)


def update_info(root=None):
    """{'installed': version on disk, 'available': True | False | None}. No network: Hermes checks installed plugins
    itself (daily by default) and records the result; this reads that record. None = no result for this install."""
    root = Path(root) if root else Path(__file__).resolve().parent
    out = {'installed': _read_version(root), 'available': None}
    try:
        rec = json.loads((root.parent / '.install-metadata.json').read_text(encoding='utf-8-sig')).get(root.name)
        rows = json.loads((root.parent.parent / 'plugin-update-checks' / 'results.json').read_text(encoding='utf-8-sig'))
        row = next(r for r in rows if r.get('name') == root.name)
        # a result for a revision or source that is no longer installed says nothing about this one
        if all(row['checked_install'].get(k) == rec.get(k) for k in ('source', 'revision')) and not rec.get('pinned'):
            if isinstance(row.get('update_available'), bool):
                out['available'] = row['update_available']
    except Exception:
        pass
    return out


MAX_TAKE_BYTES = 600 * 32000          # 600 s of 16 kHz s16le
MAX_TAKES = 64                        # cap on concurrent/unacked takes in memory
LIVE_IDLE_S = 20                      # recording take with no audio this long -> detach worker
AUTO_END_S = 60                       # ...and after this long with no audio (client quit/slept) -> end + transcribe, so restore can find it
RESULT_TTL_S = 21600                  # unacked finished results kept this long (6 h: orphan recovery window)
SPOOL_TTL_S = 86400
START_TIMEOUT_S = 20.0
FLUSH_TIMEOUT_S = 3                   # preview worker's final text at end-of-audio; later than this -> drop the worker
TURBO_SLOT_TIMEOUT_S = 180
# Per-take decode cap: max(TURBO_CAP_MIN_S, TURBO_CAP_MULT * audio_seconds + TURBO_CAP_PAD_S).
# Module constants so tests can shrink them instead of waiting minutes.
TURBO_CAP_MIN_S = 120
TURBO_CAP_MULT = 3
TURBO_CAP_PAD_S = 60
EST_RATE_DEFAULT = 0.03               # first-guess decode seconds per speech second (replaced by measurement)
EST_BASE_DEFAULT_S = 4.0              # first-guess seconds per 30 s Whisper window (CPU, large-v3-turbo)
EST_LOAD_DEFAULT_S = 3.0              # first-guess cold model load
EST_HIST = 24                         # warm decodes kept for the timing fit
EST_RECENT = 50                       # predicted-vs-actual rows kept in eta.json
EST_NO_SPEECH_S = 0.3                 # less speech than this (energy VAD): an engine with a VAD decodes ~nothing...
EST_EMPTY_S = 0.05                    # ...in about this long
EST_MIN_DECODE_S = 0.05               # a decode faster than this found no speech: not a timing sample
WEDGED_SLOT_TIMEOUT_S = 2             # slot wait while an earlier decode is wedged (fail fast to 'busy')
IDLE_UNLOAD_DEFAULT_MIN = 10          # let go of idle models after this many minutes (Settings: Unload when idle)
IDLE_CHOICES = (5, 10, 30, 0)         # what Settings offers, in minutes; 0 = keep loaded
PREVIEW_FIRST_WAIT_S = 1.5            # take start: the final model starts loading once the preview is up (or after this)
FINAL_START_TIMEOUT_S = 120.0         # subprocess final worker: import + model load + warm-up decode (first-ever Metal compile ~3 s)


# Transcribe while recording (stt.better_voice.transcribe_while_recording): cut the take at pauses and decode the finished
# stretches with the final engine while the user is still talking, so only the tail is left at release.
SEG_FRAME = 320                       # 20 ms energy-VAD frames (16 kHz)
SEG_PAUSE_S = 0.6                     # a pause this long ends a stretch...
SEG_MIN_S = 6.0                       # ...once the stretch is at least this long (short stretches lose Whisper context)
SEG_MAX_S = 24.0                      # no pause by now: force a cut at the quietest 200 ms after SEG_FORCE_FROM_S
SEG_FORCE_FROM_S = 14.0
SEG_MIN_VOICED_S = 1.0                # a stretch needs this much voiced audio to be worth a decode of its own
STREAM_DEFAULT = False                # config default of transcribe_while_recording when set to a non-boolean (Settings: auto)


class Segmenter:
    """Energy VAD over 20 ms frames with an adaptive noise floor. feed() returns the finished stretches (start, end, forced)
    as BYTE offsets into the s16le PCM (ended by a pause, or forced at a quiet point when there is no pause). Pure Python (no numpy:
    it runs in the Hermes process on every audio chunk, ~1 ms per second of audio)."""

    def __init__(self):
        import array
        self._array = array.array
        self.rest = b''
        self.db = array.array('f')
        self.voiced = bytearray()
        self.floor = None
        self.start = 0            # first frame of the stretch still open
        self.sil = 0              # current run of silent frames

    def _frame_db(self, fr):
        a = self._array('h')
        a.frombytes(fr)
        if a.itemsize != 2:
            return -90.0
        import math
        e = sum(x * x for x in a) / len(a)
        return 10 * math.log10(e / (32768.0 ** 2)) if e > 0 else -90.0

    def _push(self, d):
        f = self.floor
        if f is None:
            f = d
        elif d < f:
            f = f * 0.6 + d * 0.4         # drop fast into pauses
        else:
            f += 0.005                    # rise slowly (0.25 dB/s) so long speech isn't mistaken for noise
        self.floor = f
        v = d > max(f + 10.0, -62.0)
        self.db.append(d)
        self.voiced.append(1 if v else 0)
        self.sil = 0 if v else self.sil + 1

    def voiced_s(self, a=0, b=None):
        """Seconds of voiced frames in PCM bytes [a, b)."""
        fa, fb = a // (2 * SEG_FRAME), (len(self.voiced) if b is None else b // (2 * SEG_FRAME))
        return sum(self.voiced[fa:fb]) * SEG_FRAME / 16000

    def speech_s(self, a=0, b=None):
        """Rough length after a Silero-style VAD (voiced frames padded 400 ms each side, merged): what faster-whisper
        actually decodes. ~0 for a silent take."""
        fa, fb = a // (2 * SEG_FRAME), (len(self.voiced) if b is None else b // (2 * SEG_FRAME))
        pad, n, cov = 20, 0, fa
        for i in range(fa, min(fb, len(self.voiced))):
            if self.voiced[i]:
                lo, hi = max(cov, i - pad, fa), min(i + pad + 1, fb)
                if hi > lo:
                    n += hi - lo
                    cov = hi
        return n * SEG_FRAME / 16000

    def feed(self, chunk):
        buf = self.rest + bytes(chunk)
        n = len(buf) // (2 * SEG_FRAME) * (2 * SEG_FRAME)
        self.rest = buf[n:]
        cuts = []
        fps = 16000 // SEG_FRAME
        for off in range(0, n, 2 * SEG_FRAME):
            self._push(self._frame_db(buf[off:off + 2 * SEG_FRAME]))
            i = len(self.db)                      # frames so far
            length = i - self.start
            if length < SEG_MIN_S * fps:
                continue
            cut, forced = None, False
            if self.sil >= SEG_PAUSE_S * fps:
                cut = i - self.sil // 2           # middle of the pause so far: no word is split
            elif length >= SEG_MAX_S * fps:
                forced = True
                lo, w = self.start + int(SEG_FORCE_FROM_S * fps), 10
                best, cut = None, i - w // 2
                for j in range(lo, i - w):
                    m = sum(self.db[j:j + w])
                    if best is None or m < best:
                        best, cut = m, j + w // 2
            if cut is None:
                continue
            # (a stretch with too little voice just keeps growing: nothing is ever skipped or dropped)
            if sum(self.voiced[self.start:cut]) >= SEG_MIN_VOICED_S * fps:
                cuts.append((self.start * 2 * SEG_FRAME, cut * 2 * SEG_FRAME, forced))
                self.start = cut
        return cuts


def _join(a, b, forced=False):
    """Join two consecutive stretches' text with one space. After a forced cut (no pause, so possibly inside a word)
    a word echoed on both sides of the seam is kept once."""
    a, b = (a or '').strip(), (b or '').strip()
    if not a or not b:
        return a or b
    wa, wb = a.split(), b.split()
    norm = lambda w: ''.join(ch for ch in w.lower() if ch.isalnum())
    if forced and norm(wa[-1]) and norm(wa[-1]) == norm(wb[0]):
        b = ' '.join(wb[1:])
    return (a + ' ' + b).strip()


def _home():
    from hermes_constants import get_hermes_home
    return Path(get_hermes_home()).resolve()


def _rt():
    # runtime dir (venv, models, spool). Pre-rename installs used 'live-whisper': keep using it if that is all that exists
    # (a better-voice/ holding only the shared engine's run/ dir does not count).
    return _backends().runtime_dir(_home())


def _root():
    """The Hermes root (the default profile's home), shared by every profile of this user."""
    try:
        from hermes_constants import get_default_hermes_root
        return Path(get_default_hermes_root()).resolve()
    except Exception:
        return _home()


def _ert():
    """Where the engines are installed (venvs + model weights): this profile's runtime dir if setup ran here, else the
    one under the Hermes root. Engines are code and public model files, not profile data, so a second profile uses the
    machine's install instead of needing its own ~2 GB copy. Profile data (spool, picks, timings) always stays in _rt()."""
    return _backends().engines_dir(_home(), _root())


def _pick(kind):
    """The engine pick for kind ('preview' | 'final'): this profile's own (Settings), else the one setup recorded
    with the engine install this profile uses (a second profile that never chose gets the machine's engines, not the
    pre-registry defaults). Engine picks only: nothing else is read from another runtime dir."""
    bk = _backends()
    rt = _rt()
    p = (bk.read_manifest(rt).get('profile') or {}).get(kind)
    if not p:
        ert = _ert()
        if ert != rt:
            p = (bk.read_manifest(ert).get('profile') or {}).get(kind)
    return p if isinstance(p, dict) else {}


def _saved(key):
    """This profile's own Settings choice for key (profile.<key> in $RT/backends.json; setup and Settings both write
    it), or None when nothing is saved. Settings is canonical: a saved choice always beats a stt.better_voice config
    key, which only applies while nothing is saved here."""
    return (_backends().read_manifest(_rt()).get('profile') or {}).get(key)


def _run_dir():
    """The shared engine's socket dir (0700), one per user for every profile: run/ in the Hermes root's runtime dir,
    i.e. ~/.hermes/better-voice/run, or ~/.hermes/live-whisper/run on a pre-rename install. (Never a new
    ~/.hermes/better-voice/ next to a live-whisper/ install: an older Better Voice would take that empty dir for its
    runtime and lose its engines.)"""
    bk = _backends()
    return bk.runtime_dir(_root()) / bk.SHARED_RUN


_SH = None


def _shared():
    """shared_engine.py (client side), loaded once per process."""
    global _SH
    with _LOCAL_LOCK:
        if _SH is None:
            spec = importlib.util.spec_from_file_location('_better_voice_shared_engine', PLUGIN_DIR / 'shared_engine.py')
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            _SH = mod
        return _SH


def _shared_enabled():
    """stt.better_voice.shared_engine (default true; false = every profile loads its own workers, as before 0.x)."""
    if os.name != 'posix' or not hasattr(__import__('socket'), 'AF_UNIX'):
        return False
    return _cfg_bool(_bv_cfg(), 'shared_engine', True)


def _open_proc(kind, cmd, cwd=None):
    """A worker 'process' served by the shared engine (a Popen look-alike), or None to Popen it here."""
    if not _shared_enabled():
        return None
    import sys
    try:
        return _shared().open_proc(kind, _run_dir(), cmd, cwd=cwd, python=sys.executable)
    except Exception as ex:  # noqa: BLE001 - any trouble: this profile runs the worker itself (the pre-shared behaviour)
        _warn_once('shared speech engine unavailable (%s); running the %s worker in this profile', type(ex).__name__, kind)
        _log.debug('shared engine error: %r', ex)
        return None


def _shared_status():
    """{'enabled', 'running', 'pid'} for health/Settings (never starts the daemon)."""
    on = _shared_enabled()
    st = {'enabled': on, 'running': False, 'pid': None}
    if on:
        try:
            r = _shared().ping(_run_dir())
            if r:
                st.update(running=True, pid=r.get('pid'))
        except Exception:
            pass
    return st


def _preview_choice():
    """(backend, model) for the live preview, or ('none', None).

    Priority: the Settings choice (this profile's profile.preview in $RT/backends.json) > stt.better_voice.preview_backend
    (or preview_engine) > the older preview_model: small|medium|none (= Moonshine at that size, or off) > the pick setup
    recorded with the engine install (see _pick) > Moonshine small (the pre-registry default). Config keys are defaults
    only: they apply while Settings has nothing saved. Only installed engines are used; a missing one falls through."""
    try:
        bk = _backends()
        ert = _ert()
        own = _saved('preview')
        if isinstance(own, dict) and own.get('backend'):
            if own['backend'] == 'none':
                return ('none', None)
            b, m = 'auto', 'auto'  # Settings decides; config is not read
        else:
            s = _bv_cfg()
            b = _cfg_str(s, 'preview_backend', 'preview_engine')
            m = _cfg_str(s, 'preview_model')
        if b == 'none' or (b == 'auto' and m == 'none'):
            return ('none', None)
        cands = []
        if b != 'auto':
            if b in bk.PREVIEW:
                cands.append((b, m))
            else:
                _warn_once('stt.better_voice.preview_backend=%r is not a known engine; using auto', b)
        elif m in bk.PREVIEW['moonshine']['models']:
            cands.append(('moonshine', m))
        prof = _pick('preview')
        if prof.get('backend') == 'none' and not cands:
            return ('none', None)
        if prof.get('backend') in bk.PREVIEW:
            cands.append((prof['backend'], prof.get('model')))
        cands.append(('moonshine', 'small'))
        lang = bk.norm_language(_stt_language())
        for name, model in cands:
            e = bk.PREVIEW[name]
            if name != b and not bk.speaks(e, lang):
                _warn_once('live preview: %s is English-only and stt.language is %r; no preview (set preview_backend to force one)', name, lang)
                continue
            model = model if model in e['models'] else (m if m in e['models'] else e['default_model'])
            if bk.installed(ert, 'preview', name, model):
                return (name, model)
            if name == b:
                _warn_once('preview engine %s (%s) is not installed here; falling back', name, model)
        return ('none', None)
    except Exception:
        return ('moonshine', 'small')


_LOCAL = None
_LOCAL_LOCK = threading.Lock()


def _local():
    """Vendored offline faster-whisper loader (vendor/local_stt.py, MIT, from smart-dictation), cached once per process."""
    global _LOCAL
    with _LOCAL_LOCK:
        if _LOCAL is None:
            path = Path(__file__).resolve().parent / 'vendor' / 'local_stt.py'
            spec = importlib.util.spec_from_file_location('_better_voice_local_stt', path)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            _LOCAL = mod
        return _LOCAL


_log = logging.getLogger('better_voice')
PLUGIN_DIR = Path(__file__).resolve().parent
_BK = None


def _backends():
    """The engine registry (backends.py, plain data), loaded once per process."""
    global _BK
    with _LOCAL_LOCK:
        if _BK is None:
            spec = importlib.util.spec_from_file_location('_better_voice_backends', PLUGIN_DIR / 'backends.py')
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            _BK = mod
        return _BK


def _bv_cfg():
    """stt.better_voice (or the pre-rename stt.live_whisper) from Hermes config; {} if unreadable."""
    try:
        from hermes_cli.config import load_config_readonly
        stt = (load_config_readonly() or {}).get('stt') or {}
        s = stt.get('better_voice') or stt.get('live_whisper') or {}
        return s if isinstance(s, dict) else {}
    except Exception:
        return {}


def _cfg_str(s, *keys, default='auto'):
    for k in keys:
        v = s.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return default


_WARNED = set()


def _warn_once(msg, *args):
    key = msg % args
    if key not in _WARNED:
        _WARNED.add(key)
        _log.warning(msg, *args)


_FW_OK = None


def _fw_available():
    """In-process faster-whisper (the vendored path) is importable in this Python."""
    global _FW_OK
    if _FW_OK is None:
        try:
            _FW_OK = bool(_local().library_available())
        except Exception:
            _FW_OK = False
    return _FW_OK


def _final_chain(model=None, prompt=None, language=None):
    """Ordered [(backend, model)] for one final pass: the chosen engine first, then in-process faster-whisper as the
    fallback. Priority: per-take model > the Settings choice (this profile's profile.final in $RT/backends.json) >
    stt.better_voice.final_backend/final_model (defaults only: used while Settings has nothing saved) > the pick setup
    recorded with the engine install (see _pick) > faster-whisper (the pre-registry behaviour when there is no manifest)."""
    bk = _backends()
    ert = _ert()
    own = _saved('final')
    if isinstance(own, dict) and own.get('backend'):
        b, fm = 'auto', 'auto'  # Settings decides; config is not read
    else:
        s = _bv_cfg()
        b = _cfg_str(s, 'final_backend', 'final_engine')
        fm = _cfg_str(s, 'final_model')
    want = model or (None if fm == 'auto' else fm)
    prof = _pick('final')
    order = []
    if b != 'auto':
        if b in bk.FINAL:
            order.append(b)
        else:
            _warn_once('stt.better_voice.final_backend=%r is not a known engine; using auto', b)
    if prof.get('backend') in bk.FINAL:
        order.append(prof['backend'])
    order.append('faster-whisper')  # no profile (setup never ran the new way) = the pre-registry behaviour
    others = {m for n, e in bk.FINAL.items() if n != 'faster-whisper' for m in e['models']}

    def fw_model(m):
        # faster-whisper takes any of its own aliases (validated by local.settings), but not another engine's model id
        return m if (m and (m in bk.FINAL['faster-whisper']['models'] or m not in others)) else 'large-v3-turbo'

    lang = (language or _stt_language() or '').split('-')[0].lower()
    has_prompt = bool(prompt) if isinstance(prompt, str) else bool(_stt_prompt())
    primary, seen = None, set()
    for name in order:
        if name in seen:
            continue
        seen.add(name)
        e = bk.FINAL[name]
        if name == 'faster-whisper':
            # the profile's faster-whisper model counts when faster-whisper IS the profile's engine (picked in Settings)
            pm = prof.get('model') if prof.get('backend') == 'faster-whisper' and not want else None
            m = fw_model(want or pm)
        elif want and want in e['models']:
            m = want
        elif want and name != b:
            continue  # an auto-picked engine that cannot run the requested model: keep looking (faster-whisper can)
        else:
            m = prof.get('model') if (name == prof.get('backend') and prof.get('model') in e['models']) else e['default_model']
        ok = _fw_available() if e.get('in_process') else bk.installed(ert, 'final', name, m)
        if not ok:
            if name == b:
                _warn_once('final engine %s (%s) is not installed here; falling back', name, m)
            continue
        if not e.get('prompt') and has_prompt:
            _log.info('final pass: %s has no prompt support and this take has a prompt; routing to a Whisper engine', name)
            continue
        langs = e.get('languages', 'all')
        if lang and langs != 'all' and lang not in langs:
            _log.info('final pass: %s does not support language %r; routing to a Whisper engine', name, lang)
            continue
        primary = (name, m)
        break
    chain = [primary] if primary else []
    if primary and primary[0] != 'faster-whisper' and _fw_available():
        chain.append(('faster-whisper', fw_model(want)))
    return chain


# ---- engine picker (GET/POST /api/plugins/better-voice/engines) ------------------------------------------------
# The choice is the `profile` in $RT/backends.json, the same record setup_runtime.py writes and _preview_choice() /
# _final_chain() read on every take (no cache), so a change applies to the next take without a restart. Settings is
# canonical: config keys (stt.better_voice.*_backend / *_model, transcribe_while_recording, idle_unload_minutes) are
# defaults used only while Settings has nothing saved for that item; the report lists them under from_config then, and
# under config_ignored once a Settings choice replaces them. Never edits config.yaml.
_LAST = {}
_PICK_LOCK = threading.Lock()
_MACHINE = None


def _note_last(take):
    """Remember which engines the latest dictation actually used (shown in Settings)."""
    global _LAST
    final = ''
    if take.source == 'turbo' and take.engine:
        final = f'{take.engine}:{take.engine_model}' if take.engine_model else take.engine
    primary = (take.route or [(None, None)])[0][0]
    _LAST = {'at': take.wall, 'preview': take.preview_engine or '', 'final': final, 'source': take.source or '',
             'fallback': bool(final and primary and take.engine != primary), 'error': take.error or ''}


def _machine():
    global _MACHINE
    if _MACHINE is None:
        _MACHINE = _backends().detect()
    return _MACHINE


def setup_command(kind, name, model):
    """The (copyable) command that installs one engine; the gateway never installs or downloads anything itself."""
    d = str(PLUGIN_DIR)
    home = str(Path.home())
    if d == home or d.startswith(home + os.sep):
        d = '~' + d[len(home):]
    return f'python3 {d}/setup_runtime.py --add {kind}={name}:{model}'


def _config_engine_keys():
    """The engine keys set in stt.better_voice: {'preview': [...], 'final': [...]} of 'key=value' strings."""
    s = _bv_cfg()
    bk = _backends()
    out = {'preview': [], 'final': []}
    pb = _cfg_str(s, 'preview_backend', 'preview_engine')
    pm = _cfg_str(s, 'preview_model')
    if pb != 'auto':
        out['preview'].append(f'preview_backend={pb}')
    elif pm == 'none' or pm in bk.PREVIEW['moonshine']['models']:
        out['preview'].append(f'preview_model={pm}')
    fb = _cfg_str(s, 'final_backend', 'final_engine')
    fm = _cfg_str(s, 'final_model')
    if fb != 'auto':
        out['final'].append(f'final_backend={fb}')
    if fm != 'auto':
        out['final'].append(f'final_model={fm}')
    return out


def _cfg_split(saved, keys):
    """Report fields for one item: from_config = config keys in effect (Settings has nothing saved), config_ignored =
    config keys set but not used because Settings has a saved choice (shown so a stale config line isn't a mystery)."""
    return {'from_config': [] if saved else list(keys), 'config_ignored': list(keys) if saved else []}


def engines_report():
    """What Settings shows: every registry engine/model with installed + supported flags, the saved pick, what a take
    would use right now, this machine's recommendation, config overrides, and what the last dictation used."""
    bk = _backends()
    rt, ert = _rt(), _ert()
    mach = _machine()
    rec = bk.pick(mach)
    prof = bk.read_manifest(rt).get('profile') or {}
    fw_ok = _fw_available()
    out = {'machine': mach, 'kinds': {}}
    try:
        eff_p = _preview_choice()
    except Exception:
        eff_p = ('unknown', None)
    try:
        chain = _final_chain()
        eff_f = chain[0] if chain else ('none', None)
    except Exception:
        eff_f = ('unknown', None)
    keys = _config_engine_keys()
    for kind, reg in (('preview', bk.PREVIEW), ('final', bk.FINAL)):
        opts = []
        for name, e in reg.items():
            sup = bk.supported(e, mach)
            for model, m in e['models'].items():
                inst = bk.installed(ert, kind, name, model) and (fw_ok if e.get('in_process') else True)
                opts.append({'id': f'{name}:{model}', 'engine': name, 'model': model, 'label': e['label'],
                             'installed': bool(inst), 'supported': bool(sup), 'size': m.get('size') or 0,
                             'languages': e.get('languages', 'all'),
                             'command': '' if inst or not sup else setup_command(kind, name, model)})
        r = rec[kind]
        p = prof.get(kind) or {}
        e = eff_p if kind == 'preview' else eff_f
        out['kinds'][kind] = {
            'options': opts,
            'recommended': f'{r[0]}:{r[1]}' if r[1] else r[0],
            'saved': (f"{p['backend']}:{p['model']}" if p.get('model') else p['backend']) if p.get('backend') else '',
            'effective': f'{e[0]}:{e[1]}' if e[1] else e[0],
        }
        out['kinds'][kind].update(_cfg_split(bool(p.get('backend')), keys[kind]))
    try:
        out['stream'] = _stream_state(eff_f[0] if eff_f[0] not in ('none', 'unknown') else '')
    except Exception:
        out['stream'] = {'saved': 'auto', 'effective': False, 'auto': False, 'final_engine': '', 'from_config': [],
                         'config_ignored': []}
    try:
        out['idle'] = _idle_state()
    except Exception:
        out['idle'] = {'saved': IDLE_UNLOAD_DEFAULT_MIN, 'effective': IDLE_UNLOAD_DEFAULT_MIN, 'from_config': [],
                       'config_ignored': []}
    out['shared'] = {'enabled': _shared_enabled()}
    out['last'] = dict(_LAST)
    return out


def _parse_pick(kind, v):
    """'engine:model' (or 'engine' for its default model; 'none' for preview off) -> (engine, model) or raise."""
    bk = _backends()
    if not isinstance(v, str) or not v or len(v) > 80:
        raise ValueError(f'bad_{kind}')
    if kind == 'preview' and v == 'none':
        return ('none', None)
    name, _, model = v.partition(':')
    e = bk.entry(kind, name)
    if not e:
        raise ValueError(f'unknown_{kind}_engine')
    model = model or e['default_model']
    if model not in e['models']:
        raise ValueError(f'unknown_{kind}_model')
    if not bk.supported(e, _machine()):
        raise ValueError(f'{kind}_not_supported')
    if not bk.installed(_ert(), kind, name, model) or (e.get('in_process') and not _fw_available()):
        raise ValueError(f'{kind}_not_installed')
    return (name, model)


def set_engines(preview=None, final=None, stream=None, idle=None):
    """Save the preview and/or final pick (and/or transcribe while recording: auto|on|off, and/or unload when idle:
    minutes in IDLE_CHOICES, 0 = keep loaded) as the backends.json profile (atomic write; other manifest keys kept)."""
    picks = {}
    if idle is not None:
        idle = _parse_idle(idle)
    if preview is not None:
        picks['preview'] = _parse_pick('preview', preview)
    if final is not None:
        picks['final'] = _parse_pick('final', final)
    if stream is not None and stream not in STREAM_MODES:
        raise ValueError('bad_transcribe_while_recording')
    if not picks and stream is None and idle is None:
        raise ValueError('nothing_to_set')
    bk = _backends()
    rt = _rt()
    with _PICK_LOCK:
        d = bk.read_manifest(rt)
        if (rt / bk.MANIFEST).exists() and not d:
            raise ValueError('manifest_unreadable')  # never clobber a file we could not parse
        prof = d.get('profile') if isinstance(d.get('profile'), dict) else {}
        # first save: pin what is in use now for the side not being set, unless a config key supplies that side (then
        # it stays a config default until it is picked here, instead of being frozen into Settings unasked)
        keys = _config_engine_keys()
        if picks and 'preview' not in prof and 'preview' not in picks and not keys['preview']:
            picks['preview'] = _preview_choice()
        if picks and 'final' not in prof and 'final' not in picks and not keys['final']:
            c = _final_chain()
            picks['final'] = c[0] if c else ('faster-whisper', 'large-v3-turbo')
        for kind, (name, model) in picks.items():
            prof[kind] = {'backend': name, 'model': model}
        if stream is not None:
            prof['transcribe_while_recording'] = stream  # only this: engines stay on auto if they were
        if idle is not None:
            prof['idle_unload_minutes'] = idle
        d['version'] = d.get('version') or 1
        d['profile'] = prof
        rt.mkdir(parents=True, exist_ok=True)
        tmp = rt / f'{bk.MANIFEST}.{os.getpid()}.{threading.get_ident()}.tmp'
        tmp.write_text(json.dumps(d, indent=2) + '\n')
        os.replace(tmp, rt / bk.MANIFEST)
    _log.info('engines picked in Settings: %s', ', '.join([f'{k}={n}:{m}' for k, (n, m) in picks.items()]
                                                           + ([f'transcribe_while_recording={stream}'] if stream else [])
                                                           + ([f'idle_unload_minutes={idle}'] if idle is not None else [])))
    return engines_report()


def _cfg_bool(s, key, default):
    v = s.get(key)
    if isinstance(v, bool):
        return v
    if isinstance(v, str) and v.strip().lower() in ('true', 'false', 'on', 'off', 'yes', 'no', '1', '0'):
        return v.strip().lower() in ('true', 'on', 'yes', '1')
    return default


STREAM_MODES = ('auto', 'on', 'off')
STREAM_AUTO_ENGINES = ('mlx-whisper',)  # Automatic = on with these final engines (accuracy held there; faster-whisper lost some)


def _stream_saved():
    """The Settings choice for transcribe while recording (profile.transcribe_while_recording in backends.json):
    auto|on|off, or None when nothing is saved."""
    v = _saved('transcribe_while_recording')
    return v if v in STREAM_MODES else None


def _stream_config():
    """stt.better_voice.transcribe_while_recording from config (a default, used only while Settings has nothing
    saved): True/False, or None when unset."""
    s = _bv_cfg()
    if 'transcribe_while_recording' not in s:
        return None
    v = _cfg_bool(s, 'transcribe_while_recording', None)
    return v if isinstance(v, bool) else None


def _stream_state(final_engine=None):
    """{'saved', 'effective', 'auto', 'final_engine', 'from_config', 'config_ignored'}: what Settings shows and what the
    next take does. final_engine = the engine the take will use (None = look it up now)."""
    saved = _stream_saved()
    if final_engine is None:
        try:
            chain = _final_chain()
            final_engine = chain[0][0] if chain else ''
        except Exception:
            final_engine = ''
    auto = final_engine in STREAM_AUTO_ENGINES
    cfg = _stream_config()
    keys = [f"transcribe_while_recording={'true' if cfg else 'false'}"] if cfg is not None else []
    if saved is None and cfg is not None:
        eff = cfg
    else:
        eff = auto if (saved or 'auto') == 'auto' else saved == 'on'
    return {'saved': saved or 'auto', 'effective': bool(eff), 'auto': bool(auto), 'final_engine': final_engine or '',
            **_cfg_split(saved is not None, keys)}


def _streaming_enabled():
    """Transcribe while recording for a new take. Read per take (no restart): the Settings choice (profile in
    backends.json): on / off / auto = on when the final engine is mlx-whisper; while nothing is saved there,
    stt.better_voice.transcribe_while_recording from config if set; else auto."""
    return _stream_state()['effective']


def _parse_idle(v):
    """Settings value for Unload when idle -> minutes in IDLE_CHOICES (0 = keep loaded), or raise."""
    if isinstance(v, str) and v.strip().lower() in ('keep', 'never'):
        return 0
    try:
        n = int(v) if not isinstance(v, bool) else None
    except (TypeError, ValueError):
        n = None
    if n not in IDLE_CHOICES or (isinstance(v, float) and v != n):
        raise ValueError('bad_idle_unload_minutes')
    return n


def _idle_saved():
    """The Settings choice (profile.idle_unload_minutes in backends.json), or None when nothing is saved."""
    v = _saved('idle_unload_minutes')
    return v if (isinstance(v, int) and not isinstance(v, bool) and v in IDLE_CHOICES) else None


def _idle_config():
    """stt.better_voice.idle_unload_minutes from config (a default, used only while Settings has nothing saved):
    minutes >= 0 (0 = never), or None."""
    v = _bv_cfg().get('idle_unload_minutes')
    if isinstance(v, str):
        try:
            v = float(v)
        except ValueError:
            return None
    if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0:
        return v
    return None


def _idle_state():
    """{'saved', 'effective', 'from_config', 'config_ignored'} in minutes (0 = keep loaded): what Settings shows."""
    saved, cfg = _idle_saved(), _idle_config()
    keys = [f'idle_unload_minutes={int(cfg) if float(cfg).is_integer() else cfg}'] if cfg is not None else []
    if saved is None:
        eff = cfg if cfg is not None else IDLE_UNLOAD_DEFAULT_MIN
        return {'saved': IDLE_UNLOAD_DEFAULT_MIN, 'effective': eff, **_cfg_split(False, keys)}
    return {'saved': saved, 'effective': saved, **_cfg_split(True, keys)}


def _idle_unload_s():
    """Seconds after which this profile lets go of an idle model (preview and final); 0 = keep loaded.
    Settings > Engines > Unload when idle; while nothing is saved there, stt.better_voice.idle_unload_minutes from
    config; else 10 minutes."""
    return float(_idle_state()['effective']) * 60


def _stt_section():
    try:
        from hermes_cli.config import load_config_readonly
        s = (load_config_readonly() or {}).get('stt') or {}
        return s if isinstance(s, dict) else {}
    except Exception:
        return {}


def _setup_language():
    """The stt.language setup recorded in $RT/backends.json ('' if none): used when config has no language, so every
    engine still gets one instead of detecting it per take."""
    try:
        v = _backends().read_manifest(_rt()).get('language')
        return _backends().norm_language(v)
    except Exception:
        return ''


def _stt_language():
    s = _stt_section()
    loc = s.get('local') if isinstance(s.get('local'), dict) else {}
    v = loc.get('language') or s.get('language')
    return (v.strip() if isinstance(v, str) and v.strip().lower() != 'auto' else '') or _setup_language()


def _stt_prompt():
    s = _stt_section()
    loc = s.get('local') if isinstance(s.get('local'), dict) else {}
    v = loc.get('initial_prompt') or s.get('prompt')
    return v if isinstance(v, str) else ''


class Worker:
    """One persistent preview process (Moonshine or sherpa-onnx, same B/A/E protocol); serves one take at a time."""

    def __init__(self, backend, model):
        self.backend, self.model = backend, model
        self.arch = model  # older name, kept for anything that still reads it
        self.proc = None
        self.take = None          # take currently using (or reserving) this worker
        self.ready = threading.Event()
        self.final_ev = threading.Event()
        self.final_text = ''
        self.wlock = threading.Lock()
        self.dead = False
        self.last_used = time.monotonic()

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def command(self):
        bk = _backends()
        rt = _ert()
        e = bk.PREVIEW[self.backend]
        py = bk.venv_python(rt, e['venv'])
        if self.backend == 'moonshine':
            script, args = rt / 'worker.py', [str(rt / 'models'), self.model]
        else:
            script, args = PLUGIN_DIR / e['worker'], [str(bk.model_dir(rt, 'preview', self.backend, self.model))]
        if not (py.exists() and script.exists() and bk.model_installed(rt, 'preview', self.backend, self.model)):
            raise RuntimeError('worker runtime missing')
        return [str(py), '-I', str(script)] + args

    def start(self):
        cmd = self.command()
        self.proc = _open_proc('preview', cmd) or subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0,
            env=_clean_env())
        threading.Thread(target=self._reader, args=(self.proc,), daemon=True).start()
        if not self.ready.wait(START_TIMEOUT_S):
            self.kill()
            raise RuntimeError('worker start timeout')

    def _reader(self, proc):
        try:
            for line in proc.stdout:
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if proc is not self.proc:
                    return
                t = msg.get('t')
                if t == 'ready':
                    self.ready.set()
                elif t == 'partial':
                    tk = self.take
                    if tk is not None:
                        tk.partial = msg.get('text', '')
                elif t == 'final':
                    self.final_text = msg.get('text', '')
                    self.final_ev.set()
        finally:
            if proc is self.proc:
                self.dead = True
                self.ready.clear()
                tk = self.take
                if tk is not None:
                    tk.live = False
                self.final_ev.set()

    def send(self, kind, payload=b''):
        with self.wlock:
            self.proc.stdin.write(kind + struct.pack('>I', len(payload)) + payload)

    def begin(self, take):
        self.final_ev.clear()
        self.final_text = ''
        self.take = take
        self.send(b'B')

    def flush(self):
        """End-of-audio: ask the worker for its final text. Returns it ('' on failure). A worker that does not answer in
        time is marked dead: its late answer must never reach the next take."""
        try:
            self.send(b'E')
            if self.final_ev.wait(FLUSH_TIMEOUT_S):
                return self.final_text or ''
        except Exception:
            pass
        self.dead = True
        return ''

    def kill(self):
        proc, self.proc = self.proc, None
        self.ready.clear()
        self.dead = True
        if proc is not None and proc.poll() is None:
            try:
                proc.stdin.close()
            except Exception:
                pass
            try:
                proc.terminate()
                proc.wait(timeout=3)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass


class Pool:
    MAX = 2

    def __init__(self):
        self.workers = []
        self.lock = threading.Lock()

    def acquire(self, take):
        """Reserve a ready worker for `take` (spawning one if allowed). Returns a started Worker or None."""
        backend, model = _preview_choice()
        if backend == 'none':
            return None
        spawn = None
        with self.lock:
            self.workers = [w for w in self.workers if not (w.dead and w.take is None)]
            stale = [w for w in self.workers if w.take is None and (w.backend, w.model) != (backend, model)]
            self.workers = [w for w in self.workers if w not in stale]  # config switched engines: retire idle old ones
            if stale:
                threading.Thread(target=lambda ws=stale: [w.kill() for w in ws], daemon=True).start()
            for w in self.workers:
                if w.take is None and w.alive() and w.ready.is_set() and (w.backend, w.model) == (backend, model):
                    w.take = take
                    w.last_used = time.monotonic()
                    return w
            if len(self.workers) < self.MAX:
                spawn = Worker(backend, model)
                spawn.take = take
                self.workers.append(spawn)
        if spawn is None:
            return None
        try:
            spawn.start()
            return spawn
        except Exception:
            self.drop(spawn)
            raise

    def release(self, w):
        w.take = None
        w.last_used = time.monotonic()

    def drop(self, w):
        w.kill()
        w.take = None
        with self.lock:
            if w in self.workers:
                self.workers.remove(w)

    def reap(self, idle_keep=1):
        with self.lock:
            idle = [w for w in self.workers if w.take is None]
        for w in idle[idle_keep:]:
            self.drop(w)

    def idle_unload(self, idle_s):
        """Let go of preview workers nobody has used for idle_s (with the shared engine: this profile's connections,
        so the model is unloaded once no profile holds one)."""
        now = time.monotonic()
        with self.lock:
            idle = [w for w in self.workers if w.take is None and now - w.last_used >= idle_s]
        for w in idle:
            self.drop(w)
        if idle:
            _log.info('live preview idle for %.0f min; let go of it (loads again when you next record)', idle_s / 60)
        return len(idle)

    def shutdown(self):
        with self.lock:
            ws, self.workers = self.workers, []
        for w in ws:
            w.kill()

    def status(self):
        with self.lock:
            ws = list(self.workers)
        if not ws:
            return 'cold'
        return 'warm' if any(w.alive() and w.ready.is_set() for w in ws) else 'dead'


class Take:
    def __init__(self, engine, take_id, client_id='', language=None, prompt=None, model=None, ext_path=None):
        self.e = engine
        self.id = take_id
        self.client_id = client_id
        self.language, self.prompt, self.model = language, prompt, model
        self.ext_path = ext_path          # stock transcribe(file) path: decode this file, never delete it
        self.pcm = bytearray()
        self.received = 0                 # bytes of audio this take ended with (pcm is cleared after the final pass)
        self.auto_ended = False           # the sweeper ended it (uploads stopped): the client may hold more audio
        self.state = 'recording'
        self.partial = ''
        self.moon = ''
        self.text = ''
        self.source = ''
        self.error = ''
        self.live = True
        self.worker = None
        self.attaching = False
        self.next_attach = 0.0
        self.created = self.last_io = time.monotonic()
        self.wall = time.time()
        self.est_s = None                 # expected final-pass seconds, fixed when turbo picks the take up
        self.route = None                 # [(backend, model)] chosen when turbo picks the take up (first = primary)
        self.engine = ''                  # backend that produced (or last attempted) the final text
        self.engine_model = ''            # ...and its model
        self.preview_engine = ''          # 'backend:model' of the live-preview worker this take streamed to, if any
        self.fin_at = None
        self.done = threading.Event()
        self.lock = threading.RLock()
        # energy VAD over the take (always: it also drives the ETA), and transcribe-while-recording state
        self.vad = Segmenter() if ext_path is None else None
        self.stream = False               # set by Engine.create() from stt.better_voice.transcribe_while_recording
        self.segs = []                    # Seg jobs cut so far (decoded on the turbo FIFO while recording)
        self.committed = 0                # PCM byte offset where the undecoded tail starts

    # ---- recording ----
    def have(self):
        return max(self.received, len(self.pcm))

    @property
    def full(self):
        """At the length cap: anything sent after this is dropped."""
        return self.have() >= MAX_TAKE_BYTES

    def add_audio(self, chunk, offset=None):
        """Append audio. offset = where chunk starts in the take (uploads can repeat or overlap): what is already here
        is skipped. Returns 'ok', 'gap' (offset is past the end; nothing added) or 'not_recording'."""
        with self.lock:
            if self.state != 'recording':
                return 'not_recording'
            self.last_io = time.monotonic()
            if offset is not None:
                have = len(self.pcm)
                if offset > have:
                    return 'ok' if self.full else 'gap'  # full: the client is past the cap, nothing is missing
                chunk = chunk[have - offset:]
                chunk = chunk[: len(chunk) // 2 * 2]
                if not chunk:
                    return 'ok'
            room = chunk[: max(0, MAX_TAKE_BYTES - len(self.pcm))]
            if not room:
                return 'ok'
            self.pcm += room
            if self.vad is not None:
                try:
                    for a, b, forced in self.vad.feed(room):
                        if self.stream:
                            seg = Seg(self, a, b, forced)
                            self.segs.append(seg)
                            self.committed = b
                            self.e.turbo.put(seg)
                except Exception:
                    self.stream = False   # VAD trouble: this take gets a normal full pass
            w = self.worker
            if w is not None and self.live:
                try:
                    w.send(b'A', bytes(room))
                except Exception:
                    self.live = False
                    self.worker = None
            elif w is None and self.live and not self.attaching and time.monotonic() >= self.next_attach:
                self.attaching = True
                self.next_attach = time.monotonic() + 0.5
                threading.Thread(target=self._attach, daemon=True).start()
            return 'ok'

    def _attach(self):
        w = None
        try:
            if _preview_choice()[0] == 'none':
                self.live = False  # live preview disabled in config: final (whisper) text only
                return
            w = self.e.pool.acquire(self)
            if w is None:
                return
            with self.lock:
                if self.state != 'recording':
                    self.e.pool.release(w)
                    return
                w.begin(self)
                self.preview_engine = f'{w.backend}:{w.model}' if w.model else w.backend
                if self.pcm:
                    w.send(b'A', bytes(self.pcm))  # replay what was buffered before a worker was free
                self.worker = w
                w = None
        except Exception:
            self.live = False  # no preview; the turbo final still works
        finally:
            if w is not None:
                self.e.pool.release(w)
            self.attaching = False

    def detach(self):
        """Idle/disconnected: free the worker, keep the audio."""
        with self.lock:
            w, self.worker = self.worker, None
        if w is not None:
            self.live = False
            self.e.pool.drop(w)

    # ---- ending ----
    def end(self, auto=False):
        """auto: the sweeper ends it because uploads stopped, not the client."""
        with self.lock:
            if self.state != 'recording':
                return
            if auto and time.monotonic() - self.last_io <= AUTO_END_S:
                return  # audio arrived since the sweeper looked
            self.received = len(self.pcm)
            self.auto_ended = auto
            self.state = 'queued'
            w, self.worker = self.worker, None
        if w is not None:
            threading.Thread(target=self._flush, args=(w,), daemon=True).start()
        if not self.pcm and not self.ext_path:
            if auto:  # nothing ever arrived: a failed upload, not a silent take
                self.error, self.state = 'no_audio', 'error'
            else:
                self.text, self.source, self.state = '', 'turbo', 'done'
            self.done.set()
            return
        if not self.ext_path:
            with self.lock:
                if self.state != 'queued':
                    return  # cancelled meanwhile: a /recover may already have spooled its replacement under this id
                try:
                    self.e.spool(self)
                except Exception:
                    pass  # spool is a recovery aid; the in-memory PCM is still decoded
        self.e.turbo.put(self)

    def _flush(self, w):
        moon = w.flush()
        self.moon = moon or self.partial
        if moon:
            self.partial = moon
        if w.dead:
            self.e.pool.drop(w)
        else:
            self.e.pool.release(w)

    def cancel(self):
        with self.lock:
            was = self.state
            self.state = 'cancelled'
            self.pcm.clear()
            w, self.worker = self.worker, None
        if w is not None:
            self.e.pool.drop(w)  # mid-stream worker: restart cleanly rather than reuse
        self.e.unspool(self)
        self.done.set()
        return was

    def confirmed(self):
        """Live corrections: the final engine's text for the stretches decoded so far (transcribe while recording), in
        order and only up to the first one still pending, so it always covers the take from its start. '' when the take
        is not streaming (off, or a stretch failed: it gets a whole pass at release, and the preview alone is shown)."""
        if not self.stream:
            return ''
        text, prev_forced = '', False
        for sg in list(self.segs):
            if sg.text is None:
                break
            text = _join(text, sg.text, prev_forced)
            prev_forced = sg.forced
        return text

    def info(self):
        d = {'take_id': self.id, 'state': self.state, 'partial': self.partial, 'live': bool(self.live and self.state == 'recording')}
        if self.full:
            d['full'] = True
        if self.auto_ended:
            d.update(auto_ended=True, have=self.have())  # a client holding more than `have` should /recover
        if self.state in ('recording', 'queued', 'finalizing'):
            c = self.confirmed()
            if c:
                d['confirmed'] = c
        if self.state in ('done', 'error'):
            d.update(text=self.text, source=self.source)
            if self.engine and self.source == 'turbo':
                d['engine'] = self.engine
            if self.error:
                d['error'] = self.error
        if self.state == 'queued':
            d['position'] = self.e.turbo.position(self)
        if self.state in ('queued', 'finalizing'):
            try:
                d['eta_ms'] = int(self.e.turbo.eta(self) * 1000)
            except Exception:
                pass  # an estimate is cosmetic; never fail a status poll over it
        return d


class Seg:
    """One finished stretch of a still-recording take, decoded on the turbo FIFO (transcribe while recording)."""

    def __init__(self, take, a, b, forced):
        self.take, self.a, self.b, self.forced = take, a, b, forced
        self.text = None          # None = not decoded (yet, or failed)
        self.route = None         # (backend, model) that decoded it

    @property
    def audio_s(self):
        return (self.b - self.a) / 32000


class FinalBackend:
    """One final-pass engine. run() is called on the turbo FIFO thread, one take at a time, and returns the text.

    run(take, path, model, cap, job=None) must: honour the wall-clock cap (raise TimeoutError('timeout')), report
    progress through turbo._progress(take, key) where it can (unless job['quiet']), and call turbo._learn(key, ...)
    with its timings. job (transcribe while recording): {'key': timing-model key, 'quiet': no progress events}.
    """
    name = ''
    whisper = True            # decodes in 30 s windows (drives the ETA model)

    def __init__(self, turbo):
        self.t = turbo

    def is_warm(self, model):
        return False

    def wedged(self):
        return False

    def prewarm(self, model):
        pass

    def shutdown(self):
        pass


class InProcessFasterWhisper(FinalBackend):
    """faster-whisper via the vendored vendor/local_stt.py, inside the Hermes process (the original final pass).

    Honest limitation: Python cannot kill a thread, so a wedged decode keeps running (and keeps holding the vendored
    single-slot SLOT) until it returns on its own, if ever. We cope with that by:
      - giving up on THIS take ('timeout') and moving on with the queue;
      - remembering the thread in self.stuck -> health() reports turbo 'wedged';
      - while wedged, later takes wait only WEDGED_SLOT_TIMEOUT_S for the slot and then fail as 'busy'
        (falling back to the preview text when there is one) instead of 180 s each;
      - the stuck thread releases the slot in its own finally, so if it ever finishes, turbo recovers.
    """
    name = 'faster-whisper'

    def __init__(self, turbo):
        super().__init__(turbo)
        self.warm = set()
        self.stuck = []
        self.lock = threading.Lock()

    def is_warm(self, model):
        return model in self.warm and bool(getattr(_local(), '_MODELS', None))

    def wedged(self):
        with self.lock:
            self.stuck = [t for t in self.stuck if t.is_alive()]
            return bool(self.stuck)

    def _locked(self, take, path, model, job):
        local = _local()
        cfg = self.t.settings_for(take, model=model)
        self.t.ran = True
        t0 = time.monotonic()
        local.load_model(_home(), cfg)  # cached after the first call; timed separately so loads don't skew the rate
        t1 = time.monotonic()
        speech = {}
        key = job.get('key') or self.name
        cb = (lambda ev, v: None) if job.get('quiet') else self.t._progress(take, key)

        def prog(ev, v):
            if ev == 'speech_s':
                speech['s'] = float(v or 0)
            cb(ev, v)
        text = local.decode_local(path, owner_home=_home(), settings=cfg, max_seconds=600, progress=prog)
        self.warm.add(model)
        try:
            self.t._learn(self.name, t1 - t0, 0.0, 0.0)
            self.t._learn(key, 0.0, time.monotonic() - t1, speech.get('s', job.get('audio_s', self.t.audio_s(take))))
        except Exception:
            pass
        return text

    def run(self, take, path, model, cap, job=None):
        job = job or {}
        local = _local()
        wait = WEDGED_SLOT_TIMEOUT_S if self.wedged() else TURBO_SLOT_TIMEOUT_S
        if not local.SLOT.acquire(timeout=wait):
            raise RuntimeError('busy')
        box = {}

        def work():
            # SLOT is a plain threading.Lock, so releasing it from this thread is legal.
            try:
                box['text'] = self._locked(take, path, model, job)
            except BaseException as ex:  # noqa: BLE001 - surfaced to the FIFO thread via box
                box['err'] = ex
            finally:
                local.SLOT.release()

        th = threading.Thread(target=work, daemon=True, name=f'better-voice-decode-{take.id}')
        try:
            th.start()
        except Exception:
            local.SLOT.release()
            raise
        th.join(cap)
        if th.is_alive():
            with self.lock:
                self.stuck.append(th)
            raise TimeoutError('timeout')
        if 'err' in box:
            raise box['err']
        return box.get('text', '')


def _wav_ok(path):
    try:
        with wave.open(str(path)) as w:
            return w.getframerate() == 16000 and w.getnchannels() == 1 and w.getsampwidth() == 2
    except Exception:
        return False


def _clean_env():
    env = {k: v for k, v in os.environ.items() if k not in ('PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV')}
    env.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1', TOKENIZERS_PARALLELISM='false')
    return env


def _ffmpeg():
    """The ffmpeg command, or None. A gateway started by launchd/systemd may not have Homebrew's bin on its PATH."""
    import shutil
    return shutil.which('ffmpeg') or next(
        (p for p in ('/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg') if os.access(p, os.X_OK)), None)


def _ffmpeg_pcm(path, max_seconds):
    """Any audio file -> 16 kHz mono s16le bytes through the ffmpeg command: vendor/local_stt.pcm() without av, same limits."""
    exe = _ffmpeg()
    if exe is None:
        raise RuntimeError('cannot read this audio format: install ffmpeg (or av and numpy in the Hermes environment)')
    p = Path(path).resolve()
    if not p.is_file() or not 0 < p.stat().st_size <= _local().MAX_BYTES:
        raise ValueError('invalid audio')
    try:
        r = subprocess.run([exe, '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe', '-i', f'file:{p}',
                            '-map', '0:a:0', '-t', str(max_seconds + 1), '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1'],
                           stdin=subprocess.DEVNULL, capture_output=True, timeout=120, env=_clean_env())
    except subprocess.TimeoutExpired:
        raise RuntimeError('ffmpeg took too long to read this audio') from None
    if r.returncode != 0:
        _log.warning('ffmpeg could not read an audio file: %s', r.stderr.decode('utf-8', 'replace').strip()[-300:])
        raise RuntimeError('ffmpeg could not read this audio')
    if len(r.stdout) > max_seconds * 32000:
        raise ValueError('audio too long')
    return r.stdout


class _EngineGone(RuntimeError):
    """The shared engine's connection ended mid-take (daemon or worker died)."""


class SubprocessFinal(FinalBackend):
    """A final-pass engine in its own plugin-owned venv: one persistent worker process, JSON lines both ways.

    in : {"id", "wav" (16 kHz mono s16 path), "language", "prompt", "no_speech_threshold", "logprob_threshold"}
    out: {"t":"ready","load_s"} once (after a warm-up decode) | {"t":"progress","id","ev","v"} |
         {"t":"result","id","text","decode_s","speech_s"} | {"t":"error","id","msg"}
    A take that blows its cap kills the worker (no wedged thread: the next take respawns it). A worker that dies or
    fails to start raises, and Turbo falls back to in-process faster-whisper, then the preview text."""

    def __init__(self, turbo, name):
        super().__init__(turbo)
        bk = _backends()
        self.name = name
        self.e = bk.FINAL[name]
        self.whisper = bool(self.e.get('whisper'))
        self.proc = None
        self.model = None
        self.q = None
        self.seq = 0
        self.tail = []
        self.lock = threading.Lock()      # spawn/kill
        self.prewarming = False
        self.busy = 0                     # takes / stretches inside run() (idle unload never kills a busy worker)
        self.last_used = time.monotonic()

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def is_warm(self, model):
        return self.alive() and self.model == model

    def _reader(self, proc, q):
        try:
            for line in proc.stdout:
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if isinstance(msg, dict):
                    q.put(msg)
        except Exception:
            pass
        finally:
            q.put({'t': 'eof'})

    def _drain(self, proc):
        try:
            for line in proc.stderr:
                s = line.decode('utf-8', 'replace').rstrip()
                if s:
                    self.tail = (self.tail + [s])[-20:]
                    _log.debug('%s worker: %s', self.name, s)
        except Exception:
            pass

    def command(self, model):
        """(argv, cwd) of the worker for `model`."""
        bk = _backends()
        rt = _ert()
        py = bk.venv_python(rt, self.e['venv'])
        script = PLUGIN_DIR / self.e['worker']
        mdir = bk.model_dir(rt, 'final', self.name, model)
        if not (py.exists() and script.exists() and bk.model_installed(rt, 'final', self.name, model)):
            raise RuntimeError(f'{self.name} runtime missing')
        return [str(py), '-I', str(script), str(mdir)], str(mdir)

    def _spawn(self, model):
        """Start a worker for `model` (or attach to the shared engine's) and wait for its warm-up. Caller holds
        self.lock. Returns seconds taken."""
        self._kill_locked()
        cmd, cwd = self.command(model)
        t0 = time.monotonic()
        self.tail = []
        proc = _open_proc('final', cmd, cwd) or subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0, env=_clean_env(), cwd=cwd)
        q = queue.Queue()
        threading.Thread(target=self._reader, args=(proc, q), daemon=True, name=f'better-voice-{self.name}-out').start()
        threading.Thread(target=self._drain, args=(proc,), daemon=True, name=f'better-voice-{self.name}-err').start()
        deadline = t0 + FINAL_START_TIMEOUT_S
        while True:
            try:
                msg = q.get(timeout=max(0.05, deadline - time.monotonic()))
            except queue.Empty:
                msg = {'t': 'eof', 'msg': 'start timeout'}
            if msg.get('t') == 'ready':
                break
            if msg.get('t') in ('eof', 'error') or time.monotonic() > deadline:
                self._kill_proc(proc)
                raise RuntimeError(f'{self.name} worker failed to start: {msg.get("msg") or (self.tail[-1] if self.tail else "exited")}')
        self.proc, self.q, self.model = proc, q, model
        self.last_used = time.monotonic()
        dt = time.monotonic() - t0
        _log.info('%s worker ready (%s) in %.2fs%s', self.name, model, dt, ' (shared engine)' if getattr(proc, 'shared', False) else '')
        try:
            self.t._learn(self.name, dt, 0.0, 0.0)  # learn the cold-start cost here: prewarm spawns are timed too
        except Exception:
            pass
        return dt

    @staticmethod
    def _kill_proc(proc):
        if proc is None or proc.poll() is not None:
            return
        try:
            proc.stdin.close()
        except Exception:
            pass
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    def _kill_locked(self):
        proc, self.proc, self.q, self.model = self.proc, None, None, None
        self._kill_proc(proc)

    def kill(self):
        with self.lock:
            self._kill_locked()

    def ensure(self, model):
        with self.lock:
            if self.is_warm(model):
                return 0.0
            return self._spawn(model)

    def prewarm(self, model):
        if self.is_warm(model):
            self.last_used = time.monotonic()   # a take is starting: not idle
            return
        if self.prewarming:
            return
        self.prewarming = True

        def go():
            try:
                self.ensure(model)
            except Exception as ex:
                _log.info('prewarm of %s failed (%r); the take will fall back', self.name, ex)
            finally:
                self.prewarming = False
        threading.Thread(target=go, daemon=True, name=f'better-voice-{self.name}-prewarm').start()

    def _wav_for(self, take, path):
        """The worker reads 16 kHz mono s16 WAV only (no ffmpeg in its venv). Anything else is converted here with the
        vendored av-based reader, or the ffmpeg command where av is not installed (mlx-only installs).
        Returns (path, tmp_to_delete_or_None)."""
        if _wav_ok(path):
            return path, None
        import tempfile
        try:
            audio = _local().pcm(path, 600)  # float32 mono 16 kHz; needs av and numpy (Hermes env)
            import numpy as np
            pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype('<i2').tobytes()
        except ImportError:
            pcm = _ffmpeg_pcm(path, 600)
        fd, tmp = tempfile.mkstemp(suffix='.wav')
        os.close(fd)
        _write_wav(tmp, pcm)
        return tmp, tmp

    def idle_unload(self, idle_s):
        """Let go of the worker if it has been idle for idle_s seconds (with the shared engine: close this profile's
        connection; the model unloads once no profile holds one). The next take's prewarm loads it again."""
        with self.lock:
            if self.busy or self.prewarming or not self.alive() or time.monotonic() - self.last_used < idle_s:
                return False
            _log.info('%s worker idle for %.0f min; letting go of it to free memory (loads again when you next record)',
                      self.name, (time.monotonic() - self.last_used) / 60)
            self._kill_locked()
            return True

    def run(self, take, path, model, cap, job=None):
        with self.lock:
            self.busy += 1
        try:
            t0 = time.monotonic()
            try:
                return self._run(take, path, model, cap, job or {})
            except _EngineGone:
                # the shared engine went away under this take (crashed / was killed): it is restarted transparently,
                # and this take is retried once on it before the fallback chain is used
                left = cap - (time.monotonic() - t0)
                if left < 5:
                    raise
                _log.warning('%s: the shared engine went away during take %s; retrying it once', self.name, take.id)
                return self._run(take, path, model, left, job or {})
        finally:
            with self.lock:
                self.busy -= 1
                self.last_used = time.monotonic()

    def _run(self, take, path, model, cap, job):
        deadline = time.monotonic() + cap
        wav, tmp = self._wav_for(take, path)
        try:
            opts = self.t.settings_for(take)
            self.ensure(model)
            self.t.ran = True
            with self.lock:
                proc, q = self.proc, self.q
                self.seq += 1
                rid = self.seq
            if proc is None:
                raise RuntimeError(f'{self.name} worker gone')
            req = {'id': rid, 'wav': str(wav), 'language': opts.get('language'), 'prompt': opts.get('initial_prompt'),
                   'no_speech_threshold': opts.get('no_speech_prob_threshold'), 'logprob_threshold': opts.get('logprob_threshold')}
            t1 = time.monotonic()
            try:
                proc.stdin.write((json.dumps(req) + '\n').encode())
            except Exception as ex:
                self.kill()
                raise RuntimeError(f'{self.name} worker write failed: {ex!r}')
            key = job.get('key') or self.name
            cb = (lambda ev, v: None) if job.get('quiet') else self.t._progress(take, key)
            while True:
                left = deadline - time.monotonic()
                if left <= 0:
                    _log.warning('%s: take %s blew its %.0fs cap; killing the worker (respawns on the next take)', self.name, take.id, cap)
                    self.kill()
                    raise TimeoutError('timeout')
                try:
                    msg = q.get(timeout=min(left, 1.0))
                except queue.Empty:
                    continue
                t = msg.get('t')
                if t == 'eof':
                    self.kill()
                    if getattr(proc, 'shared', False):
                        raise _EngineGone(f'{self.name}: the shared engine closed the connection')
                    raise RuntimeError(f'{self.name} worker exited: {self.tail[-1] if self.tail else "no output"}')
                if msg.get('id') != rid:
                    continue
                if t == 'progress':
                    try:
                        cb(msg.get('ev'), msg.get('v'))
                    except Exception:
                        pass
                elif t == 'result':
                    dec = time.monotonic() - t1
                    speech = msg.get('speech_s')
                    try:
                        self.t._learn(key, 0.0, dec, float(speech) if speech is not None else job.get('audio_s', self.t.audio_s(take)))
                    except Exception:
                        pass
                    return msg.get('text') or ''
                elif t == 'error':
                    raise RuntimeError(f'{self.name}: {msg.get("msg") or "error"}')
        finally:
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass

    def shutdown(self):
        self.kill()


class Turbo:
    """The final pass: one FIFO thread; each take goes to its FinalBackend (see _final_chain), with fallbacks."""

    def __init__(self, engine):
        self.e = engine
        self.q = queue.Queue()
        self.t = None
        self.lock = threading.Lock()
        self.ran = False
        self.backends = {'faster-whisper': InProcessFasterWhisper(self)}
        # Progress estimate, learned on this machine per backend: {name: {hist, rate, base, load_s}}.
        #   hist: recent warm decodes [(audio_s, decode_s)], fitted to decode = base * windows + rate * audio
        #   (Whisper backends: windows = 30 s windows; other backends: windows = 1, i.e. a plain linear fit).
        self.tm = {}
        self.active = None        # backend of the running / most recent final pass
        self.cur = None           # take currently decoding
        self.cur_seg = None       # (Seg, started, estimate) of the stretch currently decoding
        self.recent = []          # recent takes {audio, predicted, actual, backend} for accuracy checks (eta.json)
        self._restore()

    # ---- backends ----
    def backend(self, name):
        with self.lock:
            b = self.backends.get(name)
            if b is None:
                b = self.backends[name] = SubprocessFinal(self, name)
            return b

    def route(self, take):
        return _final_chain(take.model, take.prompt, take.language)

    def settings_for(self, take, model='large-v3-turbo'):
        """language / prompt / thresholds for a take, validated by the vendored settings() (same rules for every engine)."""
        from hermes_cli.config import load_config_readonly
        root = copy.deepcopy(load_config_readonly())
        root.setdefault('stt', {})['provider'] = 'local'
        cfg = _local().settings(root, model=model, language=take.language, prompt=take.prompt,
                                prompt_present=isinstance(take.prompt, str))
        if cfg is None:
            raise RuntimeError('stt_unavailable')
        if not cfg.get('language'):
            cfg['language'] = _setup_language() or None   # config has none: the language setup recorded, if any
        return cfg

    def _retire(self, chain):
        """Config switched engines: stop subprocess workers this take's chain no longer uses (frees their memory)."""
        keep = {n for n, _ in chain or []}
        with self.lock:
            idle = [b for n, b in self.backends.items() if n not in keep and isinstance(b, SubprocessFinal)]
        for b in idle:
            if b.alive():
                _log.info('final engine switched away from %s; stopping its worker', b.name)
                b.kill()

    def prewarm(self):
        """A take started recording: get its final engine loaded while the user talks (subprocess engines only)."""
        try:
            chain = _final_chain()
            if chain and chain[0][0] != 'faster-whisper':
                self.backend(chain[0][0]).prewarm(chain[0][1])
        except Exception:
            pass

    def touch(self):
        """A take started: loaded subprocess final workers are in use again (their idle clock restarts now, before
        the prewarm thread gets to them)."""
        with self.lock:
            bs = [b for b in self.backends.values() if isinstance(b, SubprocessFinal)]
        now = time.monotonic()
        for b in bs:
            if b.alive():
                b.last_used = now

    def idle_unload(self, busy=False):
        """Sweeper tick: let go of subprocess final workers idle longer than _idle_unload_s() (never while a take is
        recording or queued: that take's prewarm already counted on the worker)."""
        try:
            idle_s = _idle_unload_s()
        except Exception:
            return
        if idle_s <= 0 or busy or not self.q.empty() or self.cur_seg is not None:
            return
        with self.lock:
            bs = [b for b in self.backends.values() if isinstance(b, SubprocessFinal)]
        for b in bs:
            b.idle_unload(idle_s)

    def shutdown(self):
        with self.lock:
            bs = list(self.backends.values())
        for b in bs:
            try:
                b.shutdown()
            except Exception:
                pass

    # ---- timing state per backend ----
    def _st(self, name):
        st = self.tm.get(name)
        if st is None:
            st = self.tm[name] = {'hist': [], 'rate': None, 'base': None, 'load_s': None}
        return st

    @staticmethod
    def _reg(name):
        """Registry entry for a timing key ('mlx-whisper' or 'mlx-whisper+stream')."""
        return _backends().FINAL.get((name or '').split('+')[0]) or {}

    def _whisper(self, name):
        return bool(self._reg(name).get('whisper', True))

    def _has_vad(self, name):
        """The engine skips non-speech before decoding (faster-whisper's Silero VAD, unless stt.local.vad is false)."""
        if not self._reg(name).get('vad'):
            return False
        loc = _stt_section().get('local')
        return not (isinstance(loc, dict) and loc.get('vad') is False)

    def _speech(self, take, name, a=0):
        """Expected seconds the engine actually decodes from PCM byte offset a: for a VAD engine, the energy VAD's
        padded speech length (0 = a silent take); otherwise None (the engine decodes all the audio)."""
        if take.vad is None or not self._has_vad(name):
            return None
        return take.vad.speech_s(a)

    def _defaults(self, name):
        est = self._reg(name).get('est') or {}
        return est.get('window_s', EST_BASE_DEFAULT_S), est.get('load_s', EST_LOAD_DEFAULT_S)

    def _rate0(self, name):
        """First-guess extra seconds per speech second (before the fit has enough spread to measure it)."""
        e = self._reg(name)
        return (e.get('est') or {}).get('rate', EST_RATE_DEFAULT if self._whisper(name) else 0.0)

    # legacy single-backend views (tests and logs read these): the active backend's fit
    @property
    def base(self):
        return self._st(self.active or 'faster-whisper')['base']

    @property
    def rate(self):
        return self._st(self.active or 'faster-whisper')['rate']

    @property
    def hist(self):
        return self._st(self.active or 'faster-whisper')['hist']

    @property
    def load_s(self):
        return self._st(self.active or 'faster-whisper')['load_s']

    # ---- persisted timing model (survives gateway restarts) ----
    @staticmethod
    def _eta_path():
        return _rt() / 'eta.json'

    def _restore(self):
        try:
            d = json.loads(self._eta_path().read_text())
        except Exception:
            return  # no file yet / unreadable: start from the default guesses
        # top level = faster-whisper (the pre-registry format, still readable by older versions); others under 'backends'
        blocks = {'faster-whisper': d}
        for k, v in (d.get('backends') or {}).items():
            if isinstance(v, dict) and k != 'faster-whisper':
                blocks[k] = v
        for name, b in blocks.items():
            try:
                st = self._st(name)
                st['hist'] = [(float(a), float(s)) for a, s in b.get('hist', []) if float(s) >= EST_MIN_DECODE_S][-EST_HIST:]
                if isinstance(b.get('load_s'), (int, float)):
                    st['load_s'] = float(b['load_s'])
                self._fit(name)
            except Exception:
                continue
        self.recent = [r for r in d.get('recent', []) if isinstance(r, dict)][-EST_RECENT:]

    def _save(self):
        try:
            p = self._eta_path()
            p.parent.mkdir(parents=True, exist_ok=True)
            fw = self._st('faster-whisper')
            out = {'hist': fw['hist'], 'load_s': fw['load_s'], 'rate': fw['rate'], 'base': fw['base'], 'recent': self.recent,
                   'backends': {n: {k: st[k] for k in ('hist', 'load_s', 'rate', 'base')}
                                for n, st in self.tm.items() if n != 'faster-whisper' and st['hist']}}
            tmp = p.with_suffix('.tmp')
            tmp.write_text(json.dumps(out))
            os.replace(tmp, p)
        except Exception:
            pass

    def _win(self, name, a):
        return self.windows(a) if self._whisper(name) else 1

    def _fit(self, name):
        """Fit decode = per_window * windows + rate * seconds (least squares, no intercept). For non-Whisper backends
        windows is 1, so per_window is the fixed per-take cost and this is an ordinary linear fit."""
        st = self._st(name)
        h = st['hist']
        if not h:
            return
        X = [(self._win(name, a), a) for a, _ in h]
        y = [s for _, s in h]
        s11 = sum(w * w for w, _ in X); s12 = sum(w * a for w, a in X); s22 = sum(a * a for _, a in X)
        b1 = sum(w * v for (w, _), v in zip(X, y)); b2 = sum(a * v for (_, a), v in zip(X, y))
        det = s11 * s22 - s12 * s12
        n = len(h)
        spread = sum((a - s12 / s11) ** 2 for _, a in X) / n if s11 else 0
        if n >= 3 and det > 1e-9 and spread >= 4.0:
            per = (b1 * s22 - b2 * s12) / det
            rate = (s11 * b2 - s12 * b1) / det
            if per > 0.01 and 0 <= rate < 1:
                st['base'], st['rate'] = min(per, 60.0), rate
                return
        # too few / too similar takes: keep the default per-second cost, the rest is per-window
        rate = self._rate0(name)
        st['rate'] = rate
        st['base'] = max(0.01, sum(v - rate * a for (w, a), v in zip(X, y)) / sum(w for w, _ in X))

    # ---- progress estimate (cosmetic: drives the desktop row's loading bar) ----
    @staticmethod
    def audio_s(take):
        if take.ext_path is not None:
            try:
                return max(0, os.path.getsize(take.ext_path) - 44) / 32000
            except OSError:
                return 0.0
        return len(take.pcm) / 32000

    @staticmethod
    def windows(audio):
        """Whisper decodes in 30 s windows; each costs about the same regardless of how much speech is in it."""
        return max(1, -(-int(audio * 1000) // 30000))

    def decode_est(self, audio, speech=None, backend=None):
        name = backend or self.active or 'faster-whisper'
        st = self._st(name)
        if st['base'] is None and '+' in name:
            st = self._st(name.split('+')[0])   # no stretch decodes measured yet: the engine's whole-take fit
        dwin, _ = self._defaults(name)
        rate = st['rate'] if st['rate'] is not None else self._rate0(name)
        win = st['base'] if st['base'] is not None else dwin
        a = audio if speech is None else (min(speech, audio) if audio else speech)
        return win * self._win(name, a) + rate * a

    def _cold(self, name, model, loading=None):
        """The cold-load cost of (name, model) unless it is warm or (eta of a queue) an earlier job in `loading` pays it."""
        if self.backend(name).is_warm(model) or (loading is not None and (name, model) in loading):
            return 0.0
        if loading is not None:
            loading.add((name, model))
        st = self._st(name)
        return st['load_s'] if st['load_s'] is not None else self._defaults(name)[1]

    def _tail_est(self, take, name):
        """Release cost of a take whose stretches were decoded while recording: only the tail (or ~0 if it is silent)."""
        tail = max(0, len(take.pcm) - take.committed)
        if tail < 0.2 * 32000 or take.vad.voiced_s(take.committed) < 0.1:
            return 0.02            # silent tail: not decoded at all
        sp = self._speech(take, name, take.committed)
        if sp is not None and sp < EST_NO_SPEECH_S:
            return EST_EMPTY_S
        return self.decode_est(tail / 32000, sp, backend=self.skey(name))

    def _est_for(self, take, name, model, loading=None):
        """Decode estimate on (name, model), plus the cold load unless it is warm or (eta of a queue) an earlier take
        in `loading` already pays for that load."""
        if take.segs and take.stream:
            return self._tail_est(take, name) + self._cold(name, model, loading)
        sp = self._speech(take, name)
        if sp is not None and sp < EST_NO_SPEECH_S:
            return EST_EMPTY_S + self._cold(name, model, loading)   # nothing for the VAD to pass on: ~instant
        s = self.decode_est(self.audio_s(take), sp, backend=name)
        return s + self._cold(name, model, loading)

    def estimate(self, take, loading=None):
        """Expected seconds for take's whole final pass (load if cold + decode) on the engine it will use."""
        chain = getattr(take, 'route', None) or self.route(take)
        if not chain:
            return self.decode_est(self.audio_s(take), backend='faster-whisper')
        return self._est_for(take, *chain[0], loading=loading)

    def _progress(self, take, name):
        """Mid-pass correction: speech length (after VAD where the engine has one), then window/segment completions."""
        st = {'win': 1, 'done': 0, 'last': None}
        whisper = self._whisper(name)

        def cb(ev, v):
            now = time.monotonic()
            el = now - (take.fin_at or now)
            if ev == 'speech_s':
                sp = float(v or 0)
                st['win'] = self.windows(sp) if whisper else 1
                st['t0'] = now
                take.est_s = el + (EST_EMPTY_S if (sp < EST_NO_SPEECH_S and self._has_vad(name))
                                   else self.decode_est(0, sp, backend=name))
                return
            if ev == 'window':  # exact: v = [done, total] (subprocess Whisper workers)
                done, total = (list(v) + [0, 0])[:2] if isinstance(v, (list, tuple)) else (0, 0)
                if done and total:
                    per = (now - st.get('t0', now - el)) / done
                    left = max(0, total - done)
                    take.est_s = el + (per * left if left else 0.15)
                return
            # segments of one window arrive together; a gap means another window finished
            if st['last'] is None or now - st['last'] > 0.3:
                st['done'] += 1
                per = (now - st.get('t0', now - el)) / st['done']
                left = max(0, st['win'] - st['done'])
                take.est_s = el + (per * left if left else 0.15)
            st['last'] = now
        return cb

    def eta(self, take):
        """Seconds until take should be done: what's left of the running decode + everything queued ahead + its own."""
        now = time.monotonic()
        if take.state == 'finalizing':
            return max(0.0, (take.est_s or 0) - (now - (take.fin_at or now)))
        left = 0.0
        loading = set()           # a cold engine is loaded once for the whole queue, not once per queued take
        cur = self.cur
        if cur is not None and cur is not take and cur.state == 'finalizing':
            left += max(0.0, (cur.est_s or 0) - (now - (cur.fin_at or now)))
            loading.update((cur.route or [])[:1])
        cs = self.cur_seg
        if cs is not None:
            left += max(0.0, cs[2] - (now - cs[1]))
        with self.q.mutex:
            ahead = list(self.q.queue)
        for t in ahead:
            if t is take:
                break
            if isinstance(t, Seg):
                if t.take.state != 'cancelled' and t.take.stream:
                    chain = getattr(t.take, 'route', None) or self.route(t.take)
                    if chain:
                        left += self.decode_est(t.audio_s, backend=self.skey(chain[0][0])) + self._cold(*chain[0], loading)
            elif t.state != 'cancelled':
                left += self.estimate(t, loading)
        return left + self.estimate(take, loading)

    @staticmethod
    def _ewma(old, new, a=0.35):
        return new if old is None else old * (1 - a) + new * a

    def _learn(self, name, load_s, dec_s, audio):
        st = self._st(name)
        if load_s > 0.4:
            st['load_s'] = self._ewma(st['load_s'], load_s)
        if audio > 0.2 and dec_s >= EST_MIN_DECODE_S:  # (a ~0 s decode found no speech: it says nothing about speed)
            st['hist'] = (st['hist'] + [(round(audio, 3), round(dec_s, 3))])[-EST_HIST:]  # audio = speech after VAD
            self._fit(name)

    def _record(self, take, ok):
        """After a final pass: log predicted vs actual, keep the last few for accuracy checks, persist."""
        try:
            actual = time.monotonic() - (take.fin_at or time.monotonic())
            pred = take.est_s or 0.0
            audio = self.audio_s(take)
            _log.info('final pass %s [%s]: audio %.1fs predicted %.2fs actual %.2fs (%+.0f%%)%s', take.id, take.engine or '?',
                      audio, pred, actual, (pred - actual) / actual * 100 if actual > 0 else 0, '' if ok else ' [failed]')
            if ok:
                self.recent = (self.recent + [{'audio': round(audio, 2), 'predicted': round(pred, 2), 'actual': round(actual, 2),
                                               'backend': take.engine, 'mode': 'stream' if take.segs else 'whole',
                                               'at': int(time.time())}])[-EST_RECENT:]
            self._save()
        except Exception:
            pass

    def position(self, take):
        """Takes (not stretches) queued ahead of take."""
        with self.q.mutex:
            ahead = list(self.q.queue)
        n = 0
        for t in ahead:
            if t is take:
                break
            n += isinstance(t, Take) and t.state != 'cancelled'
        return n

    def put(self, take):
        with self.lock:
            if self.t is None or not self.t.is_alive():
                self.t = threading.Thread(target=self._run, daemon=True, name='better-voice-turbo')
                self.t.start()
        self.q.put(take)

    def wedged(self):
        return any(b.wedged() for b in list(self.backends.values()))

    @staticmethod
    def cap_seconds(take):
        if take.ext_path is not None:
            try:
                secs = max(0, os.path.getsize(take.ext_path) - 44) / 32000  # rough; any codec is fine for a cap
            except OSError:
                secs = 0
        else:
            secs = len(take.pcm) / 32000
        return max(TURBO_CAP_MIN_S, TURBO_CAP_MULT * secs + TURBO_CAP_PAD_S)

    def _decode(self, take):
        """Decode one take: its engine first, then the fallbacks in take.route. Each attempt has the per-take cap.
        A timeout is final (no fallback: the take already waited the whole cap) -> preview text, as before."""
        import tempfile
        chain = take.route or []
        if not chain:
            raise RuntimeError('stt_unavailable')
        if take.segs:
            if take.stream and all(sg.text is not None and sg.route == chain[0] for sg in take.segs):
                try:
                    return self._finish_stream(take, *chain[0])
                except TimeoutError:
                    raise
                except Exception as ex:  # noqa: BLE001
                    _log.warning('final pass %s: tail on %s failed (%r); decoding the whole take instead', take.id, chain[0][0], ex)
                    chain = chain[1:] or chain
            else:
                _log.info('final pass %s: a stretch was not decoded on %s; decoding the whole take', take.id, chain[0][0])
            take.segs = []            # the ETA (and anything else) now treats it as a whole-take pass
            now = time.monotonic()
            take.est_s = (now - (take.fin_at or now)) + self._est_for(take, *chain[0])
        path, tmp = take.ext_path, None
        if path is None:
            path = str(_rt() / 'spool' / f'{take.id}.wav')
            if not os.path.exists(path):  # spool failed earlier: decode from memory
                fd, tmp = tempfile.mkstemp(suffix='.wav')
                os.close(fd)
                _write_wav(tmp, bytes(take.pcm))
                path = tmp
        try:
            err = None
            for i, (name, model) in enumerate(chain):
                if take.state == 'cancelled':
                    return ''
                if i:
                    _log.warning('final pass %s: %s failed (%r); falling back to %s', take.id, chain[i - 1][0], err, name)
                    now = time.monotonic()
                    take.est_s = (now - (take.fin_at or now)) + self._est_for(take, name, model)
                self.active = name
                take.engine = name
                take.engine_model = model or ''
                try:
                    return self.backend(name).run(take, path, model, self.cap_seconds(take))
                except TimeoutError:
                    raise
                except Exception as ex:  # noqa: BLE001
                    err = ex
            raise err
        finally:
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass

    # ---- transcribe while recording ----
    @staticmethod
    def skey(name):
        """Timing-model key for stretch / tail decodes (their own fit: short, one window each)."""
        return f'{name}+stream'

    def _decode_pcm(self, take, pcm, name, model, job):
        import tempfile
        fd, tmp = tempfile.mkstemp(suffix='.wav')
        os.close(fd)
        try:
            os.chmod(tmp, 0o600)
            _write_wav(tmp, pcm)
            secs = len(pcm) / 32000
            cap = max(TURBO_CAP_MIN_S, TURBO_CAP_MULT * secs + TURBO_CAP_PAD_S)
            return self.backend(name).run(take, tmp, model, cap, dict(job, audio_s=secs))
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass

    def _run_seg(self, seg):
        """Decode one finished stretch while its take is still recording (or queued behind it)."""
        take = seg.take
        if take.state == 'cancelled' or not take.stream:
            return
        try:
            chain = self.route(take)
            if not chain:
                raise RuntimeError('stt_unavailable')
            self._retire(chain)
            name, model = chain[0]
            with take.lock:
                pcm = bytes(take.pcm[seg.a:seg.b])
            self.active = name
            self.cur_seg = (seg, time.monotonic(), self.decode_est(seg.audio_s, backend=self.skey(name)) + self._cold(name, model))
            text = self._decode_pcm(take, pcm, name, model, {'key': self.skey(name), 'quiet': True})
            seg.text, seg.route = text, (name, model)
        except Exception as ex:  # noqa: BLE001 - this take falls back to one whole pass at release
            take.stream = False
            _log.warning('take %s: decoding a stretch while recording failed (%r); it gets a whole pass at release', take.id, ex)
        finally:
            self.cur_seg = None

    def _finish_stream(self, take, name, model):
        """At release: the stretches are already decoded (they were ahead in the FIFO); decode only the tail."""
        take.engine = name
        text, prev_forced = '', False
        for sg in take.segs:
            text = _join(text, sg.text, prev_forced)
            prev_forced = sg.forced
        with take.lock:
            tail = bytes(take.pcm[take.committed:])
        if len(tail) >= 0.2 * 32000 and take.vad.voiced_s(take.committed) >= 0.1:
            self.active = name
            text = _join(text, self._decode_pcm(take, tail, name, model, {'key': self.skey(name)}), prev_forced)
        _log.info('final pass %s: %d stretch(es) decoded while recording + a %.1fs tail', take.id, len(take.segs), len(tail) / 32000)
        return text

    def _run(self):
        while True:
            take = self.q.get()
            if isinstance(take, Seg):
                try:
                    self._run_seg(take)
                except Exception:
                    pass
                continue
            if take.state == 'cancelled':
                continue
            try:
                take.route = self.route(take)
            except Exception:
                take.route = [('faster-whisper', take.model or 'large-v3-turbo')]
            try:
                take.est_s = self.estimate(take)
            except Exception:
                take.est_s = EST_BASE_DEFAULT_S
            self._retire(take.route)
            take.fin_at = time.monotonic()
            self.cur = take
            with take.lock:
                if take.state == 'cancelled':
                    continue
                take.state = 'finalizing'
            try:
                text = self._decode(take)
                self._record(take, True)
                with take.lock:
                    if take.state == 'cancelled':
                        continue
                    take.text = text
                    take.source = 'turbo'
                    take.state = 'done'
            except Exception as ex:
                if take.state == 'cancelled':
                    continue
                _log.warning('final transcription of take %s (engine=%s model=%r) failed (%r); falling back to the live preview text',
                             take.id, take.engine, take.model, ex, exc_info=True)
                err = 'timeout' if isinstance(ex, TimeoutError) else (str(ex) or 'transcription_failed')
                fallback = (take.moon or take.partial or '').strip()
                with take.lock:
                    if take.state == 'cancelled':
                        continue
                    if fallback and take.ext_path is None:
                        take.text, take.source, take.state = fallback, 'preview', 'done'
                        if err in ('timeout', 'busy'):
                            take.error = err  # done with preview text, but say why turbo did not run
                    else:
                        take.error = err
                        take.state = 'error'
            finally:
                with take.lock:
                    take.pcm.clear()
                if take.ext_path is None and take.state in ('done', 'error'):
                    _note_last(take)
                take.done.set()


def _write_wav(path, pcm):
    with wave.open(path, 'wb') as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(pcm)


class Engine:
    def __init__(self):
        self.pool = Pool()
        self.turbo = Turbo(self)
        self.takes = {}
        self.lock = threading.Lock()
        self.recover_lock = threading.Lock()
        self.stop = threading.Event()
        threading.Thread(target=self._sweeper, daemon=True, name='better-voice-sweep').start()
        try:
            self._reload_spool()
        except Exception:
            pass

    # ---- spool ----
    def spool_dir(self):
        d = _rt() / 'spool'
        d.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(d, 0o700)
        except OSError:
            pass
        return d

    def spool(self, take):
        p = self.spool_dir() / f'{take.id}.wav'
        fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'wb') as f:
            pass
        _write_wav(str(p), bytes(take.pcm))
        meta = self.spool_dir() / f'{take.id}.json'
        mfd = os.open(str(meta), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(mfd, 'w') as f:
            json.dump({'client_id': take.client_id, 'language': take.language, 'wall': take.wall}, f)

    def unspool(self, take):
        for ext in ('wav', 'json'):
            try:
                os.unlink(self.spool_dir() / f'{take.id}.{ext}')
            except OSError:
                pass

    def _reload_spool(self):
        d = self.spool_dir()
        now = time.time()
        for wav in sorted(d.glob('*.wav')):
            try:
                if now - wav.stat().st_mtime > SPOOL_TTL_S:
                    wav.unlink()
                    continue  # its .json goes below
                tid = wav.stem
                meta = {}
                mp = d / f'{tid}.json'
                if mp.exists():
                    meta = json.loads(mp.read_text())
                with wave.open(str(wav)) as w:
                    pcm = w.readframes(w.getnframes())
                t = Take(self, tid, client_id=meta.get('client_id', 'recovered'), language=meta.get('language'))
                t.pcm = bytearray(pcm)
                t.received = len(pcm)
                t.live = False
                if isinstance(meta.get('wall'), (int, float)):
                    t.wall = float(meta['wall'])  # keep the original creation time for ordered restore
                t.state = 'queued'
                self.takes[tid] = t
                self.turbo.put(t)
            except Exception:
                continue
        for mp in d.glob('*.json'):
            try:
                if not mp.with_suffix('.wav').exists():
                    mp.unlink()
            except OSError:
                continue

    # ---- takes ----
    def create(self, take_id=None, client_id='', language=None, prompt=None, preview=True):
        tid = take_id or f'stock-{uuid.uuid4().hex[:12]}'
        try:  # transcribe while recording for this take: Settings/config + the final engine it will use (outside the lock)
            ch = _final_chain(None, prompt, language)
            stream = _stream_state(ch[0][0] if ch else '')['effective']
        except Exception:
            stream = False
        with self.lock:
            t = self.takes.get(tid)
            if t is None:
                if len(self.takes) >= MAX_TAKES:
                    now = time.monotonic()
                    stale = [k for k, v in self.takes.items()
                             if v.state in ('done', 'error', 'cancelled') and now - v.created > RESULT_TTL_S]
                    for k in stale:
                        self.takes.pop(k, None)
                    if len(self.takes) >= MAX_TAKES:
                        raise RuntimeError('too_many_takes')
                t = Take(self, tid, client_id=client_id, language=language, prompt=prompt)
                t.stream = stream
                self.takes[tid] = t
                self._warm_up(t if preview else None)
        return t

    def recover(self, take_id, client_id, pcm):
        """Queue a take uploaded whole. One that is already queued, decoding or done with at least this much audio is
        returned as it is; any other (failed, cancelled, cut off) is replaced."""
        with self.recover_lock:
            t = self.get(take_id)
            if t is not None:
                if t.state in ('queued', 'finalizing', 'done') and len(pcm) <= t.have():
                    return t
                t.cancel()
                self.forget(take_id)
            t = self.create(take_id, client_id=client_id, preview=False)  # whole take: no live preview to load
            t.live = False
            t.pcm = bytearray(pcm)
            t.end()
            return t

    def _warm_up(self, take=None):
        """Load on demand: a take just started (key down), so load its models while the user talks: the live preview
        first (words appear sooner), then the final engine (once the preview is up, or after PREVIEW_FIRST_WAIT_S)."""
        self.turbo.touch()
        if take is None:
            self.turbo.prewarm()
            return
        with take.lock:
            go = take.live and take.worker is None and not take.attaching
            if go:
                take.attaching = True
                take.next_attach = time.monotonic() + 0.5

        def run():
            done = threading.Event()
            if go:
                def attach():
                    try:
                        take._attach()
                    finally:
                        done.set()
                threading.Thread(target=attach, daemon=True, name='better-voice-preview-load').start()
                done.wait(PREVIEW_FIRST_WAIT_S)
            self.turbo.prewarm()
        threading.Thread(target=run, daemon=True, name='better-voice-load').start()

    def keep_warm(self, load=False):
        """Hands-free mode: an open hands-free mic is active use even between takes. Restart the idle clock of every
        loaded model (idle preview workers and subprocess final workers), so Unload when idle never lets go of them
        mid-conversation; load=True (hands-free just turned on) also loads the final engine now, before the first take."""
        now = time.monotonic()
        with self.pool.lock:
            for w in self.pool.workers:
                if w.take is None:
                    w.last_used = now
        self.turbo.touch()
        if load:
            threading.Thread(target=self.turbo.prewarm, daemon=True, name='better-voice-handsfree-load').start()
        return {'ok': True, 'loading': bool(load)}

    def get(self, take_id):
        with self.lock:
            return self.takes.get(take_id)

    def forget(self, take_id):
        with self.lock:
            t = self.takes.pop(take_id, None)
        if t is not None:
            self.unspool(t)
        return t

    def list(self, client_id=None):
        with self.lock:
            ts = list(self.takes.values())
        out = []
        for t in ts:
            if client_id and t.client_id != client_id:
                continue
            # metadata + final text only; never audio
            out.append({'take_id': t.id, 'client_id': t.client_id, 'state': t.state,
                        'text': t.text if t.state == 'done' else '', 'created': t.wall})
        out.sort(key=lambda d: d['created'])
        return out

    def transcribe_file(self, path, language=None, model=None, prompt=None, timeout=300):
        """Stock provider.transcribe(file): runs through the same turbo FIFO, so paths never 'busy'-fail each other."""
        t = Take(self, f'file-{uuid.uuid4().hex[:12]}', language=language, prompt=prompt, model=model, ext_path=str(path))
        t.state = 'recording'
        t.end()
        if not t.done.wait(timeout):
            with t.lock:
                if t.state not in ('done', 'error'):  # else it finished just now
                    t.error = 'timeout'
                    t.cancel()  # skipped if still queued; a decode already running ends on its own, its text is dropped
        return t

    def health(self):
        turbo = 'wedged' if self.turbo.wedged() else ('loaded' if self.turbo.ran else 'cold')
        try:
            chain = _final_chain()
            final = chain[0][0] if chain else 'none'
        except Exception:
            final = 'unknown'
        try:
            preview = _preview_choice()[0]
        except Exception:
            preview = 'unknown'
        return {'ok': True, 'version': VERSION, 'worker': self.pool.status(),
                'turbo': turbo, 'queue': self.turbo.q.qsize(), 'final': final, 'preview': preview,
                'shared_engine': _shared_enabled(), 'update': update_info()}

    # ---- housekeeping ----
    def _sweeper(self):
        while not self.stop.wait(5):
            self.sweep()

    def sweep(self):
        """One housekeeping tick (every 5 s): end abandoned takes, drop old results, let go of idle models."""
        try:
            now = time.monotonic()
            with self.lock:
                ts = list(self.takes.values())
            for t in ts:
                if t.state == 'recording':
                    idle = now - t.last_io
                    if idle > AUTO_END_S:
                        t.end(auto=True)
                    elif idle > LIVE_IDLE_S and t.worker is not None:
                        t.detach()
                elif t.state in ('done', 'error', 'cancelled') and now - t.created > RESULT_TTL_S:
                    self.forget(t.id)
            self.pool.reap(idle_keep=1)
            busy = any(t.state in ('recording', 'queued', 'finalizing') for t in ts)
            self.turbo.idle_unload(busy=busy)
            idle_s = _idle_unload_s()
            if idle_s > 0 and not busy:
                self.pool.idle_unload(idle_s)
        except Exception:
            pass

    def shutdown(self):
        self.pool.shutdown()
        self.turbo.shutdown()


ENGINE = None
_ENGINE_LOCK = threading.Lock()


def get():
    global ENGINE
    with _ENGINE_LOCK:
        if ENGINE is None:
            ENGINE = Engine()
        return ENGINE
