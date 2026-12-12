import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from pilot_serving_mounts import create_dashboard, serving_state_mounts


class ServingStateMountsTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.state = Path(temporary.name).resolve()
        self.security = self.state / "security"
        self.security.mkdir(mode=0o700)
        for name in ("anchor.json", "anchor.key", "owner-proof.json"):
            (self.security / name).touch(mode=0o600)

    def test_journal_stays_in_place_while_key_and_proof_are_protected(self):
        self.assertEqual(serving_state_mounts(self.state), [
            "--volume", f"{self.state}:/state:ro",
            "--volume", f"{self.security}:/state/security:rw",
            "--volume", f"{self.security}/anchor.key:/state/security/anchor.key:ro",
            "--volume", "/dev/null:/state/security/owner-proof.json:ro",
        ])

    def test_create_uses_serving_identity_and_qualified_image(self):
        image = "sha256:" + "a" * 64
        database = "b" * 64
        environment = {"ALLURA_IDENTITY_DATABASE_URL": "synthetic-db-credential",
                       "ALLURA_INIT_DATABASE_URL": "synthetic-operator-credential"}
        with patch.dict(os.environ, environment, clear=True), patch("subprocess.run") as run:
            create_dashboard(self.state, "candidate", image, database, True, "literal")
            command = run.call_args.args[0]
            self.assertEqual(command[:3], ["docker", "create", "--pull=never"])
            self.assertIn("container:" + database, command)
            self.assertIn("--read-only", command)
            self.assertIn("--cap-drop=ALL", command)
            self.assertIn("--restart=unless-stopped", command)
            self.assertIn("ALLURA_LOCAL_APPROVED_SEARCH_MODE=literal", command)
            self.assertIn("ALLURA_IDENTITY_DATABASE_URL", command)
            self.assertNotIn("ALLURA_INIT_DATABASE_URL", command)
            self.assertNotIn(environment["ALLURA_IDENTITY_DATABASE_URL"], command)
            self.assertEqual(command[-3:], [image, "src/core-server.ts", "/state/config.json"])
            self.assertEqual(command.count(f"{self.state}:/state:ro"), 1)
            self.assertTrue(run.call_args.kwargs["check"])

    def test_refuses_invalid_security_entries_before_docker_create(self):
        invalid = self.security / "unexpected"
        for create in (lambda: invalid.symlink_to("anchor.key"),
                       lambda: os.link(self.security / "anchor.key", invalid),
                       lambda: invalid.mkdir()):
            with self.subTest(create=create):
                create()
                with self.assertRaises(ValueError):
                    serving_state_mounts(self.state)
                if invalid.is_dir():
                    invalid.rmdir()
                else:
                    invalid.unlink()
        (self.security / "anchor.key").unlink()
        with self.assertRaises(ValueError):
            serving_state_mounts(self.state)


if __name__ == "__main__":
    unittest.main()
