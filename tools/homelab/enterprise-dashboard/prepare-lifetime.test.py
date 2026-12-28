"""Compose a private native successor fixture. Never prepare an installed tree."""
import hashlib
import io
from pathlib import Path
import subprocess
import tarfile
import tempfile

from fixture_sources import archive as source_archive, donor_files, render_scoped
from prepare import HERE, REVISION, export_digest, once

REPO = HERE.parents[2]
DONOR = "5e6647dc8d862247c945bd8065f51e4a49f18c07"
INPUTS = {
    "local-identity-persistence": "654f8dfd5df20dab5288ec3e987be7ca48528cfb20f2b154c9f72fa9e014d078",
    "persistence": "087ea01305280d1d7dd9bdea680770bbb248adb5dddc2594b71c31cfa17cbe3e",
    "local-machine": "30c5cdb2ddbbfc7340b7329c49d717fd0f03c2e3859287f1bc1e05c8c43006a1",
    "local-machine-api": "09db449b9edb843195ab8526dfff4b12777643f1e869c5e63f675b267d4812a9",
    "local-account-view": "e21c6b046faf7300690cd8ce69011b44b9bb4ccebb09bf00424ce58ff0d7eb69",
}
SUCCESSOR = "31e4ce65c41c873f0f6ea0688ab2af8ce6e73e837cc6b0674279545104b37042"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def git(*args):
    return subprocess.check_output(["git", *args], cwd=REPO)


def prepare_native():
    scratch = REPO / "_bmad/render"
    if (scratch.resolve() != scratch or git("branch", "--show-current").strip() not in (b"beta-v3", b"release/1.3")
            or REVISION != "81f339ed98309b9dbed24c97c271aadb5ea7202a"):
        raise SystemExit("Unexpected private fixture root or pilot")
    git("check-ignore", "-q", "_bmad/render/lifetime-test")
    scratch.mkdir(parents=True, exist_ok=True)
    out = Path(tempfile.mkdtemp(prefix="lifetime-", dir=scratch))
    root = out / "foundation"
    archive = source_archive(REVISION)
    with tarfile.open(fileobj=io.BytesIO(archive)) as tree:
        tree.extractall(out, filter="data")
    if (export_digest(root) != (HERE / "pilot.sha256").read_text().strip()
            or (root / "bun.lock").read_bytes() != (REPO / "foundation/bun.lock").read_bytes()):
        raise SystemExit("Unexpected pilot or dependency lock")
    donor = donor_files(DONOR)
    sql = render_scoped("native-lifetime.sql", donor)
    if digest(sql) != SUCCESSOR:
        raise SystemExit("Unexpected private successor")
    for name, expected in INPUTS.items():
        path = f"src/{name}.ts"
        data = donor[f"foundation/{path}"]
        if digest(data) != expected:
            raise SystemExit("Unexpected donor " + path)
        (root / path).write_bytes(data)
    # The CLI, desktop support and shared release verifiers remain the pilot's.
    subprocess.run(["patch", "--batch", "--forward", "--fuzz=0", "-s", "-p1"], cwd=root,
                   input=render_scoped("native-lifetime.patch", donor), check=True)
    with (root / "migrations/053-system-device-lifetime.sql").open("xb") as output:
        output.write(sql)
    for path in ("src/native-lifetime.ts", "tests/resume-lifetime.test.ts",
                 "tests/resume-lifetime-worker.test.ts", "tests/resume-owned.ts"):
        source = (HERE / Path(path).name).read_text()
        if path == "tests/resume-lifetime-worker.test.ts":
            source = render_scoped(Path(path).name, donor).decode()
        if path == "tests/resume-owned.ts":
            source = once(source, "worker:'session'", "worker:'lifetime'|'session'")
        with (root / path).open("x") as output:
            output.write(source)
    (out / "prepared.sha256").write_text(export_digest(root) + "\n")
    (root / "node_modules").symlink_to(REPO / "foundation/node_modules")
    return out


if __name__ == "__main__":
    print(prepare_native())
