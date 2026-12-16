"""Lower other audio while dictating: single-computer mode (the gateway runs on the computer you sit at).

plugin.js calls POST /duck/hold at the start of a take (and every second to renew the lease), then /duck/release.
The volume change is RELATIVE: `level` is a percentage of the current output volume, and the volume is never raised.

Restore guarantees:
- release: puts the original volume back;
- lease: no hold/renew for `lease_ms` (Hermes quit, renderer reloaded, network gone) restores by itself;
- crash: the original volume is written to a state file BEFORE lowering; the next start-up restores it;
- manual change: if the volume is no longer (within TOLERANCE of) the lowered value at restore time, the user changed
  it, so it is left alone.
macOS only (osascript `set volume output volume`); elsewhere every call is a no-op that reports `supported: false`.
"""
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

VERSION = 1
LEASE_DEFAULT_MS = 3000
LEASE_MIN_MS = 1000
LEASE_MAX_MS = 10000
LEVEL_MAX = 50          # the slider's range is 0-50 % of the current volume
TOLERANCE = 2           # volume steps: read-back quantisation (Bluetooth) is not a "user change"
OSA = '/usr/bin/osascript'


LIVE_STATE_S = 10       # a state file renewed this recently by a live process is that process's, not a crash


def _alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def supported():
    return sys.platform == 'darwin' and os.path.exists(OSA)


def _osa(script):
    r = subprocess.run([OSA, '-e', script], capture_output=True, text=True, timeout=5)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or 'osascript failed').strip()[:200])
    return r.stdout.strip()


def osa_get():
    """(volume 0-100 or None when the output device has no volume control, muted)."""
    out = _osa('get volume settings')
    vol, muted = None, False
    for part in out.split(','):
        k, _, v = part.strip().partition(':')
        if k == 'output volume' and v.strip().isdigit():
            vol = int(v.strip())
        elif k == 'output muted':
            muted = v.strip() == 'true'
    return vol, muted


def osa_set(v):
    _osa(f'set volume output volume {int(v)}')


def _default_state_path():
    try:
        from hermes_constants import get_hermes_home
        home = Path(get_hermes_home())
    except Exception:
        home = Path.home() / '.hermes'
    return home / 'better-voice' / 'duck-state.json'


def target_for(current, level):
    """The lowered volume for `level` % of `current`, or None if that would not be lower (never raise)."""
    if current is None or current <= 0:
        return None
    t = int(round(current * max(0, min(LEVEL_MAX, level)) / 100))
    return t if t < current else None


class Ducker:
    def __init__(self, get=osa_get, set_=osa_set, state_path=None, clock=time.monotonic, log=None):
        self.get, self.set, self.clock = get, set_, clock
        self.state_path = Path(state_path) if state_path else _default_state_path()
        self.log = log or (lambda msg: None)
        self.lock = threading.RLock()
        self.held = None        # {orig, ducked, owner, until}
        self.last = ''          # what the last restore did (for /duck/status and tests)
        self._wake = threading.Event()
        self._thread = None

    # ── state file (crash safety) ──
    def _write_state(self, d):
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.state_path.with_suffix('.tmp')
        tmp.write_text(json.dumps(d))
        os.replace(tmp, self.state_path)

    def _clear_state(self):
        try:
            self.state_path.unlink()
        except FileNotFoundError:
            pass

    def _restore(self, orig, ducked, why):
        """Put `orig` back unless the user moved the volume away from `ducked`. Returns a one-line summary."""
        try:
            cur, _muted = self.get()
        except Exception as ex:
            return f'{why}: could not read volume ({ex}); left as is'
        if cur is None:
            return f'{why}: output has no volume control; left as is'
        if ducked is not None and abs(cur - ducked) > TOLERANCE:
            return f'{why}: volume left at {cur} (changed by the user from {ducked})'
        if cur != orig:
            self.set(orig)
        return f'{why}: volume {cur}->{orig}'

    def recover(self):
        """Start-up: restore a volume a previous process lowered and never put back."""
        with self.lock:
            try:
                d = json.loads(self.state_path.read_text())
            except FileNotFoundError:
                return ''
            except Exception:
                self._clear_state()
                return 'stale state file unreadable; removed'
            pid, at = d.get('pid'), d.get('at')
            if (isinstance(pid, int) and pid != os.getpid() and _alive(pid) and isinstance(at, (int, float))
                    and time.time() - at < LIVE_STATE_S):
                return ''  # another live gateway is mid-take and renewing; its own release/lease restores it
            orig, ducked = d.get('orig'), d.get('ducked', d.get('target'))
            msg = ''
            if isinstance(orig, int) and 0 <= orig <= 100:
                msg = self._restore(orig, ducked if isinstance(ducked, int) else None, 'restored(stale state file)')
            self._clear_state()
            self.last = msg
            self.log(msg)
            return msg

    # ── API ──
    def hold(self, level, lease_ms=LEASE_DEFAULT_MS, owner=''):
        lease_ms = max(LEASE_MIN_MS, min(LEASE_MAX_MS, int(lease_ms)))
        with self.lock:
            now = self.clock()
            if self.held:
                # a renewal, or an overlapping take: extend the lease, keep the FIRST original volume
                self.held['until'] = now + lease_ms / 1000
                if owner:
                    self.held['owner'] = owner
                try:  # keep the state file's timestamp fresh: it marks this hold as live for other processes
                    self._write_state({'orig': self.held['orig'], 'ducked': self.held['ducked'], 'pid': os.getpid(),
                                       'at': time.time()})
                except OSError:
                    pass
                return {'ok': True, 'holding': True, 'renewed': True}
            cur, muted = self.get()
            if muted:
                return {'ok': True, 'holding': False, 'reason': 'muted'}
            if cur is None:
                return {'ok': True, 'holding': False, 'reason': 'no_volume_control'}
            target = target_for(cur, level)
            if target is None:
                return {'ok': True, 'holding': False, 'reason': 'not_lower', 'volume': cur}
            self._write_state({'orig': cur, 'target': target, 'pid': os.getpid(), 'at': time.time()})
            try:
                self.set(target)
                ducked, _ = self.get()
            except Exception:
                # could not lower (or read back): put things back as they were
                try:
                    self.set(cur)
                finally:
                    self._clear_state()
                raise
            ducked = target if ducked is None else ducked
            self._write_state({'orig': cur, 'target': target, 'ducked': ducked, 'pid': os.getpid(), 'at': time.time()})
            self.held = {'orig': cur, 'ducked': ducked, 'owner': owner, 'until': now + lease_ms / 1000}
            self._ensure_thread()
            self._wake.set()
            return {'ok': True, 'holding': True, 'from': cur, 'to': ducked}

    def release(self, owner='', why='restored(release)'):
        with self.lock:
            h = self.held
            if not h:
                return {'ok': True, 'holding': False}
            if owner and h.get('owner') and owner != h['owner']:
                return {'ok': True, 'holding': True, 'reason': 'not_owner'}
            self.held = None
            try:
                msg = self._restore(h['orig'], h['ducked'], why)
            finally:
                self._clear_state()
            self.last = msg
            self.log(msg)
            return {'ok': True, 'holding': False, 'restored': msg}

    def expire(self):
        """Release if the lease ran out. Called by the watcher thread (and directly by tests)."""
        with self.lock:
            if self.held and self.clock() >= self.held['until']:
                return self.release(why='restored(lease expired)')
        return None

    def status(self):
        with self.lock:
            return {'version': VERSION, 'supported': supported(), 'platform': sys.platform,
                    'holding': bool(self.held), 'last': self.last}

    # ── lease watcher ──
    def _ensure_thread(self):
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._watch, name='better-voice-duck-lease', daemon=True)
        self._thread.start()

    def _watch(self):
        while True:
            self._wake.wait(0.25)
            self._wake.clear()
            try:
                self.expire()
            except Exception as ex:
                self.log(f'lease check failed: {ex}')


_ducker = None
_ducker_lock = threading.Lock()


def get():
    """The process-wide Ducker. The first call restores any volume a crashed gateway left lowered."""
    global _ducker
    with _ducker_lock:
        if _ducker is None:
            _ducker = Ducker()
            if supported():
                try:
                    _ducker.recover()
                except Exception:
                    pass
                import atexit
                atexit.register(lambda: _ducker.release(why='restored(gateway exit)'))
        return _ducker


def recover_in_background():
    """Called at import of plugin_api: a gateway restart puts back a volume the previous process left lowered."""
    if supported():
        threading.Thread(target=get, name='better-voice-duck-recover', daemon=True).start()
