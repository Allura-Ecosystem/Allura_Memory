"""Build and verify a private 052 archive, then prepare a separate supervised test copy."""
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tarfile

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
PILOT = "81f339ed98309b9dbed24c97c271aadb5ea7202a"
OVERLAY = ("fixture_sources.py", "prepare.py", "prepare-resume.test.py", "pack-resume.test.py", "pilot.sha256",
           "account.tsx", "navigation.tsx", "navigation.css", "resume-home.tsx", "resume-cards.tsx",
           "connections.tsx", "buzz-app.tsx")
ADDITIONS = {f"src/{name}.ts" for name in (
    "resume", "resume-contract", "resume-assessment", "resume-journal", "resume-native",
    "resume-session", "resume-auto", "resume-client", "resume-app", "resume-policy", "client-consent",
)}
# Never remove a dependency of a retained source. Check the assembled graph
# below, including type imports. The compiled dashboard keeps its whole graph.
EXCLUDED = {f"src/{name}.ts" for name in (
    "oauth-consent-transport", "preserved-case-inventory", "db-test-target",
    "ci-contract", "dashboard-transport", "verification-evidence",
    "dashboard-view", "test-runner", "db-test-runner", "dashboard-graph", "transform-text",
)}


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read(path):
    return json.loads(path.read_bytes())


def verify_files(root, inputs):
    actual = {str(path.relative_to(root)) for path in root.rglob("*") if path.is_file()}
    require(actual == set(inputs) | {"release.json"}, "Unexpected archive contents")
    for name, digest in inputs.items():
        require(sha(root / name) == digest, "Mismatched input " + name)


def provenance():
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=REPO).decode().strip()

    return {"revision": git("rev-parse", "HEAD"), "dirty": bool(git("status", "--porcelain")),
            "files": {name: sha(HERE / name) for name in (*OVERLAY, *sorted(Path(f).name for f in ADDITIONS))}}


def verify_foundation(root):
    # Verify the exported tree independently of the enclosing worktree's HEAD.
    archive = runpy.run_path(str(HERE / "fixture_sources.py"))["archive"](PILOT)
    with tarfile.open(fileobj=io.BytesIO(archive)) as tree:
        require(tree.pax_headers.get("comment") == PILOT, "Unexpected foundation commit")
        for member in tree:
            if not member.isfile() or member.name in {"foundation/ui/main.tsx", "foundation/ui/local-account.tsx"}:
                continue
            require(sha(root.parent / member.name) == hashlib.sha256(tree.extractfile(member).read()).hexdigest(),
                    "Unrecognized foundation input " + member.name)
    return {"revision": PILOT, "archiveSha256": hashlib.sha256(archive).hexdigest(),
            "exportDigest": (HERE / "pilot.sha256").read_text().strip()}


def main():
    os.umask(0o077)
    require(len(sys.argv) == 1, "No input paths or options accepted")
    overlay = provenance()
    prepare = subprocess.check_output([sys.executable, "-B", HERE / "prepare-resume.test.py"], text=True)
    out = Path(prepare.strip())
    root = out / "foundation"
    os.environ["TMPDIR"] = str(out)
    for token in ("HF_TOKEN", "HF_ACCESS_TOKEN"):
        os.environ.pop(token, None)
    print(out, flush=True)
    foundation = verify_foundation(root)

    def run(label, *args):
        with (out / (label + ".log")).open("xb") as log:
            result = subprocess.run(["sh", "scripts/with-toolchain.sh", *args], cwd=root,
                                    stdout=log, stderr=subprocess.STDOUT)
        with (out / "checks").open("a") as log:
            print(label, result.returncode, file=log)
        require(result.returncode == 0, "Failed " + label)

    def pack(label, script, destination):
        run(label, "bun", "scripts/" + script, out / label)
        result = read(out / (label + ".log"))
        archive = Path(result["tarball"]).resolve()
        require(archive.is_relative_to(out / label) and sha(archive) == result["sha256"], "Unverified archive")
        with tarfile.open(archive) as bundle:
            require(all(t.isfile() or t.isdir() for t in bundle), "Unexpected archive link")
            bundle.extractall(destination, filter="data")
        release = read(destination / "release.json")
        require(release["packScriptSha256"] == sha(root / "scripts" / script), "Unexpected packer")
        require(release["sourceHead"] == overlay["revision"] and release["sourceDirty"] == overlay["dirty"],
                "Unexpected enclosing worktree")
        verify_files(destination, release["inputs"])
        return release["inputs"]

    # Rebuild a comparison package from this very export. Neither the
    # checkout nor the pinned export's original packer is modified.
    original = pack("original", "pack-core.ts", out / "baseline")
    copies = {}
    for name in ADDITIONS:
        source = root / "tests" / Path(name).name
        require(source.read_bytes() == (HERE / source.name).read_bytes(), "Changed service input")
        with (root / name).open("xb") as target:
            target.write(source.read_bytes())
            copies[name] = os.fstat(target.fileno())
    script = (root / "scripts/pack-core.ts").read_text()
    anchor = "'selected-consent-transport.ts'].includes(n)"
    require(script.count(anchor) == 1, "Unrecognized input selection")
    omit = ",".join(json.dumps(Path(f).name) for f in sorted(EXCLUDED))
    with (root / "scripts/pack-resume.ts").open("x") as private:
        private.write(script.replace(anchor, "'selected-consent-transport.ts'," + omit + "].includes(n)"))
    unpacked = out / "unpacked"
    inputs = pack("artifact", "pack-resume.ts", unpacked)
    require(original.keys() - inputs.keys() == EXCLUDED and inputs.keys() - original.keys() == ADDITIONS,
            "Unexpected private package delta")
    require(sum(name.startswith("migrations/") for name in inputs) == 52, "Unexpected migration count")
    for name, digest in inputs.items():
        expected = sha(root / "tests" / Path(name).name) if name in ADDITIONS else original[name]
        require(expected == digest, "Unexpected archived input " + name)
    # Restore the native source inventory for independent packCore checks.
    # Only unlink the files created above in this private export.
    for name, created in copies.items():
        path = root / name
        require(path.resolve() == path and os.path.samestat(created, path.lstat()) and sha(path) == inputs[name],
                "Unexpected temporary service copy")
        path.unlink()
    run("validate", "bun", "-e", """
      import * as verify from './src/core-release.ts';
      import ts from 'typescript';
      import {join,dirname} from 'node:path';
      const root='../unpacked';
      const {inputs}=await verify.verifyCoreRelease(root);
      await verify.verifyApprovedSemanticRelease(root);
      await verify.verifyOwnerCapacityRelease(root);
      await verify.verifyWorkspaceGrantsRelease(root);
      for(const file of Object.keys(inputs).filter(name=>name.endsWith('.ts'))){
        const source=await Bun.file(join(root,file)).text();
        for(const entry of ts.preProcessFile(source,true,true).importedFiles){
          if(!entry.fileName.startsWith('.'))continue;
          const target=join(dirname(file),entry.fileName);
          if(!inputs[target]&&!inputs[target.replace(/\\.js$/,'.ts')])throw new Error(file+' missing '+target);
        }
      }
      for(const file of ['README.md','package.json']){
        const text=await Bun.file(join(root,file)).text();
        for(const name of JSON.parse(process.argv[1]))if(text.includes(name))throw new Error('Missing entry '+name);
      }
      console.log('Native validation and local import graph passed',Object.keys(inputs).length);
    """, json.dumps(sorted(EXCLUDED)))
    # Keep the unpacked tree pristine. The test supervisor and transports
    # live outside the artifact and import the extracted service bytes.
    test = out / "run/foundation"
    shutil.copytree(unpacked, test)
    (test / "node_modules").symlink_to(root / "node_modules", target_is_directory=True)
    for name in ["src/db-test-target.ts", "scripts/test-db.ts", "scripts/with-toolchain.sh", "scripts/build-dashboard.ts"]:
        require(name not in inputs, "Fixture would overwrite runtime")
        shutil.copy2(root / name, test / name)
    shutil.copytree(root / "tests", test / "tests", ignore=shutil.ignore_patterns(*(Path(f).name for f in ADDITIONS)))
    for name in ADDITIONS:
        (test / "tests" / Path(name).name).symlink_to("../" + name)
    for name, digest in inputs.items():
        require(sha(test / name) == digest, "Test runtime changed " + name)
    require(sha(test / "tests/allura_actions.py") == sha(HERE.parent / "allura-actions/allura_actions.py"),
            "Unexpected client")
    require(overlay == provenance(), "Overlay changed during build")
    receipt = {"total": len(inputs), "added": sorted(ADDITIONS), "removed": sorted(EXCLUDED), "migrations": 52,
               "foundation": foundation, "overlay": overlay, "inputs": inputs, "archive": read(out / "artifact.log")}
    path = out / "verified.json"
    path.write_text(json.dumps(receipt, indent=2))
    recorded = read(path)
    require(recorded == receipt and sha(Path(recorded["archive"]["tarball"])) == recorded["archive"]["sha256"],
            "Private receipt mismatch")
    verify_files(unpacked, recorded["inputs"])


if __name__ == "__main__":
    main()
