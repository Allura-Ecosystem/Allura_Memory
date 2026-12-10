"""Docker bind mounts for a prepared, quiescent local-identity installation."""

import argparse
import os
from pathlib import Path
import re
import stat
import subprocess


def serving_state_mounts(state: Path) -> list[str]:
    security = state / "security"
    if not state.is_absolute() or state.resolve(strict=True) != state or ":" in str(state):
        raise ValueError("Expected an absolute state directory without symlinks or colons")
    if not stat.S_ISDIR(security.lstat().st_mode):
        raise ValueError("Expected the installation security directory")

    # The operator keeps the original journal in place. The serving process
    # needs a writable directory for temp-file creation, rename and fsync.
    mounts = ["--volume", f"{state}:/state:ro", "--volume", f"{security}:/state/security:rw"]
    entries = {entry.name: entry for entry in security.iterdir()}
    if not {"anchor.key", "anchor.json"} <= entries.keys():
        raise ValueError("Incomplete security anchor")
    for name, entry in sorted(entries.items()):
        info = entry.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or ":" in name:
            raise ValueError("Unexpected entry in the installation security directory")
        if name != "anchor.json":
            # A file bind cannot be renamed or unlinked by the serving UID.
            # Only the HMAC key is needed. Mask operator proofs and receipts.
            source = entry if name == "anchor.key" else Path("/dev/null")
            mounts.extend(["--volume", f"{source}:/state/security/{name}:ro"])
    return mounts


POLICY_PATH = "/run/allura-session-policy.js"


def policy_mounts() -> list[str]:
    source = Path(__file__).resolve().with_name("session-policy.js")
    if not source.is_file() or ":" in str(source):
        raise ValueError("Expected the repository-owned session policy")
    return ["--volume", f"{source}:{POLICY_PATH}:ro"]


def gated_server_command(command: list[str]) -> list[str]:
    return ["-ec", f'/usr/local/bin/bun {POLICY_PATH} verify && exec /usr/local/bin/bun "$@"',
            "allura-session-policy", *command]


def run_session_policy(state: Path, image: str, database_container: str, *, apply: bool = False,
                       environment=None, engine=("docker",)) -> None:
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", image):
        raise ValueError("Select the qualified local image by immutable digest")
    if not re.fullmatch(r"[a-f0-9]{64}", database_container):
        raise ValueError("Select the database network namespace by full container ID")
    if not state.is_absolute() or state.resolve(strict=True) != state or ":" in str(state):
        raise ValueError("Expected an absolute installation state path")
    config = state / "config.json"
    if not stat.S_ISREG(config.lstat().st_mode):
        raise ValueError("Expected a regular installation configuration")
    options = serving_state_mounts(state) if apply else ["--volume", f"{config}:/state/config.json:ro"]
    keys = ["ALLURA_IDENTITY_DATABASE_URL"]
    if apply:
        keys.append("ALLURA_INIT_DATABASE_URL")
    env = {**os.environ, **(environment or {})}
    for key in keys:
        if not env.get(key):
            raise ValueError("Missing credential for the selected policy operation")
        options.extend(["--env", key])
    subprocess.run([*engine, "run", "--rm", "--pull=never", "--network", "container:" + database_container,
                    "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
                    "--tmpfs", "/tmp:mode=1777", *options, *policy_mounts(),
                    "--entrypoint", "/usr/local/bin/bun", image, POLICY_PATH, "apply" if apply else "verify"],
                   env=env, check=True, timeout=60, stdout=subprocess.DEVNULL)


def create_dashboard(state: Path, name: str, image: str, database_container: str,
                     restart: bool, search_mode: str) -> None:
    """Create a serving candidate on the operator-selected Docker context."""
    run_session_policy(state, image, database_container)

    command = ["docker", "create", "--pull=never", "--name", name, "--read-only",
               "--cap-drop=ALL", "--security-opt=no-new-privileges",
               "--network", "container:" + database_container, "--tmpfs", "/tmp:mode=1777",
               *serving_state_mounts(state), *policy_mounts()]
    if restart:
        command.append("--restart=unless-stopped")
    # Pass individual names so the credential never enters the command line.
    for key in ("ALLURA_IDENTITY_DATABASE_URL",
                "ALLURA_DASHBOARD_ORIGIN", "ALLURA_ACCESS_ISSUER",
                "ALLURA_DASHBOARD_AUDIENCE", "ALLURA_LOCAL_MEANINGS"):
        if key in os.environ:
            command.extend(["--env", key])
    command.extend(["--env", "ALLURA_LOCAL_APPROVED_SEARCH_MODE=" + search_mode,
                    "--entrypoint", "/bin/sh", image,
                    *gated_server_command(["src/core-server.ts", "/state/config.json"])])
    subprocess.run(command, check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Create a dashboard container with protected serving keys.")
    parser.add_argument("--state", required=True, type=Path)
    parser.add_argument("--name", required=True)
    parser.add_argument("--image", required=True, help="Qualified local image SHA-256")
    parser.add_argument("--database-container", required=True, help="Full ID of the prepared database container")
    parser.add_argument("--search-mode", choices=("literal", "semantic"), required=True)
    parser.add_argument("--restart-unless-stopped", action="store_true")
    args = parser.parse_args()
    create_dashboard(args.state, args.name, args.image, args.database_container,
                     args.restart_unless_stopped, args.search_mode)
