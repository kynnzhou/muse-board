"""Sign official updater packages and create the GitHub release manifest."""
import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('directory', type=Path)
parser.add_argument('notes', type=Path)
args = parser.parse_args()
folder = args.directory.resolve()
version = json.loads((root / 'package.json').read_text())['version']
config = json.loads((root / 'src-tauri/tauri.conf.json').read_text())
if version != config['version'] or not re.fullmatch(r'\d+\.\d+\.\d+', version):
    parser.error('Expected matching stable versions in package.json and tauri.conf.json')
if not os.environ.get('TAURI_SIGNING_PRIVATE_KEY_PATH'):
    parser.error('Set TAURI_SIGNING_PRIVATE_KEY_PATH to a key outside the repository')
base = f'https://github.com/kynnzhou/muse-board/releases/download/v{version}'
prefix = f'Muse-Board-{version}-'
packages = {
    'darwin-aarch64': folder / (prefix + 'macOS-Apple-Silicon.app.tar.gz'),
    'windows-x86_64': folder / (prefix + 'Windows-x64-Setup.exe'),
}
assets = list(packages.values()) + [folder / (prefix + suffix) for suffix in
                                  ('macOS-Apple-Silicon.zip', 'Windows-x64.zip')]
for asset in assets:
    if not asset.is_file() or not (0 < asset.stat().st_size <= 256 * 1024 * 1024):
        parser.error(f'Missing or invalid asset {asset.name}')
manifest = {
    'version': version,
    'notes': args.notes.read_text(encoding='utf-8').strip(),
    'pub_date': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
    'platforms': {},
}
for target, asset in packages.items():
    subprocess.run([str(root / 'node_modules/.bin/tauri'), 'signer', 'sign',
                    '--app-version', version, str(asset)], cwd=root, check=True,
                   stdout=subprocess.DEVNULL)
    manifest['platforms'][target] = {
        'url': f'{base}/{asset.name}',
        'signature': Path(str(asset) + '.sig').read_text().strip(),
        'size': asset.stat().st_size,
    }
metadata = folder / 'updater.json'
metadata.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
(folder / 'SHA256SUMS.txt').write_text(''.join(
    f'{sha256(asset.read_bytes()).hexdigest()}  {asset.name}\n'
    for asset in sorted(assets + [metadata])
))
