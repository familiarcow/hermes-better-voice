"""update_info(): reads Hermes's recorded plugin check, offline. Usage: python -I tests/updates.py"""
import importlib.util
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('bv_engine_updates', ROOT / 'engine.py')
eng = importlib.util.module_from_spec(spec)
spec.loader.exec_module(eng)
ok = True


def check(name, got, want):
    global ok
    ok &= got == want
    print('PASS' if got == want else 'FAIL', name, '' if got == want else f'{got} != {want}')


with tempfile.TemporaryDirectory() as tmp:
    home = Path(tmp)
    root = home / 'plugins' / 'better-voice'
    root.mkdir(parents=True)
    (root / 'plugin.yaml').write_text('name: better-voice\nversion: "9.9.9"\n')
    (home / 'plugin-update-checks').mkdir()
    rec = {'source': 'https://example.test/r.git', 'revision': 'a' * 40, 'pinned': False}

    def write(record, row):
        (home / 'plugins' / '.install-metadata.json').write_text(json.dumps({'better-voice': record}))
        (home / 'plugin-update-checks' / 'results.json').write_text(json.dumps([{'name': 'other'}, row]))
        return eng.update_info(root)

    row = {'name': 'better-voice', 'update_available': True, 'checked_install': rec}
    check('no record: unknown', eng.update_info(root), {'installed': '9.9.9', 'available': None})
    check('update found', write(rec, row)['available'], True)
    check('current', write(rec, {**row, 'update_available': False})['available'], False)
    check('check failed: unknown', write(rec, {**row, 'update_available': None})['available'], None)
    check('already updated since the check: unknown', write({**rec, 'revision': 'b' * 40}, row)['available'], None)
    check('pinned: not offered', write({**rec, 'pinned': True}, row)['available'], None)
    check('no checked_install: unknown', write(rec, {'name': 'better-voice', 'update_available': True})['available'], None)
    (home / 'plugin-update-checks' / 'results.json').write_text('{broken')
    check('unreadable results: unknown', eng.update_info(root)['available'], None)
sys.exit(0 if ok else 1)
