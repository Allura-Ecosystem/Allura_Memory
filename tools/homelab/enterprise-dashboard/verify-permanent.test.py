"""Build once, then run isolated 053 acceptance journeys sequentially."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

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
        require(len(set(proof["processes"])) == 4 and len(proof["checks"]) == 4 and min(proof["checks"]) > 0
                and proof["matchedCopies"] == 2 and all(proof[k] is True for k in (
                    "oneActivation", "oneNativeSave", "receiptMatched", "evidenceRestored", "withdrawalObserved", "revocationPersisted",
                    "stalePairRefused", "mixedPairRefused")), "Incomplete recovery evidence")
        report["appChecks"] = proof["checks"]
    print(json.dumps(report), flush=True)
    return report


def main():
    os.umask(0o077)
    require(len(sys.argv) == 1 and command("git", "branch", "--show-current") == "beta-v3",
            "Use the beta-v3 checkout without options")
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
    lanes = [supervise(out, lane, installed) for lane in LANES]
    receipt = json.loads((out / "verified.json").read_text())
    for name, expected in receipt["files"].items():
        require(hashlib.sha256((HERE / name).read_bytes()).hexdigest() == expected, "Changed source " + name)
    (out / "journeys.json").write_text(json.dumps(dict(archive=receipt["archive"]["sha256"],
        installedCount=len(installed), lanes=lanes), indent=2))


if __name__ == "__main__":
    main()
