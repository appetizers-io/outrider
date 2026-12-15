"""Stage a versioned Crew app after verifying published CLI downloads."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import re
import subprocess
import tempfile

from pin_crew_runtime import make_lock

ROOT = Path(__file__).resolve().parents[1]


def validate_registry(root, app):
    entries = json.loads((root / 'app-registry.json').read_text())
    manifest = json.loads((app / 'app.json').read_text())
    expected = [{
        'name': manifest['name'],
        'gitUrl': 'https://github.com/appetizers-io/outrider',
        'branch': 'main',
        'subdirectory': 'apps/kiro-crew',
    }]
    if entries != expected:
        raise ValueError('Registry must contain exactly one matching Outrider source entry')


def verify_archives(lock, directory):
    for artifact in lock['artifacts'].values():
        path = directory / artifact['name']
        if hashlib.sha256(path.read_bytes()).hexdigest() != artifact['sha256']:
            raise ValueError(f'Published archive checksum mismatch: {path.name}')


def stage_app(version, downloads, destination):
    validate_registry(ROOT, ROOT / 'apps/kiro-crew')
    lock = make_lock(version, (downloads / 'checksums.txt').read_text())
    verify_archives(lock, downloads)
    # Only create the staging tree after every published archive is verified.
    shutil.copytree(ROOT / 'apps/kiro-crew', destination)
    manifest_path = destination / 'app.json'
    manifest = json.loads(manifest_path.read_text())
    manifest['version'] = version.removeprefix('v')
    manifest_path.write_text(json.dumps(manifest, indent=2) + '\n')
    (destination / 'release/runtime.json').write_text(json.dumps(lock, indent=2) + '\n')


def update_marketplace_source(version, source_root, lock_path):
    app = Path(source_root) / 'apps/kiro-crew'
    manifest_path = app / 'app.json'
    manifest = json.loads(manifest_path.read_text())
    target = version.removeprefix('v')

    def parts(value):
        return tuple(map(int, value.split('.')))

    if parts(manifest['version']) > parts(target):
        raise ValueError(f"Refusing to downgrade the marketplace app from {manifest['version']} to {target}")
    manifest['version'] = target
    manifest_path.write_text(json.dumps(manifest, indent=2) + '\n')
    (app / 'release/runtime.json').write_bytes(Path(lock_path).read_bytes())
    validate_registry(Path(source_root), app)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('version')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--update-source', type=Path)
    parser.add_argument('--lock', type=Path)
    args = parser.parse_args()
    # Validate the tag before passing it to gh. make_lock also validates it.
    if not re.fullmatch(r'v\d+\.\d+\.\d+', args.version):
        parser.error('Use an exact stable version, such as v0.2.0')
    if args.update_source is not None:
        if args.lock is None:
            parser.error('--lock is required with --update-source')
        update_marketplace_source(args.version, args.update_source, args.lock)
        return
    if args.output is None:
        parser.error('--output is required when staging a release')
    with tempfile.TemporaryDirectory() as temporary:
        downloads = Path(temporary)
        command = ['gh', 'release', 'download', args.version, '--repo',
                   'appetizers-io/outrider', '--dir', temporary]
        subprocess.run(command + ['--pattern', 'checksums.txt'], check=True)
        lock = make_lock(args.version, (downloads / 'checksums.txt').read_text())
        subprocess.run(command + [arg for artifact in lock['artifacts'].values()
                                  for arg in ('--pattern', artifact['name'])], check=True)
        stage_app(args.version, downloads, args.output)


if __name__ == '__main__':
    main()
