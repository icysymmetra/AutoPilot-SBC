"""Package the current manifest version, preserving the existing unpacked build key."""
import json
import shutil
import argparse
import re
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description='Create an extension package without overwriting earlier builds.')
parser.add_argument('--label', default='', help='Optional unique suffix for a review build')
args = parser.parse_args()
if args.label and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,80}', args.label):
    raise ValueError('Invalid build label')
manifest = json.loads((root / 'manifest.json').read_text(encoding='utf-8'))
version = manifest['version']
if not isinstance(version, str) or not version or any(part for part in version.split('.') if not part.isdigit()):
    raise ValueError('Invalid extension version')
artifacts = (root / 'artifacts').resolve()
suffix = f'-{args.label}' if args.label else ''
destination = artifacts / f'autopilotsbc-fc27-{version}{suffix}'
archive = artifacts / f'AutopilotSBC-FC27-{version}{suffix}.zip'
if destination.is_symlink() or destination.resolve().parent != artifacts:
    raise ValueError('Package destination is outside the artifacts directory')
if destination.exists() or archive.exists():
    raise FileExistsError('This build already exists. Use --label with a new build name to preserve earlier artifacts.')
destination.mkdir(parents=True, exist_ok=False)
for folder in ('page', 'solver', 'icons'):
    shutil.copytree(root / folder, destination / folder, dirs_exist_ok=True,
        ignore=shutil.ignore_patterns('*.test.mjs', '*.test.js'))
(destination / 'data').mkdir(exist_ok=True)
shutil.copy2(root / 'data/changelog.json', destination / 'data/changelog.json')
for name in ('background.js', 'content-script.js'):
    shutil.copy2(root / name, destination / name)
previous = root / 'artifacts/autopilotsbc-fc27-1.11.2/manifest.json'
if previous.exists() and 'key' not in manifest:
    key = json.loads(previous.read_text(encoding='utf-8-sig')).get('key')
    if key: manifest['key'] = key
(destination / 'manifest.json').write_text(json.dumps(manifest, indent=2)+'\n', encoding='utf-8')
with ZipFile(archive, 'w', ZIP_DEFLATED) as zipped:
    for path in sorted(destination.rglob('*')):
        if path.is_file(): zipped.write(path, path.relative_to(destination))
print(destination)
print(archive)
