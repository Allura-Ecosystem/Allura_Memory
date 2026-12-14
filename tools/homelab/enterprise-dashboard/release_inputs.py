"""Describe the origin of every isolated 053 payload. Never grant release admission."""
import hashlib
import io
from pathlib import Path
import re
import tarfile

from fixture_sources import archive, donor_files, DONOR, PILOT, SOURCES, render_scoped


def verify_origins(inputs, additions, combined, prepared):
    here = Path(__file__).resolve().parent

    def check(ok):
        if not ok:
            raise SystemExit("Unknown 053 release input or source")

    def digest(data):
        return hashlib.sha256(data).hexdigest()

    data = archive(PILOT)
    check(digest(data) == SOURCES[PILOT][1])
    with tarfile.open(fileobj=io.BytesIO(data)) as tree:
        originals = {entry.name: digest(tree.extractfile(entry).read()) for entry in tree if entry.isfile()}
    files = donor_files(DONOR)
    donor = {name.removeprefix("foundation/"): digest(data) for name, data in files.items()}
    patched = set(re.findall(r"^\+\+\+ b/(\S+)$", (here / "native-lifetime.patch").read_text(), re.M))
    check(len(patched) == 7 and len(patched.intersection(donor)) == 3)
    services = (set(additions) - set(combined)) | {combined[1]}
    direct = {"migrations/053-system-device-lifetime.sql": "native-lifetime.sql",
              "src/native-lifetime.ts": "native-lifetime.ts"}
    renamed = {"README.md": "foundation/core-package/README.md",
               "dashboard/allura-lettermark.png": "public/brand/allura-lettermark-al-figma.png"}
    generated = {"package.json", "dashboard/app.css", "dashboard/app.js"}
    check(len(inputs) == 165 and (patched | donor.keys() | services | direct.keys() |
                                renamed.keys() | generated) <= inputs.keys())
    rows = {}
    for name, output in sorted(inputs.items()):
        path = renamed.get(name, "foundation/" + name)
        if name not in generated and name not in renamed:
            candidate = prepared / name
            check(candidate.resolve().is_relative_to(prepared) and not candidate.is_symlink()
                  and digest(candidate.read_bytes()) == output)
        if name in services:
            sources = combined if name == combined[1] else [name]
            record = dict(origin="dashboard", sources=[Path(p).name for p in sources],
                          transform="join" if name == combined[1] else "imports")
        elif name in direct:
            payload = (render_scoped(direct[name], files) if direct[name] == "native-lifetime.sql"
                       else (here / direct[name]).read_bytes())
            check(digest(payload) == output)
            record = dict(origin="dashboard", sources=[direct[name]], transform="copy")
            if direct[name] == "native-lifetime.sql":
                record.update(transform="render_scoped", donor=DONOR,
                              binding="foundation/src/local-account-view.ts",
                              template=digest((here / direct[name]).read_bytes()))
        elif name in generated:
            record = dict(origin="build", transform="manifest" if name == "package.json" else "compile")
        else:
            old = donor.get(name, originals.get(path))
            check(old and ((name in patched) == (old != output)))
            record = dict(origin=DONOR if name in donor else PILOT, source=path, before=old,
                          transform="native-lifetime.patch" if name in patched else "copy")
        if name in patched:
            record.update(patch="native-lifetime.patch", patchTransform="render_scoped",
                          binding="foundation/src/local-account-view.ts", donor=DONOR)
        rows[name] = dict(**record, sha256=output)
    return rows
