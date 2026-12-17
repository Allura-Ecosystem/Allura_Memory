"""Build the standalone local-profile command. It contains no operator inputs."""
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import stat
import sys
import tarfile


def pack(folder):
    source = Path(__file__).resolve().with_name("permanent-host.ts")
    if not source.is_file() or source.is_symlink() or folder.resolve() != folder:
        raise SystemExit("Expected the maintained command and an absolute output directory")
    private = folder.stat()
    if not stat.S_ISDIR(private.st_mode) or private.st_uid != os.getuid() or private.st_mode & 0o077:
        raise SystemExit("Expected a private output directory")
    name = "allura-permanent-host-v1"
    body = source.read_bytes()
    manifest = dict(contract=name, runtime="bun@1.3.14", inputs={source.name: sha256(body).hexdigest()})
    files = {source.name: body, "release.json": json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()}
    path = folder / (name + ".tar")
    with path.open("xb") as output, tarfile.open(fileobj=output, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for file, content in files.items():
            entry = tarfile.TarInfo(file)
            entry.size = len(content)
            entry.mode = 0o400
            archive.addfile(entry, BytesIO(content))
    with tarfile.open(path, "r") as check:
        if check.getnames() != list(files) or any(
            not entry.isfile() or check.extractfile(entry).read() != files[entry.name] for entry in check
        ):
            raise SystemExit("Unexpected command archive")
    print(json.dumps(dict(archive=path.name, sha256=sha256(path.read_bytes()).hexdigest(), **manifest)))


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) != 2:
        raise SystemExit("Usage: pack-host.py PRIVATE_OUTPUT_DIRECTORY")
    pack(Path(sys.argv[1]))
