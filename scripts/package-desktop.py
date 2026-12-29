"""Package a staged Windows payload or Apple Silicon app without signing or installing it."""
import argparse
import json
import os
from pathlib import Path
import plistlib
import subprocess
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
WINDOWS_FILES = ('Muse Board.exe', 'WebView2Loader.dll', 'LICENSE.txt', 'DeskBase-LICENSE.txt',
                 'MUSE-BOARD.md', '使用说明.txt', 'Diagnose.cmd')


def package_windows(source, output, version):
    # Only the release payload belongs in the portable ZIP, never adjacent user files.
    for name in WINDOWS_FILES:
        path = source / name
        if path.is_symlink() or not path.is_file() or not path.stat().st_size:
            raise ValueError(f'Missing or invalid payload file: {name}')
    with ZipFile(output / f'Muse-Board-{version}-Windows-x64.zip', 'x', ZIP_DEFLATED) as archive:
        for name in WINDOWS_FILES:
            archive.write(source / name, name)


def package_macos(app, output, version):
    with (app / 'Contents/Info.plist').open('rb') as file:
        info = plistlib.load(file)
    if (app.name != 'Muse Board.app' or info['CFBundleIdentifier'] != 'local.muse.taskboard'
            or info['CFBundleShortVersionString'] != version):
        raise ValueError('Unexpected app name, identifier or version')
    binary = app / 'Contents/MacOS' / info['CFBundleExecutable']
    subprocess.run(['lipo', binary, '-verify_arch', 'arm64'], check=True)
    base = f'Muse-Board-{version}-macOS-Apple-Silicon'
    manual, updater = output / (base + '.zip'), output / (base + '.app.tar.gz')
    if app == output or app in output.parents or manual.exists() or updater.exists():
        raise ValueError('Choose a fresh destination outside the app')
    # ditto preserves the bundle metadata. The updater requires a single top-level .app.
    subprocess.run(['ditto', '-c', '-k', '--keepParent', app, manual], check=True)
    subprocess.run(['tar', '-czf', updater, '-C', app.parent, app.name], check=True,
                   env={**os.environ, 'COPYFILE_DISABLE': '1'})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('platform', choices=['windows', 'macos'])
    parser.add_argument('source', type=Path, help='payload directory or Muse Board.app')
    parser.add_argument('output', type=Path, help='existing release directory')
    args = parser.parse_args()
    version = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['version']
    config = json.loads((ROOT / 'src-tauri/tauri.conf.json').read_text(encoding='utf-8'))
    if version != config['version'] or not args.output.is_dir():
        parser.error('Check the output directory and package.json / tauri.conf.json versions')
    package = package_windows if args.platform == 'windows' else package_macos
    package(args.source.resolve(), args.output.resolve(), version)
