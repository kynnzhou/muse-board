"""Offline desktop delivery tests. No installers or application binaries are executed."""
import json
from pathlib import Path
import plistlib
import re
import runpy
import shutil
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / 'scripts'
PACK = runpy.run_path(str(SCRIPTS / 'package-desktop.py'))
VERIFY = SCRIPTS / 'verify-desktop-data.py'
NSIS = (SCRIPTS / 'windows-release.nsi').read_text(encoding='utf-8')


class DesktopDelivery(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.old = self.root / 'old'
        self.media = Path('asset_library/files/示例.bin')
        (self.old / self.media).parent.mkdir(parents=True)
        (self.old / self.media).write_bytes(b'old media')
        for database in ('board-work.sqlite3', 'employees.sqlite3', 'asset_library/index.sqlite3'):
            db = sqlite3.connect(self.old / database)
            db.execute('CREATE TABLE fixture (id INTEGER PRIMARY KEY)')
            db.close()
        self.live = shutil.copytree(self.old, self.root / 'working copy')

    def check_copy(self, phase, before, after, passes=True):
        result = subprocess.run([sys.executable, '-X', 'utf8', VERIFY, phase, before, after],
                                capture_output=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0 if passes else 2, result.stderr or result.stdout)

    def test_upgrade_rollback_and_keep_data(self):
        self.check_copy('upgrade', self.old, self.live)
        db = sqlite3.connect(self.live / 'board-work.sqlite3')
        db.execute('ALTER TABLE fixture ADD COLUMN revision INTEGER')
        db.close()
        new_file = self.live / 'asset_library/files/new.bin'
        new_file.write_bytes(b'new media')
        self.check_copy('migrated', self.old, self.live)
        self.check_copy('rollback', self.old, self.live, False)
        saved = self.root / 'saved newer data'
        self.live.rename(saved)
        shutil.copytree(self.old, self.live)
        self.check_copy('rollback', self.old, self.live)
        self.assertEqual((saved / new_file.relative_to(self.live)).read_bytes(), b'new media')
        self.check_copy('uninstall', saved, shutil.copytree(saved, self.root / 'retained'))

    def test_corruption_missing_database_and_same_copy_fail(self):
        self.check_copy('upgrade', self.old, self.old, False)
        (self.live / self.media).write_bytes(b'bad media')
        for phase in ('upgrade', 'migrated', 'rollback', 'uninstall'):
            self.check_copy(phase, self.old, self.live, False)
        (self.live / self.media).write_bytes(b'old media')
        (self.live / 'asset_library/index.sqlite3').unlink()
        self.check_copy('migrated', self.old, self.live, False)
        self.assertEqual((self.old / self.media).read_bytes(), b'old media')

    def test_windows_zip_matches_installer_and_uninstall_allowlist(self):
        files = re.findall(r'^  File "payload\\([^"]+)"', NSIS, re.M)
        self.assertCountEqual(files, PACK['WINDOWS_FILES'])
        uninstall = NSIS.split('Section "Uninstall"')[1].split('SectionEnd')[0]
        deleted = re.findall(r'Delete "\$INSTDIR\\([^"]+)"', uninstall)
        self.assertCountEqual(deleted, files + ['Uninstall.exe'])
        self.assertNotRegex(uninstall, r'(?i)RMDir\s+/r|\$(LOCAL)?APPDATA')
        self.assertIn(r'${If} $INSTDIR == $0', uninstall)
        self.assertIn(r'ReadRegStr $PreviousDir HKCU "${AppKey}" "InstallLocation"', NSIS)
        self.assertIn(r'StrCpy $INSTDIR "$PreviousDir"', NSIS)
        payload = self.root / 'payload'
        payload.mkdir()
        for name in files:
            (payload / name).write_bytes(b'new')
        (payload / 'unrelated.txt').write_bytes(b'excluded')
        pack = PACK['package_windows']
        pack(payload, self.root, '1.2.3')
        with ZipFile(self.root / 'Muse-Board-1.2.3-Windows-x64.zip') as archive:
            self.assertCountEqual(archive.namelist(), files)
            self.assertIsNone(archive.testzip())
            program = self.root / 'Programs/Muse Board'
            program.mkdir(parents=True)
            binary = program / 'Muse Board.exe'
            binary.write_bytes(b'old')
            (program / 'Uninstall.exe').write_bytes(b'fixture')
            (program / 'keep.bin').write_bytes(b'user media')
            archive.extractall(program)
            self.assertEqual(binary.read_bytes(), b'new')
            self.check_copy('upgrade', self.old, self.live)
            for name in deleted:
                (program / name).unlink()
            self.assertEqual(list(program.iterdir()), [program / 'keep.bin'])
            self.check_copy('uninstall', self.old, self.live)
        with self.assertRaises(FileExistsError):
            pack(payload, self.root, '1.2.3')
        (payload / 'Diagnose.cmd').unlink()
        with self.assertRaises(ValueError):
            pack(payload, self.root, '1.2.4')

    def test_native_uninstall_requires_explicit_data_deletion_outside_updates(self):
        template = (ROOT / 'src-tauri/nsis/installer.nsi').read_text(encoding='utf-8')
        guarded = template.split(r'${If} $DeleteAppDataCheckboxState = 1')[1].split(r'${EndIf}')[0]
        self.assertIn(r'${AndIf} $UpdateMode <> 1', guarded)
        for name in ('$APPDATA', '$LOCALAPPDATA'):
            deletion = 'RmDir /r "' + name + r'\${BUNDLEID}"'
            self.assertEqual(template.count(deletion), 1)
            self.assertIn(deletion, guarded)
        windows = json.loads((SCRIPTS / 'windows/resources.json').read_text())['bundle']['windows']
        self.assertEqual(windows['nsis']['languages'], ['English', 'SimpChinese'])
        self.assertEqual(re.findall('MUI_LANGUAGE "(.*?)"', NSIS), windows['nsis']['languages'])

    @patch('subprocess.run')
    def test_apple_silicon_archive_commands_and_identity(self, run):
        app = self.root / 'Muse Board.app'
        (app / 'Contents').mkdir(parents=True)
        info = {'CFBundleExecutable': 'multi-agent-account-manager', 'CFBundleShortVersionString': '1.2.3',
                'CFBundleIdentifier': 'local.muse.taskboard'}
        (app / 'Contents/Info.plist').write_bytes(plistlib.dumps(info))
        with self.assertRaises(ValueError):
            PACK['package_macos'](app, self.root, '1.2.4')
        run.assert_not_called()
        PACK['package_macos'](app, self.root, '1.2.3')
        arch, manual, updater = [call.args[0] for call in run.call_args_list]
        self.assertEqual(arch[-2:], ['-verify_arch', 'arm64'])
        self.assertEqual(manual[-1].name, 'Muse-Board-1.2.3-macOS-Apple-Silicon.zip')
        self.assertEqual(updater[2].name, 'Muse-Board-1.2.3-macOS-Apple-Silicon.app.tar.gz')
        self.assertEqual(updater[-3:], ['-C', app.parent, app.name])


if __name__ == '__main__':
    unittest.main()
