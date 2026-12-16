"""Regression checks for the boundary between the two private build outputs."""
import copy
import hashlib
import runpy
import tempfile
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

from release_inputs import PILOT_SERVER, check_profiles


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def package(extra=False):
    paths = {f"migrations/{i:03}-example.sql": digest(str(i)) for i in range(1, 53)}
    paths.update({"src/core-server.ts": PILOT_SERVER, "bun.lock": digest("lock")})
    if extra:
        paths.update({"src/core-server.ts": digest("managed"), "src/resume-app.ts": digest("app"),
                      "src/native-lifetime.ts": digest("native"),
                      "migrations/053-system-device-lifetime.sql": digest("53")})
    return dict(inputs=paths, sourceHead="a" * 40, sourceDirty=False, sourcePackageSha256=digest("package"), packScriptSha256=digest(str(extra)))


class Profiles(unittest.TestCase):
    def setUp(self):
        self.standard, self.managed = package(), package(True)
        self.pins = (digest("False"), digest("True"), digest("managed"))

    def check(self):
        check_profiles(self.standard, self.managed, *self.pins)

    def test_distinct_outputs(self):
        self.check()

    def test_crossed_packages_and_replaced_builder(self):
        with self.assertRaises(ValueError):
            check_profiles(self.managed, self.standard, *self.pins)
        self.standard["packScriptSha256"] = self.managed["packScriptSha256"]
        with self.assertRaises(ValueError):
            self.check()

    def test_mixed_history_and_incomplete_application(self):
        for name in self.managed["inputs"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                broken = copy.deepcopy(self.managed)
                del broken["inputs"][name]
                check_profiles(self.standard, broken, *self.pins)
        for name in ("bun.lock", "migrations/051-example.sql", "src/core-server.ts"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                broken = copy.deepcopy(self.managed)
                broken["inputs"][name] = digest("other")
                check_profiles(self.standard, broken, *self.pins)

    def test_wrong_build_and_unexpected_migrations(self):
        for field, value in (("sourceHead", "b" * 40), ("sourceDirty", True)):
            with self.subTest(field=field), self.assertRaises(ValueError):
                check_profiles(self.standard, dict(self.managed, **{field: value}), *self.pins)
        self.standard["inputs"]["migrations/053-extra.sql"] = digest("unexpected")
        with self.assertRaises(ValueError):
            self.check()


class BrowserTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.packer = runpy.run_path(str(Path(__file__).with_name("pack-permanent.test.py")))

    def test_bundled_browser_needs_no_local_input(self):
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root).resolve()
            self.packer["test_browser"](folder, folder, "bundled")
            self.assertEqual(list(folder.iterdir()), [])

    def test_unknown_missing_linked_and_changed_browser_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root).resolve()
            check = self.packer["test_browser"]
            archive = folder / self.packer["BROWSER_ARCHIVE"]
            with self.assertRaisesRegex(SystemExit, "Unknown"):
                check(folder, folder, "external")
            with self.assertRaisesRegex(SystemExit, "Expected"):
                check(folder, folder, "chrome-159")
            other = folder / "different"
            other.write_bytes(b"invalid")
            archive.symlink_to(other)
            with self.assertRaisesRegex(SystemExit, "Expected"):
                check(folder, folder, "chrome-159")
            archive.unlink()
            with archive.open("xb") as f:
                f.truncate(131925368)
            with self.assertRaisesRegex(SystemExit, "Changed"):
                check(folder, folder, "chrome-159")
            self.assertFalse((folder / "test-browser").exists())


if __name__ == "__main__":
    unittest.main()
