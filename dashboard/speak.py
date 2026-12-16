"""Spoken replies for hands-free mode (off by default): text -> 16-bit WAV with macOS `say`. No download, fully local.

The desktop plays the WAV itself (Web Audio), so it can stop the instant you talk or press a key, and the browser's
echo canceller can subtract it from the mic. Nothing is spoken aloud here.
"""
import os
import shutil
import subprocess
import sys
import tempfile

SAY = '/usr/bin/say'
MAX_CHARS = 4000            # the desktop already trims to "speak at most"; this is a hard cap
TIMEOUT_S = 30


def supported():
    return sys.platform == 'darwin' and os.path.exists(SAY)


def clean(text):
    """Plain text for `say`: str, control characters dropped, whitespace collapsed, capped. '' when nothing is left."""
    if not isinstance(text, str):
        return ''
    t = ''.join(c if c.isprintable() or c in '\n\t' else ' ' for c in text)
    t = ' '.join(t.split())
    return t[:MAX_CHARS].strip()


def synth(text, rate=None, run=subprocess.run):
    """WAV bytes for `text` (LEI16 mono 22.05 kHz). The text goes in through a file (-f), never argv, so a reply that
    starts with '-' can't be read as an option. Raises RuntimeError on failure."""
    t = clean(text)
    if not t:
        raise RuntimeError('empty_text')
    if not supported():
        raise RuntimeError('unsupported')
    d = tempfile.mkdtemp(prefix='bv-say-')
    try:
        src = os.path.join(d, 'in.txt')
        out = os.path.join(d, 'out.wav')
        with open(src, 'w', encoding='utf-8') as f:
            f.write(t)
        cmd = [SAY, '-f', src, '-o', out, '--file-format=WAVE', '--data-format=LEI16@22050']
        if isinstance(rate, int) and 90 <= rate <= 360:
            cmd += ['-r', str(rate)]
        r = run(cmd, capture_output=True, timeout=TIMEOUT_S)
        if getattr(r, 'returncode', 1) != 0 or not os.path.exists(out):
            raise RuntimeError('say_failed')
        with open(out, 'rb') as f:
            return f.read()
    except subprocess.TimeoutExpired:
        raise RuntimeError('say_timeout')
    finally:
        shutil.rmtree(d, ignore_errors=True)
