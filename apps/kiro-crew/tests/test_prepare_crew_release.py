import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from prepare_crew_release import update_marketplace_source


class UpdateMarketplaceSourceTests(unittest.TestCase):
    def _make_repo(self, tmp, version='0.4.0'):
        root = Path(tmp) / 'repo'
        app = root / 'apps/kiro-crew'
        (app / 'release').mkdir(parents=True)
        (app / 'app.json').write_text(json.dumps({'name': 'outrider', 'version': version}))
        (root / 'app-registry.json').write_text(json.dumps([{
            'name': 'outrider',
            'gitUrl': 'https://github.com/appetizers-io/outrider',
            'branch': 'main',
            'subdirectory': 'apps/kiro-crew',
        }]))
        lock = Path(tmp) / 'runtime.json'
        lock.write_text(json.dumps({'version': 'v0.5.0', 'artifacts': {}}))
        return root, lock

    def test_updates_version_and_runtime_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, lock = self._make_repo(tmp, '0.4.0')
            update_marketplace_source('v0.5.0', root, lock)
            manifest = json.loads((root / 'apps/kiro-crew/app.json').read_text())
            self.assertEqual(manifest['version'], '0.5.0')
            self.assertEqual((root / 'apps/kiro-crew/release/runtime.json').read_bytes(), lock.read_bytes())

    def test_refuses_downgrade(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, lock = self._make_repo(tmp, '0.6.0')
            with self.assertRaisesRegex(ValueError, 'Refusing to downgrade'):
                update_marketplace_source('v0.5.0', root, lock)


if __name__ == '__main__':
    unittest.main()
