"""Guard: Better Voice must never reach Hermes Desktop's raw renderer bridge.

Fails if desktop/plugin.js or any file under desktop/helper/ contains the bridge's global name or its user-device
door (spelled out below only by concatenation, so this file never matches its own search). Calling that door from
plugin code would run commands on the user's computer without the agent's command approvals.
Usage: python3 -I tests/no_raw_bridge.py
"""
import sys
from pathlib import Path

D = Path(__file__).resolve().parents[1] / 'desktop'
BANNED = ['hermes' + 'Desktop', 'user' + 'Device']
files = [D / 'plugin.js'] + sorted(p for p in (D / 'helper').rglob('*') if p.is_file())
bad = []
for f in files:
    text = f.read_text(errors='replace')
    for word in BANNED:
        for n, line in enumerate(text.splitlines(), 1):
            if word in line:
                bad.append(f'{f.relative_to(D.parent)}:{n}: {word}')
print(f'checked {len(files)} files: ' + ', '.join(str(f.relative_to(D.parent)) for f in files))
for b in bad:
    print('FAIL', b)
print('PASS no raw bridge references' if not bad else 'SOME FAILED')
sys.exit(1 if bad else 0)
