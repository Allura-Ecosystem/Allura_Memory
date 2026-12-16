"""Compose the signed-in UI on a new, verified native lifetime export only."""
import runpy

from prepare import HERE, compose_ui, export_digest, once, prepare_browser

NATIVE = "cc82379878bd40a25d0f263d53aa96613cc516d6311d942bf925f7fca8944d74"


def prepare_inventory():
    native = runpy.run_path(str(HERE / "prepare-lifetime.test.py"))
    out = native["prepare_native"]()
    root = out / "foundation"
    modules = root / "node_modules"
    if not modules.is_symlink() or modules.readlink() != native["REPO"] / "foundation/node_modules":
        raise SystemExit("Unexpected dependencies")
    modules.unlink()
    if export_digest(root) != NATIVE or (out / "prepared.sha256").read_text().strip() != NATIVE:
        raise SystemExit("Unexpected native export")
    for name, text in compose_ui(root, inventory=True).items():
        (root / "ui" / name).write_text(text)
    prepare_browser(root)
    tests = root / "tests"
    for name in ("resume-loopback.mjs", "inventory-browser.ts"):
        with (tests / name).open("xb") as output:
            output.write((HERE / name).read_bytes())
    worker = (tests / "resume-lifetime-worker.test.ts").read_text()
    worker = "import {visitInventory} from './inventory-browser.ts';\n" + worker
    # Preserve the native worker. Both visits get new application listeners.
    for stage, dense in (("quota", "false"), ("late-delivery", "true")):
        anchor = f"  stage='{stage}';"
        visit = f"""  stage='browser-{stage}';
  expect(await visitInventory(f.dir,config,store,{{origin,ownerLogin,passphrase,member,
    system,project,scope,home:{{groupId:home.groupId,workspaceId:home.workspaceId}},dense:{dense}}})).toBeGreaterThan(0);
"""
        worker = once(worker, anchor, visit + anchor)
    with (tests / "resume-inventory-worker.test.ts").open("x") as output:
        output.write(worker)
    runner = tests / "resume-owned.ts"
    source = once(runner.read_text(), "worker:'lifetime'", "worker:'inventory'|'lifetime'")
    source = once(source, "if(exit!==0||!count||", "if(exit!==0||!count||worker==='inventory'&&visits.length!==2||")
    runner.write_text(source)
    with (tests / "resume-inventory.test.ts").open("x") as output:
        output.write(once((tests / "resume-lifetime.test.ts").read_text(),
                          "runOwned('lifetime')", "runOwned('inventory')"))
    (out / "inventory.sha256").write_text(export_digest(root) + "\n")
    modules.symlink_to(native["REPO"] / "foundation/node_modules")
    return out


if __name__ == "__main__":
    print(prepare_inventory())
