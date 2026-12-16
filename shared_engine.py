"""better-voice shared speech engine: ONE model host per user, shared by every Hermes profile. Stdlib only.

Why: Hermes runs a secondary profile's plugin API in that profile's own plugin host process, so without this every
profile with Better Voice on loaded its own copy of the models (~2.1 GB for mlx Whisper + ~0.5 GB for the preview).

Shape
- The daemon (`python -I shared_engine.py serve <run dir>`) owns the model worker processes: the SAME worker scripts
  and protocols as before (workers/*.py, worker.py). It is a stateless function host: it never reads a Hermes config,
  a profile home, a spool, a history or an environment secret. Everything a request needs (worker command line, audio,
  language, prompt, thresholds) arrives WITH the request and is dropped when it is answered. It has no notion of a take.
- Each profile's engine.py is a client. Where it used to Popen a worker it calls open_proc() and gets back an object
  that behaves like that Popen (stdin.write / lines on stdout / poll / terminate / wait), so the take state machine,
  spool, ETA model and fallbacks in engine.py are unchanged.
- Lifetime = connections. A model stays loaded while at least one client holds a connection for it. Each profile
  closes its idle connections after ITS OWN idle window (Settings > Engines > Unload when idle), so a model is unloaded
  once no profile wants it any more. Nothing connected and nothing loaded for EXIT_GRACE_S: the daemon exits.
- Security: run dir 0700 (owner checked), socket 0600 (bound under umask 077), peer uid checked where the platform
  says who is calling (LOCAL_PEERCRED on macOS, SO_PEERCRED on Linux). Workers get a minimal environment (no
  HERMES_*, no API keys from whichever profile happened to start the daemon).
- Race-safe start: a client takes run/spawn.lock (flock) to start a daemon; a daemon holds run/engine.lock for as long
  as it serves the socket, so two daemons can never serve one socket.

Wire protocol (one connection = one worker stream)
  client -> one JSON line {"op": "preview"|"final"|"ping", "tag", "cmd": [...], "cwd"}
  daemon -> {"t": "hello", "tag", "pid"}  (or {"t": "mismatch"} when the client runs different code: this daemon then
            retires, i.e. stops listening and exits when its last connection closes, and the client starts a new one)
  then for preview/final, once the model is loaded: {"t": "ready", ...}  (or {"t": "error", "msg"} and close)
  preview: upstream exactly the worker's stdin framing (1 byte b'B' | b'A' | b'E' + 4-byte big-endian length + PCM);
           downstream its JSON lines ({"t": "partial"|"final"|"error"}). A loaded worker process is lent to the
           connection from B until its "final", so one loaded preview model serves every profile.
  final:   upstream a JSON line {"id", "req": {the worker request without "wav"}, "n": N} + N bytes of a 16 kHz mono
           s16 WAV; downstream the worker's progress/result/error lines carrying the client's id. The daemon writes the
           WAV to run/tmp (0600) for the worker and deletes it when the result is back. A client that hangs up while
           its request is decoding (its cap ran out: the worker is wedged) gets that worker killed.
"""
import fcntl
import hashlib
import json
import os
import queue
import select
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path

PROTO = 1
HERE = Path(__file__).resolve()
SOCK, ENGINE_LOCK, SPAWN_LOCK, LOG = 'engine.sock', 'engine.lock', 'spawn.lock', 'engine.log'
EXIT_GRACE_S = float(os.environ.get('BETTER_VOICE_ENGINE_EXIT_S') or 30)   # env only for tests
PREVIEW_MAX = 3                 # preview worker processes per model (concurrent takes across all profiles)
PREVIEW_KEEP = 1                # ...of which this many stay loaded between takes (while anyone is connected)
PREVIEW_REAP_S = 5.0            # an extra idle preview process is stopped after this long
CONNECT_TIMEOUT_S = 3.0
SPAWN_WAIT_S = 10.0
PREVIEW_START_S = 20.0
FINAL_START_S = 120.0
MAX_WAV = 64 * 1024 * 1024
MAX_FRAME = 4 * 1024 * 1024
LOG_MAX = 512 * 1024
_ENV_KEEP = ('PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SHELL')


def tag():
    """Identity of this code: a client and a daemon only talk when it matches (an updated plugin retires the old one)."""
    try:
        h = hashlib.sha256(HERE.read_bytes()).hexdigest()[:12]
    except OSError:
        h = 'unknown'
    return f'{PROTO}:{h}'


def worker_env():
    """Minimal environment for the daemon and its workers: nothing profile-specific, no secrets."""
    env = {k: v for k, v in os.environ.items() if k in _ENV_KEEP or k.startswith('LC_') or k == 'BETTER_VOICE_ENGINE_EXIT_S'}
    env.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1', TOKENIZERS_PARALLELISM='false')
    return env


def secure_dir(d):
    """Create d (0700) and refuse it unless it is a real directory owned by this user."""
    d = Path(d)
    d.mkdir(parents=True, exist_ok=True, mode=0o700)
    st = os.lstat(d)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
        raise PermissionError(f'{d} is not a directory owned by this user')
    if stat.S_IMODE(st.st_mode) != 0o700:
        os.chmod(d, 0o700)
    return d


def peer_uid(sock):
    """uid of the process on the other end of a Unix socket, or None where the platform cannot say."""
    try:
        if hasattr(socket, 'SO_PEERCRED'):                            # Linux: struct ucred {pid, uid, gid}
            _pid, uid, _gid = struct.unpack('3i', sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            return uid
        if sys.platform == 'darwin':                                  # SOL_LOCAL=0, LOCAL_PEERCRED=1: struct xucred
            raw = sock.getsockopt(0, 1, 76)
            _ver, uid = struct.unpack_from('Ii', raw, 0)
            return uid
    except (OSError, struct.error):
        pass
    return None


@contextmanager
def _flock(path, timeout=None):
    fd = os.open(str(path), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        t0 = time.monotonic()
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | (fcntl.LOCK_NB if timeout is not None else 0))
                break
            except BlockingIOError:
                if time.monotonic() - t0 > timeout:
                    raise TimeoutError(f'{path} is locked')
                time.sleep(0.05)
        yield fd
    finally:
        os.close(fd)


def _read_exact(f, n):
    buf = b''
    while len(buf) < n:
        chunk = f.read(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


# ================================================== client ==================================================

class Mismatch(ConnectionError):
    pass


class _Lines:
    """The connection's downstream lines: what engine.py's reader threads loop over (like a Popen's stdout)."""

    def __init__(self, owner, f):
        self.owner, self.f = owner, f

    def __iter__(self):
        try:
            for line in self.f:
                yield line
        except (OSError, ValueError):
            pass
        finally:
            self.owner._gone()


class _Up:
    """The connection's upstream (like a Popen's stdin). For 'final' each write is one worker request line: the WAV
    it names is read HERE, in the calling profile's process, and sent as bytes (the daemon never opens profile files)."""

    def __init__(self, owner):
        self.owner = owner

    def write(self, data):
        o = self.owner
        if o.kind == 'final':
            req = json.loads(data)
            with open(req.pop('wav'), 'rb') as f:
                wav = f.read(MAX_WAV + 1)
            if len(wav) > MAX_WAV:
                raise ValueError('audio too long for the shared engine')
            data = (json.dumps({'id': req.pop('id', None), 'req': req, 'n': len(wav)}) + '\n').encode() + wav
        with o.wlock:
            o.sock.sendall(data)
        return len(data)

    def flush(self):
        pass

    def close(self):
        pass


class Conn:
    """A Popen look-alike for one worker stream served by the shared engine."""
    shared = True

    def __init__(self, sock, rf, kind, hello):
        self.sock, self.kind = sock, kind
        self.pid = hello.get('pid')
        self.returncode = None
        self.wlock = threading.Lock()
        self.stdout = _Lines(self, rf)
        self.stdin = _Up(self)
        self.stderr = []

    def _gone(self):
        if self.returncode is None:
            self.returncode = 0

    def poll(self):
        return self.returncode

    def terminate(self):
        if self.returncode is None:
            self.returncode = -15
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass

    kill = terminate

    def wait(self, timeout=None):
        self.terminate()
        return self.returncode


def _dial(rdir, hello):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(CONNECT_TIMEOUT_S)
        s.connect(str(Path(rdir) / SOCK))
        s.sendall((json.dumps(hello) + '\n').encode())
        rf = s.makefile('rb')
        line = rf.readline(65536)
        if not line:
            raise ConnectionError('shared engine closed the connection')
        rep = json.loads(line)
        if rep.get('t') == 'mismatch':
            raise Mismatch('shared engine runs other code; it is retiring')
        if rep.get('t') != 'hello':
            raise ConnectionError(str(rep.get('msg') or 'bad hello'))
        s.settimeout(None)
        return s, rf, rep
    except BaseException:
        s.close()
        raise


def _spawn(rdir, python):
    """Start a daemon, detached (double fork through 'detach', so it is never our zombie and survives a gateway
    restart). Its output goes to run/engine.log (0600)."""
    log = Path(rdir) / LOG
    try:
        if log.stat().st_size > LOG_MAX:
            log.unlink()
    except OSError:
        pass
    fd = os.open(str(log), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        subprocess.run([python or sys.executable, '-I', str(HERE), 'detach', str(rdir)], stdin=subprocess.DEVNULL,
                       stdout=fd, stderr=fd, cwd=str(rdir), env=worker_env(), timeout=10, check=True)
    finally:
        os.close(fd)


def connect(rdir, hello, python=None, spawn=True):
    """(sock, rf, hello reply) for a connection to the daemon in rdir, starting one if none answers (under spawn.lock,
    so racing clients start exactly one)."""
    rdir = secure_dir(rdir)
    hello = dict(hello, tag=tag())
    try:
        return _dial(rdir, hello)
    except OSError:
        if not spawn:
            raise
    with _flock(rdir / SPAWN_LOCK, timeout=SPAWN_WAIT_S + 5):
        try:
            return _dial(rdir, hello)
        except OSError:
            pass
        _spawn(rdir, python)
        deadline = time.monotonic() + SPAWN_WAIT_S
        while True:
            try:
                return _dial(rdir, hello)
            except OSError as ex:
                if time.monotonic() > deadline:
                    raise ConnectionError(f'shared engine did not start: {ex!r}')
                time.sleep(0.05)


def open_proc(kind, rdir, cmd, cwd=None, python=None):
    """A Popen look-alike running `cmd` (a worker command line) in the shared engine. Raises OSError on any trouble;
    the caller then runs the worker itself."""
    s, rf, rep = connect(rdir, {'op': kind, 'cmd': [str(c) for c in cmd], 'cwd': str(cwd) if cwd else None}, python)
    return Conn(s, rf, kind, rep)


def ping(rdir, spawn=False):
    """The daemon's {'pid', 'stats'} or None when none is running (never starts one unless spawn)."""
    try:
        s, rf, rep = connect(rdir, {'op': 'ping'}, spawn=spawn)
    except (OSError, ValueError):
        return None
    try:
        line = rf.readline(1 << 20)
        return json.loads(line) if line else None
    except (OSError, ValueError):
        return None
    finally:
        s.close()


# ================================================== daemon ==================================================

def _log(msg, *a):
    try:
        sys.stderr.write(time.strftime('%Y-%m-%d %H:%M:%S ') + (msg % a) + '\n')
        sys.stderr.flush()
    except Exception:
        pass


def _valid_cmd(cmd):
    """A worker command line as engine.py builds it: <existing python> -I <existing .py> args..."""
    if not (isinstance(cmd, list) and 3 <= len(cmd) <= 8 and all(isinstance(c, str) and c and len(c) < 1024 for c in cmd)):
        return False
    py, flag, script = Path(cmd[0]), cmd[1], Path(cmd[2])
    return (py.is_absolute() and py.is_file() and os.access(py, os.X_OK) and flag == '-I'
            and script.is_absolute() and script.suffix == '.py' and script.is_file())


class _Out:
    """Downstream side of one client connection (thread-safe line writer)."""

    def __init__(self, sock):
        self.sock = sock
        self.lock = threading.Lock()
        self.closed = False

    def send(self, obj):
        data = (obj if isinstance(obj, bytes) else (json.dumps(obj) + '\n').encode())
        with self.lock:
            if self.closed:
                return False
            try:
                self.sock.sendall(data)
                return True
            except OSError:
                self.closed = True
                return False

    def close(self):
        with self.lock:
            self.closed = True
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def hung_up(self):
        """The client closed its end (it sends nothing while it waits for a result, so readable = EOF)."""
        try:
            r, _, _ = select.select([self.sock], [], [], 0)
            return bool(r) and self.sock.recv(1, socket.MSG_PEEK) == b''
        except OSError:
            return True


def _kill(proc):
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


def _drain(proc, tail):
    try:
        for line in proc.stderr:
            s = line.decode('utf-8', 'replace').rstrip()
            if s:
                tail[:] = (tail + [s])[-20:]
    except Exception:
        pass


class FinalWorker:
    """One loaded final-pass model, shared by every connection that asked for the same command line."""

    def __init__(self, key, cmd, cwd):
        self.key, self.cmd, self.cwd = key, cmd, cwd
        self.proc = None
        self.refs = set()
        self.start_lock = threading.Lock()
        self.rlock = threading.Lock()         # one request at a time on the worker
        self.cur = None                       # (rid, out, client id, done Event)
        self.seq = 0
        self.ready = threading.Event()
        self.tail = []
        self.load_s = None

    def alive(self):
        return self.proc is not None and self.proc.poll() is None and self.ready.is_set()

    def ensure(self):
        with self.start_lock:
            if self.alive():
                return 0.0
            t0 = time.monotonic()
            self.ready.clear()
            proc = subprocess.Popen(self.cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    bufsize=0, env=worker_env(), cwd=self.cwd or None)
            self.proc = proc
            threading.Thread(target=_drain, args=(proc, self.tail), daemon=True).start()
            first = queue.Queue()
            threading.Thread(target=self._reader, args=(proc, first), daemon=True).start()
            try:
                msg = first.get(timeout=FINAL_START_S)
            except queue.Empty:
                msg = {'t': 'error', 'msg': 'start timeout'}
            if msg.get('t') != 'ready':
                _kill(proc)
                raise RuntimeError(f'final worker failed to start: {msg.get("msg") or (self.tail[-1] if self.tail else "exited")}')
            self.load_s = time.monotonic() - t0
            self.ready.set()
            _log('loaded final %s in %.2fs (pid %s)', self.key, self.load_s, proc.pid)
            return self.load_s

    def _reader(self, proc, first):
        try:
            for line in proc.stdout:
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(msg, dict):
                    continue
                if first is not None:
                    first.put(msg)
                    if msg.get('t') in ('ready', 'error'):
                        first = None
                    continue
                cur = self.cur
                if cur is None or msg.get('id') != cur[0]:
                    continue
                msg['id'] = cur[2]
                cur[1].send(msg)
                if msg.get('t') in ('result', 'error'):
                    cur[3].set()
        finally:
            if first is not None:
                first.put({'t': 'error', 'msg': self.tail[-1] if self.tail else 'exited'})
            self.ready.clear()
            cur = self.cur
            if cur is not None:
                cur[3].set()

    def request(self, out, cid, req):
        """Run one request; the reply lines go straight to out. False when the worker died or was killed."""
        with self.rlock:
            if not self.alive():
                return False
            self.seq += 1
            done = threading.Event()
            self.cur = (self.seq, out, cid, done)
            try:
                self.proc.stdin.write((json.dumps(dict(req, id=self.seq)) + '\n').encode())
                while not done.wait(0.25):
                    if not self.alive():
                        return False
                    if out.hung_up():
                        _log('final %s: client hung up mid-decode (cap ran out); stopping the worker', self.key)
                        self.kill()
                        return False
                return self.alive()
            except OSError:
                return False
            finally:
                self.cur = None

    def kill(self):
        self.ready.clear()
        _kill(self.proc)


class PreviewProc:
    """One loaded preview process; lent to one connection at a time (B..final)."""

    def __init__(self, cmd):
        self.cmd = cmd
        self.proc = None
        self.ready = threading.Event()
        self.final_ev = threading.Event()
        self.sink = None                      # _Out of the connection streaming through it now
        self.last = time.monotonic()
        self.dead = False
        self.lock = threading.Lock()

    def start(self):
        self.proc = subprocess.Popen(self.cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                     bufsize=0, env=worker_env())
        threading.Thread(target=self._reader, args=(self.proc,), daemon=True).start()
        if not self.ready.wait(PREVIEW_START_S):
            self.kill()
            raise RuntimeError('preview worker start timeout')

    def alive(self):
        return not self.dead and self.proc is not None and self.proc.poll() is None and self.ready.is_set()

    def _reader(self, proc):
        try:
            for line in proc.stdout:
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                t = msg.get('t') if isinstance(msg, dict) else None
                if t == 'ready':
                    self.ready.set()
                    continue
                sink = self.sink
                if sink is not None and t in ('partial', 'final', 'error'):
                    sink.send(msg)
                if t == 'final':
                    self.final_ev.set()
        finally:
            self.dead = True
            self.final_ev.set()
            sink = self.sink
            if sink is not None:
                sink.close()                  # mid-take: the client sees its stream end, as with a local worker

    def send(self, kind, payload=b''):
        with self.lock:
            self.proc.stdin.write(kind + struct.pack('>I', len(payload)) + payload)

    def kill(self):
        self.dead = True
        _kill(self.proc)


class PreviewPool:
    def __init__(self, key, cmd):
        self.key, self.cmd = key, cmd
        self.procs = []
        self.refs = set()
        self.cond = threading.Condition()

    def acquire(self, out):
        spawn = None
        with self.cond:
            while True:
                self.procs = [p for p in self.procs if not p.dead]
                for p in self.procs:
                    if p.sink is None and p.alive() and not getattr(p, 'claimed', False):
                        p.claimed, p.sink = True, out
                        p.final_ev.clear()
                        return p
                if len(self.procs) < PREVIEW_MAX:
                    spawn = PreviewProc(self.cmd)
                    spawn.claimed, spawn.sink = True, out
                    self.procs.append(spawn)
                    break
                self.cond.wait(0.5)
        try:
            t0 = time.monotonic()
            spawn.start()
            _log('loaded preview %s in %.2fs (pid %s)', self.key, time.monotonic() - t0, spawn.proc.pid)
            return spawn
        except Exception:
            spawn.kill()
            with self.cond:
                if spawn in self.procs:
                    self.procs.remove(spawn)
                self.cond.notify_all()
            raise

    def release(self, p):
        with self.cond:
            p.sink, p.claimed, p.last = None, False, time.monotonic()
            self.cond.notify_all()

    def warm(self):
        """At least one loaded process (so 'ready' means the model is in memory)."""
        with self.cond:
            if any(p.alive() for p in self.procs):
                return
        p = self.acquire(None)
        self.release(p)

    def reap(self, keep=PREVIEW_KEEP):
        now = time.monotonic()
        with self.cond:
            self.procs = [p for p in self.procs if not p.dead or getattr(p, 'claimed', False)]
            idle = [p for p in self.procs if not getattr(p, 'claimed', False)]
            drop = [p for p in idle[keep:] if now - p.last > PREVIEW_REAP_S] if keep else idle
            self.procs = [p for p in self.procs if p not in drop]
        for p in drop:
            p.kill()
        return len(drop)

    def shutdown(self):
        with self.cond:
            ps, self.procs = self.procs, []
        for p in ps:
            p.kill()


class Daemon:
    def __init__(self, rdir):
        self.rdir = secure_dir(rdir)
        self.tmp = secure_dir(self.rdir / 'tmp')
        self.lock = threading.Lock()
        self.conns = 0
        self.finals = {}
        self.previews = {}
        self.retiring = False
        self.lsock = None
        self.lock_fd = None
        self.sock_ino = None
        self.last_busy = time.monotonic()
        self.tag = tag()

    # ---- lifecycle ----
    def bind(self):
        self.lock_fd = os.open(str(self.rdir / ENGINE_LOCK), os.O_RDWR | os.O_CREAT, 0o600)
        t0 = time.monotonic()
        while True:
            try:
                fcntl.flock(self.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() - t0 > 3:
                    _log('another shared engine holds %s; exiting', ENGINE_LOCK)
                    return False
                time.sleep(0.1)
        for f in self.tmp.iterdir():               # a crashed predecessor's request audio
            try:
                f.unlink()
            except OSError:
                pass
        path = self.rdir / SOCK
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        old = os.umask(0o177)
        try:
            s.bind(str(path))
        finally:
            os.umask(old)
        os.chmod(path, 0o600)
        self.sock_ino = os.stat(path).st_ino
        s.listen(32)
        s.settimeout(1.0)
        self.lsock = s
        _log('shared engine %s serving %s (pid %d)', self.tag, path, os.getpid())
        return True

    def retire(self):
        """Stop listening (a client running newer code starts a fresh daemon); exit once the last connection ends."""
        with self.lock:
            if self.retiring:
                return
            self.retiring = True
        _log('retiring: a client runs different code')
        self._unlisten()

    def _unlisten(self):
        s, self.lsock = self.lsock, None
        if s is not None:
            try:
                s.close()
            except OSError:
                pass
        try:
            path = self.rdir / SOCK
            if os.stat(path).st_ino == self.sock_ino:
                path.unlink()
        except OSError:
            pass
        if self.lock_fd is not None:
            try:
                os.close(self.lock_fd)
            except OSError:
                pass
            self.lock_fd = None

    def loaded(self):
        with self.lock:
            return sum(1 for w in self.finals.values() if w.proc is not None and w.proc.poll() is None) + \
                sum(len(p.procs) for p in self.previews.values())

    def stats(self):
        with self.lock:
            return {'conns': self.conns,
                    'final': {w.key: {'pid': w.proc.pid if w.proc is not None and w.proc.poll() is None else None,
                                  'users': len(w.refs)} for w in self.finals.values()},
                    'preview': {pl.key: {'pids': [p.proc.pid for p in pl.procs if p.proc is not None and p.proc.poll() is None],
                                    'users': len(pl.refs)} for pl in self.previews.values()}}

    def serve(self):
        if not self.bind():
            return 0
        while True:
            s = self.lsock
            if s is not None:
                try:
                    c, _ = s.accept()
                    c.setblocking(True)
                    uid = peer_uid(c)
                    if uid is not None and uid != os.getuid():
                        _log('refused a connection from uid %s', uid)
                        c.close()
                    else:
                        with self.lock:
                            self.conns += 1
                        threading.Thread(target=self.handle, args=(c,), daemon=True).start()
                except socket.timeout:
                    pass
                except OSError:
                    if not self.retiring:
                        time.sleep(0.2)
            else:
                time.sleep(0.5)
            self.tick()
            with self.lock:
                quiet = self.conns == 0
            if quiet and self.loaded() == 0:
                if self.retiring or time.monotonic() - self.last_busy > EXIT_GRACE_S:
                    break
            else:
                self.last_busy = time.monotonic()
            if self.lsock is not None and not self._still_ours():
                _log('socket replaced by another engine; retiring')
                self.retire()
        self._unlisten()
        _log('nothing connected and nothing loaded; exiting')
        return 0

    def _still_ours(self):
        try:
            return os.stat(self.rdir / SOCK).st_ino == self.sock_ino
        except OSError:
            return False

    def tick(self):
        with self.lock:
            pools = list(self.previews.values())
        for p in pools:
            p.reap()

    # ---- one connection ----
    def handle(self, c):
        out = _Out(c)
        try:
            c.settimeout(10)
            rf = c.makefile('rb')
            hello = json.loads(rf.readline(65536) or b'{}')
            c.settimeout(None)
            if hello.get('tag') != self.tag:
                out.send({'t': 'mismatch', 'tag': self.tag})
                self.retire()
                return
            if self.retiring:
                out.send({'t': 'error', 'msg': 'retiring'})
                return
            out.send({'t': 'hello', 'tag': self.tag, 'pid': os.getpid()})
            op = hello.get('op')
            if op == 'ping':
                out.send({'t': 'stats', 'pid': os.getpid(), 'stats': self.stats()})
                return
            cmd = hello.get('cmd')
            if op not in ('preview', 'final') or not _valid_cmd(cmd):
                out.send({'t': 'error', 'msg': 'bad request'})
                return
            cwd = hello.get('cwd') if isinstance(hello.get('cwd'), str) and os.path.isdir(hello.get('cwd')) else None
            key = json.dumps([op, cmd, cwd])
            if op == 'final':
                self._final(out, rf, key, cmd, cwd)
            else:
                self._preview(out, rf, key, cmd)
        except Exception as ex:  # noqa: BLE001 - one connection's trouble never takes the daemon down
            _log('connection error: %r', ex)
            out.send({'t': 'error', 'msg': repr(ex)[:300]})
        finally:
            out.close()
            try:
                c.close()
            except OSError:
                pass
            with self.lock:
                self.conns -= 1

    @staticmethod
    def _name(key):
        op, cmd, _ = json.loads(key)
        return f'{op}:{Path(cmd[-1]).name}'

    def _final(self, out, rf, key, cmd, cwd):
        with self.lock:
            w = self.finals.get(key)
            if w is None:
                w = self.finals[key] = FinalWorker(self._name(key), cmd, cwd)
            w.refs.add(out)
        try:
            shared = len(w.refs) > 1
            dt = w.ensure()
            out.send({'t': 'ready', 'load_s': round(dt, 3), 'shared': shared})
            while True:
                line = rf.readline(1 << 20)
                if not line:
                    return
                hdr = json.loads(line)
                n = hdr.get('n')
                if not isinstance(n, int) or not 0 <= n <= MAX_WAV or not isinstance(hdr.get('req'), dict):
                    return
                data = _read_exact(rf, n)
                if data is None:
                    return
                fd, tmp = tempfile.mkstemp(suffix='.wav', dir=str(self.tmp))   # 0600
                try:
                    with os.fdopen(fd, 'wb') as f:
                        f.write(data)
                    del data
                    req = {k: v for k, v in hdr['req'].items() if k in
                           ('language', 'prompt', 'no_speech_threshold', 'logprob_threshold')}
                    if not w.request(out, hdr.get('id'), dict(req, wav=tmp)):
                        self._drop_final(key, w)          # worker died: every client of it reconnects (and reloads)
                        return
                finally:
                    try:
                        os.unlink(tmp)
                    except OSError:
                        pass
        finally:
            with self.lock:
                w.refs.discard(out)
                last = not w.refs and self.finals.get(key) is w
                if last:
                    self.finals.pop(key, None)
            if last:
                _log('unloading final %s: no profile is using it', w.key)
                w.kill()

    def _drop_final(self, key, w):
        with self.lock:
            if self.finals.get(key) is w:
                self.finals.pop(key, None)
            refs = list(w.refs)
        w.kill()
        for o in refs:
            o.close()

    def _preview(self, out, rf, key, cmd):
        with self.lock:
            pool = self.previews.get(key)
            if pool is None:
                pool = self.previews[key] = PreviewPool(self._name(key), cmd)
            pool.refs.add(out)
        frames = queue.Queue()
        fwd = threading.Thread(target=self._forward, args=(pool, out, frames), daemon=True)
        try:
            pool.warm()
            out.send({'t': 'ready'})
            fwd.start()
            while True:
                head = _read_exact(rf, 5)
                if head is None:
                    break
                kind, n = head[:1], struct.unpack('>I', head[1:])[0]
                if kind not in (b'B', b'A', b'E') or n > MAX_FRAME:
                    break
                payload = _read_exact(rf, n) if n else b''
                if payload is None:
                    break
                frames.put((kind, payload))
        finally:
            frames.put(None)
            if fwd.is_alive():
                fwd.join(6)
            with self.lock:
                pool.refs.discard(out)
                last = not pool.refs and self.previews.get(key) is pool
                if last:
                    self.previews.pop(key, None)
            if last:
                _log('unloading preview %s: no profile is using it', pool.key)
                pool.shutdown()

    @staticmethod
    def _forward(pool, out, frames):
        """Feeds one connection's takes to a borrowed worker process (borrowed at B, returned after its final)."""
        p = None

        def finish(p, sink):
            p.sink = sink
            try:
                p.send(b'E')
                ok = p.final_ev.wait(5) and not p.dead
            except OSError:
                ok = False
            if ok:
                pool.release(p)
            else:
                p.kill()
                pool.release(p)

        try:
            while True:
                item = frames.get()
                if item is None:
                    break
                kind, payload = item
                try:
                    if kind == b'B':
                        if p is not None:
                            finish(p, None)
                        p = pool.acquire(out)
                        p.send(b'B')
                    elif kind == b'A' and p is not None:
                        p.send(b'A', payload)
                    elif kind == b'E' and p is not None:
                        finish(p, out)
                        p = None
                except OSError:
                    if p is not None:
                        p.kill()
                        pool.release(p)
                        p = None
                    out.close()
                except Exception as ex:  # noqa: BLE001 - could not load a worker for this take
                    out.send({'t': 'error', 'msg': repr(ex)[:300]})
                    out.close()
        finally:
            if p is not None:                     # client went away mid-take: end the stream, drop its text
                finish(p, None)


def main(argv):
    if len(argv) == 3 and argv[1] == 'detach':
        subprocess.Popen([sys.executable, '-I', str(HERE), 'serve', argv[2]], stdin=subprocess.DEVNULL,
                         stdout=sys.stdout, stderr=sys.stderr, cwd=argv[2], env=worker_env(), start_new_session=True)
        return 0
    if len(argv) == 3 and argv[1] == 'serve':
        return Daemon(argv[2]).serve()
    sys.stderr.write('usage: shared_engine.py serve|detach <run dir>\n')
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv))
