"""Compare both private replay routes and require closed failure for bad inputs."""
import io
import os
from pathlib import Path
import runpy
import subprocess
import tarfile
import tempfile
from unittest.mock import patch

api = runpy.run_path(str(Path(__file__).with_name("fixture_sources.py")))
archive, donor_files = api["archive"], api["donor_files"]
selector, scratch = api["SELECTOR"], api["SCRATCH"]
donor, pilot = api["DONOR"], api["PILOT"]


def rejected(revision):
    try:
        archive(revision)
    except (OSError, SystemExit):
        return
    raise AssertionError("Accepted unverified source")


def test_replay():
    assert scratch.resolve() == scratch
    assert subprocess.check_output(["git", "branch", "--show-current"], cwd=api["REPO"]).strip() in (b"beta-v3", b"release/1.3")
    subprocess.run(["git", "check-ignore", "-q", "_bmad/render/beta3-sources-test"], cwd=api["REPO"], check=True)
    scratch.mkdir(parents=True, exist_ok=True)
    source = {revision: archive(revision) for revision in (pilot, donor)}
    files = donor_files(donor)
    render = api["render_scoped"]
    view = "foundation/src/local-account-view.ts"
    for name in ("native-lifetime.sql", "native-lifetime.patch",
                 "resume-permanent-worker.test.ts", "resume-lifetime-worker.test.ts"):
        assert b"__PINNED_SYSTEM_WORKSPACE__" not in render(name, files)
        try:
            render(name, {**files, view: files[view] + b" "})
        except SystemExit:
            continue
        raise AssertionError("Accepted a changed donor")
    with tempfile.TemporaryDirectory(prefix="beta3-sources-", dir=scratch) as folder:
        root = Path(folder)
        with patch.dict(os.environ, {selector: root.name}), patch.object(
                subprocess, "check_output", side_effect=AssertionError("Unexpected Git fallback")):
            for revision, data in source.items():
                path = root / (revision + ".tar")
                rejected(revision)
                path.write_bytes(data)
                path.chmod(0o600)
                assert archive(revision) == data
                with tarfile.open(fileobj=io.BytesIO(data)) as tree:
                    assert tree.pax_headers.get("comment") == revision
                path.chmod(0o644)
                rejected(revision)
                path.chmod(0o600)
                path.write_bytes(data[:-1] + bytes([data[-1] ^ 1]))
                rejected(revision)
                path.unlink()
                other = root / "copy"
                other.write_bytes(data)
                other.chmod(0o600)
                path.symlink_to(other)
                rejected(revision)
                path.unlink()
                other.rename(path)
            assert donor_files(donor) == files and len(files) == 5
            root.chmod(0o755)
            rejected(pilot)
            root.chmod(0o700)
            for value in ("", str(root), "../" + root.name, root.name + "/."):
                os.environ[selector] = value
                rejected(pilot)


if __name__ == "__main__":
    os.umask(0o077)
    test_replay()
    print("Both pinned inputs matched. All 17 invalid input cases were refused.")
