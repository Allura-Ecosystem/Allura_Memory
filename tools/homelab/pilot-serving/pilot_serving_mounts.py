"""Docker bind mounts for a prepared, quiescent local-identity installation."""

import argparse
import hashlib
import os
from pathlib import Path
import re
import shlex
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
POLICY_SHA256 = "e5bb8a58cbb05ef37f0a34133f595d127ffb6a7b4a5fb7cdbe761f0afd570291"
POLICY_MAX_BYTES = 65536

# Docker stores this verifier and the reviewer's digest in its command. It executes
# the verified buffer, so replacing the mounted file cannot change executed bytes.
POLICY_VERIFIER = """
import {createHash} from 'node:crypto';
import {openSync, closeSync, fstatSync, readSync, constants} from 'node:fs';
try {
    const fd = openSync(process.argv[1], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes;
    try {
        const file = fstatSync(fd);
        if (!file.isFile() || file.size > MAX_BYTES) throw new Error();
        const buffer = Buffer.alloc(file.size + 1);
        if (readSync(fd, buffer) !== file.size) throw new Error();
        bytes = buffer.subarray(0, file.size);
    } finally {
        closeSync(fd);
    }
    if (createHash('sha256').update(bytes).digest('hex') !== 'EXPECTED_DIGEST') throw new Error();
    const child = Bun.spawnSync([process.execPath, 'run', '-', process.argv[2]], {
        stdin: bytes, stdout: 'inherit', stderr: 'inherit',
    });
    process.exitCode = child.exitCode ?? 1;
} catch {
    console.error('Reviewed session policy unavailable. Keep the dashboard and ingress stopped.');
    process.exitCode = 1;
}
""".replace("EXPECTED_DIGEST", POLICY_SHA256).replace("MAX_BYTES", str(POLICY_MAX_BYTES))


def policy_mounts() -> list[str]:
    source = Path(__file__).resolve().with_name("session-policy.js")
    if "," in str(source):
        raise ValueError("Invalid session policy mount path")
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as policy:
        if not stat.S_ISREG(os.fstat(policy.fileno()).st_mode):
            raise ValueError("Expected a regular session policy file")
        digest = hashlib.sha256(policy.read(POLICY_MAX_BYTES + 1)).hexdigest()
    if digest != POLICY_SHA256:
        raise ValueError("Session policy differs from the reviewed revision")
    return ["--mount", f"type=bind,source={source},target={POLICY_PATH},readonly"]


def verified_policy_command(mode: str) -> list[str]:
    return ["/usr/local/bin/bun", "-e", POLICY_VERIFIER, "--", POLICY_PATH, mode]


def gated_server_command(command: list[str]) -> list[str]:
    verify = shlex.join(verified_policy_command("verify"))
    return ["-ec", verify + ' && exec /usr/local/bin/bun "$@"', "allura-session-policy", *command]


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
    runtime, *arguments = verified_policy_command("apply" if apply else "verify")
    subprocess.run([*engine, "run", "--rm", "--pull=never", "--network", "container:" + database_container,
                    "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
                    "--tmpfs", "/tmp:mode=1777", *options, *policy_mounts(),
                    "--entrypoint", runtime, image, *arguments],
                   env=env, check=True, timeout=60, stdout=subprocess.DEVNULL)


def desktop_options(state: Path) -> list[str]:
    """Only the dashboard may receive the private issuer socket and owner mapping."""
    issuer = os.environ.get("ALLURA_DESKTOP_ISSUER")
    owner = os.environ.get("ALLURA_DESKTOP_OWNER_ACCOUNT")
    source = os.environ.get("ALLURA_DESKTOP_SOCKET_DIR")
    if issuer is None and owner is None and source is None:
        return []
    if issuer != "enabled" or not source or not owner or not re.fullmatch(
            r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", owner):
        raise ValueError("Incomplete or invalid desktop issuer settings")
    directory = Path(source)
    if (not directory.is_absolute() or directory.resolve(strict=True) != directory
            or any(c in source for c in ',:"\r\n') or directory.is_relative_to(state)
            or state.is_relative_to(directory)):
        raise ValueError("Expected a dedicated absolute issuer directory outside dashboard state")
    info = directory.lstat()
    if (not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700
            or info.st_uid != (state / "security" / "anchor.key").lstat().st_uid
            or [p.name for p in directory.iterdir()] != ["issuer.sock"]):
        raise ValueError("Expected a private directory containing only the issuer socket")
    endpoint = (directory / "issuer.sock").lstat()
    if (not stat.S_ISSOCK(endpoint.st_mode) or endpoint.st_nlink != 1
            or endpoint.st_uid != info.st_uid or endpoint.st_mode & 0o077
            or not endpoint.st_mode & stat.S_IWUSR):
        raise ValueError("Expected the serving identity's private issuer socket")
    return ["--mount", f"type=bind,source={directory},target=/run/allura-desktop,readonly",
            "--env", "ALLURA_DESKTOP_ISSUER", "--env", "ALLURA_DESKTOP_OWNER_ACCOUNT"]


def create_dashboard(state: Path, name: str, image: str, database_container: str,
                     restart: bool, search_mode: str) -> None:
    """Create a serving candidate on the operator-selected Docker context."""
    desktop = desktop_options(state)
    run_session_policy(state, image, database_container)

    command = ["docker", "create", "--pull=never", "--name", name, "--read-only",
               "--cap-drop=ALL", "--security-opt=no-new-privileges",
               "--network", "container:" + database_container, "--tmpfs", "/tmp:mode=1777",
               *serving_state_mounts(state), *policy_mounts(), *desktop]
    if restart:
        command.append("--restart=unless-stopped")
    # Pass individual names so the credential never enters the command line.
    for key in ("ALLURA_IDENTITY_DATABASE_URL",
                "ALLURA_DASHBOARD_ORIGIN", "ALLURA_ACCESS_ISSUER",
                "ALLURA_DASHBOARD_AUDIENCE", "ALLURA_LOCAL_MEANINGS",
                "ALLURA_CODEX_MACHINE_CREDENTIALS"):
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
