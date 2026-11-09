import hashlib
import importlib.util
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('distribution', Path(__file__).with_name('ws-distribution.py'))
distribution = importlib.util.module_from_spec(spec)
spec.loader.exec_module(distribution)


class DistributionTests(unittest.TestCase):
    def test_channel_names_and_checksums(self):
        artifact = {'file': 'candidate.tar.gz', 'bytes': 3, 'sha256': hashlib.sha256(b'abc').hexdigest()}
        for version in ['0.1.8-nightly.20261109.900002', '0.1.8-nightly.20261109.ws-900002.1']:
            distribution.validate_channel({'schemaVersion': 1, 'version': version, 'archives': [artifact]})
        for name in ['../candidate.tar.gz', '/candidate.tar.gz', 'candidate*.tar.gz', '..', r'folder\candidate.tar.gz']:
            with self.assertRaises(ValueError):
                distribution.validate_channel({'schemaVersion': 1, 'version': version, 'archives': [dict(artifact, file=name)]})
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / artifact['file']
            path.write_bytes(b'abc')
            self.assertTrue(distribution.matches(path, artifact))
            path.write_bytes(b'abd')
            self.assertFalse(distribution.matches(path, artifact))


if __name__ == '__main__':
    unittest.main()
