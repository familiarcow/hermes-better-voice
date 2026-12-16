"""Stand-in model worker for tests/shared_engine.py: speaks the real workers' protocols, loads no model.

    python -I fake_worker.py preview [load_s]   B/A/E frames in; {"t":"partial"|"final","text":"<pid>:<bytes>"} out
    python -I fake_worker.py final [load_s]     JSON lines {"id","wav","language","prompt",...} in;
                                                 {"t":"result","id","text": JSON of what it was asked} out
A final request with prompt CRASH exits the worker; HANG never answers (tests the client cap / kill path); SLOW takes 1 s.
"""
import json
import os
import struct
import sys
import time
import wave

MODE = sys.argv[1]
time.sleep(float(sys.argv[2]) if len(sys.argv) > 2 else 0)
OUT = sys.stdout


def emit(**kw):
    OUT.write(json.dumps(kw) + '\n')
    OUT.flush()


def read_exact(f, n):
    buf = b''
    while len(buf) < n:
        c = f.read(n - len(buf))
        if not c:
            return None
        buf += c
    return buf


def preview():
    emit(t='ready')
    n, sessions = None, 0
    inp = sys.stdin.buffer
    while True:
        head = read_exact(inp, 5)
        if head is None:
            return
        kind, ln = head[:1], struct.unpack('>I', head[1:])[0]
        payload = read_exact(inp, ln) if ln else b''
        if kind == b'B':
            n, sessions = 0, sessions + 1
        elif kind == b'A' and n is not None:
            n += len(payload)
            emit(t='partial', text=f'{os.getpid()}:{n}')
        elif kind == b'E' and n is not None:
            emit(t='final', text=f'{os.getpid()}:{n}:{sessions}')
            n = None


def final():
    emit(t='ready', load_s=0.0)
    for line in sys.stdin:
        req = json.loads(line)
        if req.get('prompt') == 'CRASH':
            os._exit(3)
        if req.get('prompt') == 'HANG':
            time.sleep(3600)
        if req.get('prompt') == 'SLOW':
            time.sleep(1.0)
        with wave.open(req['wav']) as w:
            frames = w.getnframes()
        emit(t='progress', id=req['id'], ev='speech_s', v=frames / 16000)
        emit(t='result', id=req['id'], decode_s=0.01, speech_s=frames / 16000, text=json.dumps({
            'pid': os.getpid(), 'frames': frames, 'language': req.get('language'), 'prompt': req.get('prompt'),
            'wav_dir': os.path.dirname(req['wav']), 'hermes_env': sorted(k for k in os.environ if k.startswith('HERMES'))}))


preview() if MODE == 'preview' else final()
