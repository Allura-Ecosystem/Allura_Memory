import os
import shutil
import socket
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from pilot_serving_mounts import (POLICY_SHA256, create_dashboard, gated_server_command,
                                  run_session_policy, serving_state_mounts, verified_policy_command)


class ServingStateMountsTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.state = Path(temporary.name).resolve()
        (self.state / "config.json").touch()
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
        environment = {"ALLURA_TRUSTED_LAPTOP_LOGIN": "fixture",
                       "ALLURA_CODEX_MACHINE_CREDENTIALS": "00000000-0000-4000-8000-000000000001:" + "a" * 64,
                       "ALLURA_IDENTITY_DATABASE_URL": "synthetic-db-credential",
                       "ALLURA_INIT_DATABASE_URL": "synthetic-operator-credential"}
        with patch.dict(os.environ, environment, clear=True), patch("subprocess.run") as run:
            create_dashboard(self.state, "candidate", image, database, True, "literal")
            self.assertEqual(run.call_count, 2)
            guard = run.call_args_list[0].args[0]
            self.assertEqual(guard[-1], "verify")
            self.assertIn(POLICY_SHA256, guard[-4])
            self.assertNotIn("ALLURA_INIT_DATABASE_URL", guard)
            self.assertNotIn("ALLURA_CODEX_MACHINE_CREDENTIALS", guard)
            command = run.call_args.args[0]
            self.assertEqual(command[:3], ["docker", "create", "--pull=never"])
            self.assertIn("container:" + database, command)
            self.assertIn("--read-only", command)
            self.assertIn("--cap-drop=ALL", command)
            self.assertIn("--restart=unless-stopped", command)
            self.assertIn("ALLURA_LOCAL_APPROVED_SEARCH_MODE=literal", command)
            self.assertIn("ALLURA_IDENTITY_DATABASE_URL", command)
            self.assertIn("ALLURA_CODEX_MACHINE_CREDENTIALS", command)
            self.assertNotIn(environment["ALLURA_CODEX_MACHINE_CREDENTIALS"], command)
            self.assertNotIn("ALLURA_INIT_DATABASE_URL", command)
            self.assertNotIn(environment["ALLURA_IDENTITY_DATABASE_URL"], command)
            self.assertNotIn("ALLURA_TRUSTED_LAPTOP_LOGIN", command)
            self.assertEqual(command[-2:], ["src/core-server.ts", "/state/config.json"])
            self.assertIn(image, command)
            self.assertIn("verify && exec", command[-4])
            self.assertEqual(command.count(f"{self.state}:/state:ro"), 1)
            self.assertTrue(run.call_args.kwargs["check"])

    def test_owner_settings_and_socket_are_one_private_opt_in(self):
        with tempfile.TemporaryDirectory() as parent, socket.socket(socket.AF_UNIX) as listener:
            directory = Path(parent).resolve() / "private"
            directory.mkdir(mode=0o700)
            location = directory / "issuer.sock"
            listener.bind(str(location))
            location.chmod(0o700)
            settings = {
                "ALLURA_DESKTOP_ISSUER": "enabled",
                "ALLURA_DESKTOP_OWNER_ACCOUNT": "00000000-0000-4000-8000-000000000001",
                "ALLURA_DESKTOP_SOCKET_DIR": str(directory),
            }

            def launch(values):
                env = {"ALLURA_IDENTITY_DATABASE_URL": "fixture", **values}
                with patch.dict(os.environ, env, clear=True), patch("subprocess.run") as run:
                    create_dashboard(self.state, "candidate", "sha256:" + "a" * 64, "b" * 64, True, "literal")
                    return [call.args[0] for call in run.call_args_list]

            guard, command = launch(settings)
            self.assertIn(f"type=bind,source={directory},target=/run/allura-desktop,readonly", command)
            self.assertNotIn("ALLURA_DESKTOP_SOCKET_DIR", command)
            self.assertNotIn(settings["ALLURA_DESKTOP_OWNER_ACCOUNT"], command)
            for key in ("ALLURA_DESKTOP_ISSUER", "ALLURA_DESKTOP_OWNER_ACCOUNT"):
                self.assertIn(key, command)
                self.assertNotIn(key, guard)
                self.assertNotIn(key, launch({})[-1])
            for missing in settings:
                with self.assertRaises(ValueError):
                    launch({k:v for k,v in settings.items() if k != missing})
            alias = directory.with_name("alias")
            alias.symlink_to(directory)
            for override in ({"ALLURA_DESKTOP_ISSUER":"true"},
                             {"ALLURA_DESKTOP_OWNER_ACCOUNT":"not-an-id"},
                             {"ALLURA_DESKTOP_SOCKET_DIR":str(alias)}):
                with self.assertRaises(ValueError):
                    launch({**settings, **override})
            extra = directory / "unexpected"
            extra.touch()
            with self.assertRaises(ValueError):
                launch(settings)
            extra.unlink()
            for target in (directory, location):
                target.chmod(0o750)
                with self.assertRaises(ValueError):
                    launch(settings)
                target.chmod(0o700)
            moved = directory.with_name("moved")
            location.rename(moved)
            location.symlink_to(moved)
            with self.assertRaises(ValueError):
                launch(settings)
            location.unlink()
            location.touch(mode=0o600)
            with self.assertRaises(ValueError):
                launch(settings)

    def test_missing_or_edited_policy_stops_all_host_entrypoints_before_docker(self):
        copy = self.state / "operator"
        copy.mkdir()
        source = Path(__file__).resolve().with_name("session-policy.js")
        reviewed = copy / source.name
        image, database = "sha256:" + "a" * 64, "b" * 64
        environment = {"ALLURA_IDENTITY_DATABASE_URL": "fixture", "ALLURA_INIT_DATABASE_URL": "fixture"}
        with patch("pilot_serving_mounts.__file__", str(copy / "pilot_serving_mounts.py")), \
             patch.dict(os.environ, environment, clear=True), patch("subprocess.run") as run:
            for condition in ("missing", "comment appended"):
                if condition == "comment appended":
                    shutil.copyfile(source, reviewed)
                    with reviewed.open("ab") as policy:
                        policy.write(b"\n// inert qualification change\n")
                with self.subTest(condition=condition):
                    for apply in (True, False):
                        with self.assertRaises((FileNotFoundError, ValueError)):
                            run_session_policy(self.state, image, database, apply=apply)
                    with self.assertRaises((FileNotFoundError, ValueError)):
                        create_dashboard(self.state, "test", image, database, False, "literal")
                    run.assert_not_called()

    def test_stored_restart_command_pins_same_digest_as_operator(self):
        start = gated_server_command(["src/core-server.ts", "/state/config.json"])
        for mode in ("apply", "verify"):
            self.assertIn(POLICY_SHA256, verified_policy_command(mode)[2])
        self.assertIn(POLICY_SHA256, start[1])
        self.assertIn("verify && exec", start[1])

    def test_failed_fence_never_creates_dashboard(self):
        with patch.dict(os.environ, {"ALLURA_IDENTITY_DATABASE_URL": "fixture"}, clear=True), \
             patch("subprocess.run", side_effect=RuntimeError("fence unavailable")) as run:
            with self.assertRaisesRegex(RuntimeError, "fence unavailable"):
                create_dashboard(self.state, "candidate", "sha256:" + "a" * 64, "b" * 64, False, "literal")
            self.assertEqual(run.call_count, 1)
            self.assertEqual(run.call_args.args[0][-1], "verify")

    def test_policy_operator_uses_protected_mounts_and_explicit_credentials(self):
        env = {"ALLURA_IDENTITY_DATABASE_URL": "synthetic-serving", "ALLURA_INIT_DATABASE_URL": "synthetic-owner"}
        with patch.dict(os.environ, {}, clear=True), patch("subprocess.run") as run:
            run_session_policy(self.state, "sha256:" + "a" * 64, "b" * 64, apply=True, environment=env)
            cmd = run.call_args.args[0]
            self.assertIn("ALLURA_INIT_DATABASE_URL", cmd)
            self.assertIn("ALLURA_IDENTITY_DATABASE_URL", cmd)
            self.assertNotIn("synthetic-owner", cmd)
            self.assertEqual(cmd[-1], "apply")
            self.assertIn(f"{self.security}/anchor.key:/state/security/anchor.key:ro", cmd)
            self.assertIn(f"{self.state}:/state:ro", cmd)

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
