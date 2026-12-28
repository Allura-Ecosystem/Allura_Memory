"""Build once, then run isolated 053 acceptance journeys sequentially."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
LANES = ("permanent", "bind", "inventory", "auto", "soc", "policy")


def require(value, message):
    if not value:
        raise SystemExit(message)


def command(*args):
    return subprocess.check_output(args, cwd=REPO, text=True).strip()


def inventory():
    # Only compare lifecycle metadata. Never export full Docker configurations.
    ids = command("docker", "ps", "-aq", "--filter", "name=allura-beta2").splitlines()
    if not ids:
        return []
    pattern = "{{.Id}} {{.State.StartedAt}} {{.RestartCount}} {{.State.Status}}"
    return sorted(command("docker", "inspect", "--format", pattern, *ids).splitlines())


def idle():
    require(not command("docker", "ps", "-aq", "--filter", "name=allura-direct-test-"),
            "Disposable test lane is occupied")


def verify(root):
    for line in (root.parent / "verify.sha").read_text().splitlines():
        digest, name = line.split("  ", 1)
        path = root / name
        require(path.resolve().is_relative_to(root) and hashlib.sha256(path.read_bytes()).hexdigest() == digest,
                "Changed input " + name)


def supervise(out, lane, installed):
    idle()
    root = out / "run/foundation"
    verify(root)
    log = out / (lane + ".supervisor.log")
    with log.open("xb") as output:
        # Keep the original supervisor's 120-second deadline, group cleanup
        # and database ownership rules. No outer retries or deadline changes.
        result = subprocess.run(["sh", "scripts/with-toolchain.sh", "bun", "test",
                                 "tests/resume-" + lane + ".test.ts"], cwd=root,
                                stdout=output, stderr=subprocess.STDOUT)
    text = log.read_text()
    created = re.findall(r'"container":"(allura-direct-test-[a-f0-9-]+)"', text)
    removed = re.findall(r"Verified removed owned container (allura-direct-test-[a-f0-9-]+)", text)
    require(installed == inventory(), "Installed lifecycle changed")
    require(len(created) == 1 and created == removed and "Verified private worker directory removed" in text,
            "Missing owned cleanup evidence")
    require(not command("docker", "ps", "-aq", "--filter", "name=^/" + created[0] + "$")
            and not list(out.glob("owned-" + lane + "-*")), "Owned resources remain")
    idle()
    verify(root)
    reports = [json.loads(line) for line in text.splitlines() if line.startswith('{"worker":')]
    require(result.returncode == 0 and len(reports) == 1 and re.search(r"\b2 expect\(\) calls", text),
            "Failed " + lane + ". See the private supervisor log")
    report = reports[0]
    require(report["worker"] == lane and report["exit"] == 0 and report["childAssertions"] > 0
            and report["browserAssertions"] > 0 and report["browserVisits"]
            and sum(report["browserVisits"]) == report["browserAssertions"], "Missing checks")
    if lane == "permanent":
        proof = json.loads((root.parent / "permanent.json").read_text())
        visits = report["browserVisits"]
        require(len(visits) == 3 and visits[0] >= 111 and visits[1] >= 40 and visits[2] >= 20
                and proof["homeChecks"] == visits[1:], "Missing restored or withdrawn Home proof")
        require(len(set(proof["processes"])) == 4 and len(proof["checks"]) == 4 and min(proof["checks"]) > 0
                and proof["matchedCopies"] == 2 and all(proof[k] is True for k in (
                    "oneActivation", "oneNativeSave", "receiptMatched", "evidenceRestored", "retainedHead", "staleEvidenceRefused",
                    "withdrawalObserved", "revocationPersisted",
                    "stalePairRefused", "mixedPairRefused")), "Incomplete recovery evidence")
        report["appChecks"] = proof["checks"]
    print(json.dumps(report), flush=True)
    return report


def verify_configured_core(out, installed):
    """Run the original SDK test from its own pinned core export."""
    pilot = json.loads((out / "verified.json").read_bytes())["pilot"]
    require(re.fullmatch(r"resume-[a-z0-9_]{8}", pilot), "Unexpected configured core directory")
    base = out.parent / pilot
    require(base.resolve() == base, "Unexpected configured core path")
    root = base / "foundation"
    expected = json.loads((out / "profiles.json").read_bytes())["configured-core"]
    manifest = base / "baseline/release.json"
    test = root / "tests/oauth-http.test.ts"
    builder = root / "scripts/pack-core.ts"
    sdk_digest = "a9057568a774751690f82555571f787aee77b4ea821dd620a4ada498d81d48ae"

    def check():
        require(hashlib.sha256(test.read_bytes()).hexdigest() == sdk_digest and
                hashlib.sha256(manifest.read_bytes()).hexdigest() == expected["manifest"] and
                hashlib.sha256(builder.read_bytes()).hexdigest() == json.loads(
                    manifest.read_bytes())["packScriptSha256"], "Configured core inputs changed")
        require(installed == inventory(), "Installed lifecycle changed")
        idle()

    check()
    with tempfile.TemporaryDirectory(dir=out, prefix="sdk-") as scratch:
        # Only the original SDK test creates an artifact in this empty directory.
        # Its packCore call must reproduce the same standard release manifest.
        log = out / "configured-core.log"
        with log.open("xb") as output:
            result = subprocess.run(["sh", "scripts/with-toolchain.sh", "bun", "-e", """
              import {createDbTestTarget,dbTestConnection,closeDbTestTarget} from './src/db-test-target.ts';
              const target=await createDbTestTarget();
              try{
                console.log('created '+target.id);
                const url=await dbTestConnection(target);
                const child=Bun.spawn([process.execPath,'test','tests/oauth-http.test.ts'],{
                  stdout:'inherit',stderr:'inherit',env:{...process.env,
                    ALLURA_DISPOSABLE_DB:'owned-test-container',ALLURA_DISPOSABLE_DB_URL:url}});
                process.exitCode=await child.exited;
              }finally{
                await closeDbTestTarget(target);
                console.log('removed '+target.id);
              }
            """], cwd=root, env={**os.environ, "TMPDIR": scratch}, stdout=output, stderr=subprocess.STDOUT)
        check()
        text = log.read_text()
        ids = re.findall(r"^created ([a-f0-9-]{36})$", text, re.M)
        require(len(ids) == 1 and ids == re.findall(r"^removed ([a-f0-9-]{36})$", text, re.M),
                "Missing configured core cleanup evidence")
        require(result.returncode == 0 and re.search(r"^\s*1 pass$", text, re.M)
                and re.search(r"^\s*0 fail$", text, re.M) and "(pass) OAuth isolated core SDK" in text,
                "Configured core SDK failed")
        files = list(Path(scratch).glob("allura-core-artifact-*/*.tar.gz"))
        require(len(files) == 1, "Expected one SDK package")
        with tarfile.open(files[0]) as archive:
            names = [entry.name.removeprefix("./") for entry in archive if entry.isfile()]
            inputs = json.loads(manifest.read_bytes())["inputs"]
            require(sorted(names) == sorted([*inputs, "release.json"]), "Unexpected SDK package inputs")
            for path, digest in {**inputs, "release.json": expected["manifest"]}.items():
                require(hashlib.sha256(archive.extractfile("./" + path).read()).hexdigest() == digest,
                        "SDK package did not reproduce configured core")
        return dict(profile="configured-core", manifest=expected["manifest"], sdk=sdk_digest,
                    payloads=len(inputs), assertions=int(re.search(r"(\d+) expect\(\) calls", text)[1]))


def main():
    os.umask(0o077)
    require(len(sys.argv) == 1 and command("git", "branch", "--show-current") in ("beta-v3", "release/1.3"),
            "Use the release/1.3 or beta-v3 checkout without options")
    require(not any(os.getenv(k) for k in ("ALLURA_DISPOSABLE_DB_URL", "ALLURA_DISPOSABLE_DB")),
            "Unexpected database override")
    for key in ("HF_TOKEN", "HF_ACCESS_TOKEN"):
        os.environ.pop(key, None)
    idle()
    installed = inventory()
    out = Path(command(sys.executable, "-B", HERE / "pack-permanent.test.py"))
    require(out.resolve().parent == REPO / "_bmad/render", "Unexpected private export")
    print(out, flush=True)
    os.environ["TMPDIR"] = str(out)
    configured = verify_configured_core(out, installed)
    print(json.dumps(configured), flush=True)
    lanes = [supervise(out, lane, installed) for lane in LANES]
    receipt = json.loads((out / "verified.json").read_text())
    for name, expected in receipt["files"].items():
        require(hashlib.sha256((HERE / name).read_bytes()).hexdigest() == expected, "Changed source " + name)
    (out / "journeys.json").write_text(json.dumps(dict(archive=receipt["archive"]["sha256"],
        installedCount=len(installed), configuredCore=configured, lanes=lanes), indent=2))


if __name__ == "__main__":
    main()
