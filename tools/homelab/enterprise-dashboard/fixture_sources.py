"""Private Beta 3 development inputs. No Git history, remotes or installations are changed."""
import hashlib
import io
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile

REPO = Path(__file__).resolve().parents[3]
SCRATCH = REPO / "_bmad/render"
PILOT = "81f339ed98309b9dbed24c97c271aadb5ea7202a"
DONOR = "5e6647dc8d862247c945bd8065f51e4a49f18c07"
DONOR_FILES = tuple("foundation/src/" + name + ".ts" for name in
                    ("local-identity-persistence", "persistence", "local-machine",
                     "local-machine-api", "local-account-view"))
SOURCES = {
    PILOT: (("foundation", "public/brand"), "067a8ef5fe7b00a627b1bae50b63e8ca2b817a5c5ec2a0c35665781f78cd0906"),
    DONOR: (DONOR_FILES, "40351ea4eaa15b436c5536b65c02b8d471c0a0a464b642019578deebca319023"),
}
SELECTOR = "ALLURA_BETA3_ARCHIVES"


def require(ok):
    if not ok:
        raise SystemExit("Unverified private development input")


def archive(revision):
    paths, expected = SOURCES[revision]
    if SELECTOR not in os.environ:
        return subprocess.check_output(["git", "archive", revision, *paths], cwd=REPO)
    name = os.environ[SELECTOR]
    require(re.fullmatch(r"beta3-sources-[a-z0-9_]{8}", name))
    directory = SCRATCH / name
    require(directory.resolve() == directory)
    info = directory.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and info.st_mode & 0o077 == 0)
    path = directory / (revision + ".tar")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size < 16_000_000 and
                info.st_uid == os.getuid() and info.st_mode & 0o077 == 0)
        data = handle.read(16_000_000)
    require(hashlib.sha256(data).hexdigest() == expected)
    return data


def donor_files(revision):
    require(revision == DONOR)
    with tarfile.open(fileobj=io.BytesIO(archive(revision))) as tree:
        require(tree.pax_headers.get("comment") == revision)
        files = {item.name: tree.extractfile(item).read() for item in tree if item.isfile()}
    require(set(files) == set(DONOR_FILES))
    return files


def main():
    os.umask(0o077)
    require(len(sys.argv) == 1 and SELECTOR not in os.environ and SCRATCH.resolve() == SCRATCH)
    require(subprocess.check_output(["git", "branch", "--show-current"], cwd=REPO).strip() in (b"beta-v3", b"release/1.3"))
    subprocess.run(["git", "check-ignore", "-q", "_bmad/render/beta3-sources-test"], cwd=REPO, check=True)
    SCRATCH.mkdir(parents=True, exist_ok=True)
    directory = Path(tempfile.mkdtemp(prefix="beta3-sources-", dir=SCRATCH))
    for revision, (_, digest) in SOURCES.items():
        data = archive(revision)
        require(hashlib.sha256(data).hexdigest() == digest)
        with tarfile.open(fileobj=io.BytesIO(data)) as tree:
            require(tree.pax_headers.get("comment") == revision)
            require(all(item.isfile() or item.isdir() for item in tree))
        with (directory / (revision + ".tar")).open("xb") as handle:
            handle.write(data)
    print(directory.name)


def render_scoped(name, sources):
    """Resolve the private fixture binding only from the digest-pinned donor bytes."""
    expected = {"native-lifetime.sql": 4, "native-lifetime.patch": 2,
                "resume-permanent-worker.test.ts": 1, "resume-lifetime-worker.test.ts": 1}
    require(name in expected)
    view = sources["foundation/src/local-account-view.ts"]
    require(hashlib.sha256(view).hexdigest() == "e21c6b046faf7300690cd8ce69011b44b9bb4ccebb09bf00424ce58ff0d7eb69")
    marker = b"__PINNED_SYSTEM_WORKSPACE__"
    ids = re.findall(rb"row\.groupId==='allura-system'&&row\.workspaceId==='([0-9a-f-]{36})'", view)
    template = Path(__file__).with_name(name).read_bytes()
    require(len(ids) == 1 and template.count(marker) == expected[name])
    return template.replace(marker, ids[0])


if __name__ == "__main__":
    main()
