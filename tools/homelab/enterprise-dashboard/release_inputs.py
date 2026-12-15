"""Describe the origin of every isolated 053 payload. Never grant release admission."""
import hashlib
import io
import json
from pathlib import Path
import re
import tarfile

from fixture_sources import archive, donor_files, DONOR, PILOT, SOURCES, render_scoped


SERVER = "src/core-server.ts"
STARTUP = Path(__file__).with_name("permanent-startup.ts")
PILOT_SERVER = "4b8f71862bd342ec3d8cb61bc8d5a1bfde21bc4cb4b57c20a278d331292779bf"


DASHBOARD = {"dashboard/app.js", "dashboard/app.css", "dashboard/allura-lettermark.png"}


def permanent_readme():
    source = STARTUP.with_name("README.md").read_bytes()
    start = b"#### Starting the combined private package\n"
    end = b"<!-- end combined package guidance -->\n"
    if source.count(start) != 1 or source.count(end) != 1 or source.index(end) <= source.index(start):
        raise SystemExit("Unrecognized combined package guidance")
    return source[source.index(start):source.index(end)]


def permanent_server(original, services):
    """Replace only the pilot's command dispatch. Keep the original imports and native checks."""
    command = b"if(import.meta.main){await main();}\n"
    overlay = STARTUP.read_bytes()
    marker = b"__PERMANENT_INPUTS__"
    if (hashlib.sha256(original).hexdigest() != PILOT_SERVER or not original.endswith(command)
            or overlay.count(marker) != 1 or len(services) != 13 or not DASHBOARD <= services.keys()):
        raise SystemExit("Unrecognized permanent server input")
    pins = json.dumps(services, sort_keys=True, separators=(",", ":")).encode()
    return original.removesuffix(command) + overlay.replace(marker, pins)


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
        original_server = tree.extractfile("foundation/" + SERVER).read()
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
    check(len(inputs) == 165 and ({SERVER} | patched | donor.keys() | services | direct.keys() |
                                renamed.keys() | generated) <= inputs.keys())
    rows = {}
    for name, output in sorted(inputs.items()):
        path = renamed.get(name, "foundation/" + name)
        if name not in generated and name not in renamed:
            candidate = prepared / name
            check(candidate.resolve().is_relative_to(prepared) and not candidate.is_symlink()
                  and digest(candidate.read_bytes()) == output)
        if name == "README.md":
            check(digest(permanent_readme()) == output == digest((prepared / "core-package/README.md").read_bytes()))
            record = dict(origin="dashboard", sources=[name], transform="permanent_readme",
                          template=digest((here / name).read_bytes()), before=originals[path])
        elif name == SERVER:
            pins = {key: inputs[key] for key in sorted(services | DASHBOARD | {"src/native-lifetime.ts"})}
            check(digest(permanent_server(original_server, pins)) == output)
            record = dict(origin=PILOT, source=path, before=PILOT_SERVER, transform="permanent_server",
                          overlay=STARTUP.name, template=digest(STARTUP.read_bytes()), services=pins)
        elif name in services:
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


def check_profiles(standard, managed, core_packer, managed_packer, managed_server):
    """Compare two independently verified manifests. Neither may select the other at runtime."""
    old, new = standard["inputs"], managed["inputs"]
    if (any(standard[k] != managed[k] for k in ("sourceHead", "sourceDirty", "sourcePackageSha256"))
            or core_packer == managed_packer
            or standard["packScriptSha256"] != core_packer or managed["packScriptSha256"] != managed_packer
            or old.get(SERVER) != PILOT_SERVER or new.get(SERVER) != managed_server or managed_server == PILOT_SERVER
            or "bun.lock" not in old or old["bun.lock"] != new.get("bun.lock")):
        raise ValueError("Mismatched core and permanent build inputs")

    def migrations(inputs):
        return sorted(name for name in inputs if name.startswith("migrations/"))

    predecessor = migrations(old)
    successor = "migrations/053-system-device-lifetime.sql"
    services = {"src/resume-app.ts", "src/native-lifetime.ts"}
    if (len(predecessor) != 52 or any(not k.startswith(f"migrations/{i:03}-")
                                      for i, k in enumerate(predecessor, 1))
            or migrations(new) != [*predecessor, successor]
            or any(new[k] != old[k] for k in predecessor)
            or services.intersection(old) or not services <= new.keys()):
        raise ValueError("Unexpected application or migration history")
