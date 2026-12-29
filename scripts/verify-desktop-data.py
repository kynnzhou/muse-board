"""Read-only comparison of two isolated Muse Board test data copies (Python 3.11+)."""
import argparse
import hashlib
from pathlib import Path
import stat


def inventory(root):
    files = {}

    def visit(path):
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError('Links are not supported in test copies')
        if stat.S_ISDIR(info.st_mode):
            for child in path.iterdir():
                visit(child)
        elif stat.S_ISREG(info.st_mode):
            with path.open('rb') as file:
                files[path.relative_to(root).as_posix()] = (info.st_size, hashlib.file_digest(file, 'sha256').digest())
        else:
            raise ValueError('Expected only regular files and directories')

    visit(root)
    for name in ('board-work.sqlite3', 'asset_library/index.sqlite3'):
        if name not in files or not files[name][0]:
            raise ValueError(f'Missing or empty test database: {name}')
    if not any(name.startswith('asset_library/files/') and size for name, (size, _) in files.items()):
        raise ValueError('Seed the test library with at least one nonempty asset')
    return files


def verify(phase, before, after):
    source, target = before.resolve(), after.resolve()
    if before.samefile(after) or source in target.parents or target in source.parents:
        raise ValueError('Use separate test copies')
    old, new = inventory(before), inventory(after)
    # After a first launch, database migrations and new files are expected. Archived bytes must survive.
    if phase == 'migrated':
        old = {k: v for k, v in old.items() if k.startswith(('asset_library/files/', 'asset_exports/'))}
    elif new.keys() - old.keys():
        raise ValueError('Unexpected files in target copy')
    if any(new.get(k) != v for k, v in old.items()):
        raise ValueError('Missing or changed files in target copy')
    return len(old)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase', choices=['upgrade', 'migrated', 'rollback', 'uninstall'])
    parser.add_argument('before', type=Path)
    parser.add_argument('after', type=Path)
    args = parser.parse_args()
    try:
        count = verify(args.phase, args.before, args.after)
    except OSError:
        parser.error('Unable to read test copies. Check paths and permissions.')
    except ValueError as error:
        parser.error(str(error))
    print(f'{args.phase}: {count} files match / 已核对 {count} 个文件')
