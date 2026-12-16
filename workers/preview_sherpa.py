"""better-voice live-preview worker: sherpa-onnx streaming transducer (NeMo FastConformer 80 ms by default).
Run with $RT/venv-sherpa python -I:  preview_sherpa.py <model dir with encoder/decoder/joiner .onnx + tokens.txt>

Same protocol as worker.py (Moonshine), so the engine's Pool only switches the command line:
stdin (binary frames): 1 byte type + 4 byte big-endian length + payload.
  b'B' begin (empty)       b'A' audio (16 kHz mono s16le)       b'E' end (empty)
stdout (JSON lines): {"t":"ready"} | {"t":"partial","text":...} | {"t":"final","text":...} | {"t":"error","msg":...}
One session at a time. CPU only (never the CoreML provider). No network, no files written. Exits when stdin closes.
The text is lowercase without punctuation; the final pass replaces it.
"""
import glob
import json
import os
import struct
import sys

_OUT = os.fdopen(os.dup(1), 'w', buffering=1)  # protocol stdout; library prints go to stderr
os.dup2(2, 1)

import numpy as np  # noqa: E402
import sherpa_onnx  # noqa: E402

D = sys.argv[1]
THREADS = int(os.environ.get('BETTER_VOICE_SHERPA_THREADS', '2'))
TAIL = np.zeros(int(0.8 * 16000), dtype=np.float32)  # flushes the last words out of the 80 ms chunking


def emit(obj):
    _OUT.write(json.dumps(obj) + '\n')
    _OUT.flush()


def pick(prefix):
    fs = sorted(glob.glob(os.path.join(D, f'{prefix}*.onnx')), key=len)
    if not fs:
        raise FileNotFoundError(f'{prefix}*.onnx in {D}')
    int8 = [f for f in fs if 'int8' in os.path.basename(f)]
    return (int8 or fs)[0]


def read_exact(f, n):
    buf = b''
    while len(buf) < n:
        chunk = f.read(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


class Session:
    def __init__(self, rec):
        self.r, self.s, self.last = rec, rec.create_stream(), ''

    def _text(self):
        t = self.r.get_result(self.s)
        return (t if isinstance(t, str) else t.text).strip()

    def pump(self):
        while self.r.is_ready(self.s):
            self.r.decode_stream(self.s)
        t = self._text()
        if t != self.last:
            self.last = t
            emit({'t': 'partial', 'text': t})

    def feed(self, payload):
        a = np.frombuffer(payload[: len(payload) // 2 * 2], dtype='<i2').astype(np.float32) / 32768.0
        if a.size:
            self.s.accept_waveform(16000, a)
            self.pump()

    def finish(self):
        self.s.accept_waveform(16000, TAIL)
        self.s.input_finished()
        while self.r.is_ready(self.s):
            self.r.decode_stream(self.s)
        return self._text()


def main():
    try:
        rec = sherpa_onnx.OnlineRecognizer.from_transducer(
            tokens=os.path.join(D, 'tokens.txt'), encoder=pick('encoder'), decoder=pick('decoder'), joiner=pick('joiner'),
            num_threads=THREADS, sample_rate=16000, decoding_method='greedy_search', enable_endpoint_detection=False,
            provider='cpu')
    except Exception as ex:  # noqa: BLE001
        emit({'t': 'error', 'msg': f'load failed: {ex!r}'})
        sys.exit(1)
    emit({'t': 'ready'})
    stdin = sys.stdin.buffer
    sess = None
    while True:
        head = read_exact(stdin, 5)
        if head is None:
            break
        kind, n = head[:1], struct.unpack('>I', head[1:])[0]
        payload = read_exact(stdin, n) if n else b''
        if payload is None:
            break
        try:
            if kind == b'B':
                sess = Session(rec)
            elif kind == b'A' and sess:
                sess.feed(payload)
            elif kind == b'E' and sess:
                emit({'t': 'final', 'text': sess.finish()})
                sess = None
        except Exception as ex:  # noqa: BLE001 - keep the worker alive; the final pass still runs
            emit({'t': 'error', 'msg': repr(ex)})


if __name__ == '__main__':
    main()
