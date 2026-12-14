"""Make only a new verified synthetic export. No caller-controlled output path."""
from pathlib import Path
import io
import os
import subprocess
import tarfile
import tempfile
from fixture_sources import archive as source_archive
from prepare import HERE, REVISION, compose_ui, export_digest, prepare, prepare_browser

repo = HERE.parents[2]
scratch = repo / "_bmad/render"
if scratch.resolve() != scratch:
    raise SystemExit("Unexpected render directory")
scratch.mkdir(parents=True, exist_ok=True)
subprocess.run(["git", "check-ignore", "-q", "_bmad/render/resume-test"], cwd=repo, check=True)
out = Path(tempfile.mkdtemp(prefix="resume-", dir=scratch))
archive = source_archive(REVISION)
with tarfile.open(fileobj=io.BytesIO(archive)) as tree:
    tree.extractall(out, filter="data")
root = out / "foundation"
expected = (HERE / "pilot.sha256").read_text().strip()
if export_digest(root) != expected or (root / "bun.lock").read_bytes() != (repo / "foundation/bun.lock").read_bytes():
    raise SystemExit("Unrecognized export or dependency lock")
try:
    prepare(root)
except SystemExit as exc:
    if "outside any checkout" not in str(exc):
        raise
else:
    raise SystemExit("Preparation must refuse a checkout")
if export_digest(root) != expected:
    raise SystemExit("Checkout refusal wrote files")
results = compose_ui(root)
if set(results) != {"main.tsx", "local-account.tsx"}:
    raise SystemExit("Unexpected output")
for name, text in results.items():
    (root / "ui" / name).write_text(text)
# Test-only server and actual pilot account fixture share this generated tree.
for name in ("resume.ts", "resume-contract.ts", "resume-session.ts", "resume-session.test.ts",
             "resume-session-worker.test.ts", "resume-upgrade.ts",
             "resume-app.ts", "resume-app-fixture.ts", "resume-client.ts", "resume-client-fixture.ts",
             "resume-policy.ts", "resume-review-fixture.ts", "resume-policy.test.ts", "resume-policy-worker.test.ts",
             "resume-soc.test.ts", "resume-soc-worker.test.ts",
             "resume-auto.ts", "resume-auto.test.ts", "resume-auto-worker.test.ts",
             "resume-native.ts", "resume-native.test.ts", "resume-native-worker.test.ts",
             "resume-owned.ts", "resume-loopback.mjs",
             "resume-assessment.ts", "resume-journal-fixture.ts", "resume-shared.ts", "resume-shared-checks.ts", "resume-journal.ts", "resume-journal.test.ts",
             "resume-journal-worker.test.ts", "resume-journal-process.ts",
             "resume-bind.test.ts", "resume-bind-worker.test.ts",
             "client-consent.ts", "resume-consent.test.ts", "resume-consent-worker.test.ts"):
    with (root / "tests" / name).open("xb") as destination:
        destination.write((HERE / name).read_bytes())
with (root / "tests/allura_actions.py").open("xb") as destination:
    destination.write((HERE.parent / "allura-actions/allura_actions.py").read_bytes())
prepare_browser(root)
os.symlink(repo / "foundation/node_modules", root / "node_modules")
print(out)
