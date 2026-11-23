"""Apply the reviewed changes to the pinned onsite streaming runtime."""
import hashlib
import json
from pathlib import Path

directory = Path(__file__).resolve().parent
for target, baseline, edits in [
    (
        '/opt/CosyVoice/cosyvoice/cli/model.py',
        'c6c35cfd638da5c54753e9072a3f18c82b8373e3a6c5f97838373b5c4675b266',
        'model-edits.json',
    ),
    (
        '/opt/CosyVoice/cosyvoice/llm/llm.py',
        '14a4f7fba5458682ecc8f22f8eae2bfa2591d6243df26466ebad348fa9f0cb0e',
        'llm-edits.json',
    ),
]:
    path = Path(target)
    original = path.read_bytes()
    if hashlib.sha256(original).hexdigest() != baseline:
        raise RuntimeError('Source version mismatch: ' + target)
    lines = original.decode().splitlines(keepends=True)
    for before, after, start in reversed(json.loads((directory / edits).read_text())):
        count = len(before.splitlines(keepends=True))
        if ''.join(lines[start:start + count]) != before:
            raise RuntimeError('Patch context mismatch: ' + target)
        lines[start:start + count] = after.splitlines(keepends=True)
    path.write_bytes(''.join(lines).encode())
