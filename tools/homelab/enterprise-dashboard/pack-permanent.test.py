"""Rebuild the private 053 app from pinned sources. No installed or caller-selected inputs."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile

from prepare import HERE, once
from fixture_sources import DONOR, donor_files, render_scoped
from release_inputs import DASHBOARD, SERVER, check_profiles, permanent_readme, permanent_server, verify_origins

pilot = runpy.run_path(str(HERE / "pack-resume.test.py"))
sha, read, require = (pilot[k] for k in ("sha", "read", "require"))
inventory = runpy.run_path(str(HERE / "prepare-inventory.test.py"))
COMBINED = ("src/resume-contract.ts", "src/resume.ts", "src/resume-assessment.ts", "src/resume-evidence.ts",
            "src/resume-selection.ts")


def compose(root, base, assets):
    modules = {name: (base / name).read_text() for name in pilot["ADDITIONS"]}
    for name, text in modules.items():
        require(text == (HERE / Path(name).name).read_text(), "Overlay changed " + name)

    # The native package already uses its input budget. Join these five
    # modules without changing any non-import statement or adding exclusions.
    def body(text):
        return "".join(line for line in text.splitlines(keepends=True) if not line.startswith("import "))

    def strip(text, imports):
        for line in imports:
            text = once(text, line + "\n", "")
        return text

    contract, store, assessment, evidence, selection = COMBINED
    extra = (HERE / Path(evidence).name).read_text()
    retained = (HERE / Path(selection).name).read_text()
    joined = "\n".join([
        modules[contract],
        strip(modules[store], ["import {overviewLimits} from './resume-contract.ts';",
              "import type {ResumeCitation,ResumeFields,ResumeItem,ResumeMode,ResumeRequest,ResumeResult,ResumeScope,ResumeVersion} from './resume-contract.ts';"]),
        strip(modules[assessment], ["import {createHash} from 'node:crypto';",
              "import {digest,type Authority,type Evidence,type Grant} from './resume.ts';",
              "import type {ResumeScope,ResumeVersion} from './resume-contract.ts';"]),
        strip(extra, ["import {createHash,randomUUID} from 'node:crypto';",
              "import {isDeepStrictEqual} from 'node:util';",
              "import {sourceBinding,type CompletedAudit,type FirstPartySource,type Folder,type Repository} from './resume-assessment.ts';",
              "import {validateCaptureSource,type Grant} from './resume.ts';",
              "import type {ResumeVersion} from './resume-contract.ts';"]),
        strip(retained, ["import {closeSync,constants,fsyncSync,lstatSync,openSync} from 'node:fs';",
              "import {join} from 'node:path';",
              "import {createHash,randomUUID} from 'node:crypto';",
              "import {isDeepStrictEqual} from 'node:util';",
              "import {openEvidence,stageEvidence,verifyEvidenceHistory,verifyEvidenceLocation} from './resume-evidence.ts';",
              "import type {Folder,CompletedAudit,Repository} from './resume-assessment.ts';",
              "import type {Grant} from './resume.ts';",
              "import type {ResumeVersion} from './resume-contract.ts';"]),
    ])
    require(body(joined) == "\n".join(body(k) for k in (modules[contract], modules[store],
            modules[assessment], extra, retained)), "Unexpected source change")
    for name, text in modules.items():
        if name in (contract, assessment):
            continue
        code = re.sub(r"(?m)^(import [^\n]+ from ')\./resume-(contract|assessment).ts';$",
                      r"\1./resume.ts';", text)
        require(body(code) == body(text), "Unexpected statement change")
        with (root / name).open("x") as output:
            output.write(joined if name == store else code)

    services = (modules.keys() - set(COMBINED)) | {store, "src/native-lifetime.ts"}
    server = root / SERVER
    pins = {name: sha(root / name) for name in services}
    pins.update({name: sha(assets / Path(name).name) for name in DASHBOARD})
    server.write_bytes(permanent_server(server.read_bytes(), pins))
    (root / "core-package/README.md").write_bytes(permanent_readme())


# The optional browser belongs only to the disposable test tree. The
# configured SDK, app archive, client and installed browser never see it.
BROWSER_ARCHIVE = "chrome-headless-shell-159.0.8154.107-linux64.zip"
BROWSER_SHA = "1d9dc38e80e56bf5e2924cb884b0a28323657c10def0a600649c95b48a245fad"


def test_browser(runtime, scratch, profile):
    if profile == "bundled":
        return
    require(profile == "chrome-159", "Unknown test browser")
    bundle = scratch / BROWSER_ARCHIVE
    require(bundle.resolve() == bundle and bundle.is_file() and bundle.stat().st_size == 131925368,
            "Expected the pinned Chrome for Testing archive")
    # Verify the exact bytes we extract. The archive path is never executable.
    data = bundle.read_bytes()
    require(hashlib.sha256(data).hexdigest() == BROWSER_SHA, "Changed Chrome for Testing archive")
    folder = runtime / "test-browser"
    folder.mkdir(mode=0o700)
    with zipfile.ZipFile(io.BytesIO(data)) as chrome:
        chrome.extractall(folder)
    shell = folder / "chrome-headless-shell-linux64/chrome-headless-shell"
    shell.chmod(0o700)
    launcher = runtime / "tests/resume-loopback.mjs"
    original = launcher.read_text()
    # Use a path relative to the verified launcher so copied test trees
    # never depend on another run. Keep all proxy and TLS options intact.
    prefix = "import {fileURLToPath} from 'node:url';\n"
    path = "../" + shell.relative_to(runtime).as_posix()
    launcher.write_text(prefix + once(original, "chromium.launch({headless:true,args:[",
                        "chromium.launch({headless:true,executablePath:fileURLToPath(new URL(" +
                        json.dumps(path) + ",import.meta.url)),args:["))


def supervisor(output, root, base, inputs):
    runtime = output / "run/foundation"
    shutil.copytree(output / "unpacked", runtime)
    (runtime / "node_modules").symlink_to(root / "node_modules", target_is_directory=True)
    for name in ("src/db-test-target.ts", "scripts/test-db.ts", "scripts/with-toolchain.sh", "scripts/build-dashboard.ts"):
        require(name not in inputs, "Runtime file collision")
        shutil.copy2(base / name, runtime / name)
    tests = runtime / "tests"
    shutil.copytree(base / "tests", tests,
                    ignore=shutil.ignore_patterns(*(Path(f).name for f in pilot["ADDITIONS"])))
    for name in pilot["ADDITIONS"]:
        target = name if name in inputs else "src/resume.ts"
        (tests / Path(name).name).symlink_to("../" + target)
    for name in ("resume-owned.ts", "inventory-browser.ts", "resume-inventory.test.ts", "resume-inventory-worker.test.ts"):
        shutil.copy2(root / "tests" / name, tests / name)
    (tests / "resume-permanent-worker.test.ts").write_bytes(
        render_scoped("resume-permanent-worker.test.ts", donor_files(DONOR)))
    for name in ("resume-permanent.test.ts", "permanent-browser.ts", "permanent-pair.ts"):
        shutil.copy2(HERE / name, tests / name)
    # Install the throwaway certificate before the fixture pins its profile.
    fixture = tests / "local-account-browser-fixture.ts"
    setup = once(fixture.read_text(), "displayPreparation=false,capturePreparation=false){",
                 "displayPreparation=false,capturePreparation=false,prepareTls?:(config:LocalIdentityConfig)=>Promise<void>){")
    fixture.write_text(once(setup, "config.profileDigest=identityProfileDigest(config);",
                            "await prepareTls?.(config);config.profileDigest=identityProfileDigest(config);"))
    runner = tests / "resume-owned.ts"
    runner.write_text(once(runner.read_text(), "worker:'inventory'", "worker:'permanent'|'inventory'"))
    browser = tests / "inventory-browser.ts"
    source = once(browser.read_text(), "await buildDashboard(assets);",
                  "if(!await Bun.file('release.json').exists()){throw new Error('Missing package');}")
    browser.write_text(once(source, "createDashboardHandler(api,assets,", "createDashboardHandler(api,'dashboard',"))
    upgrade = tests / "resume-upgrade.ts"
    start = "  return LocalIdentityPersistence.start"
    prepared = once(upgrade.read_text(), ">>,ownerLogin?:string){",
                    ">>,ownerLogin?:string,checkOffline=false){")
    upgrade.write_text(once(prepared, start, """  if(checkOffline){
    const {offlineIdentityWitness}=await import('../src/core-server.ts');
    const identity=await offlineIdentityWitness(config,52);
    expect(identity).toMatch(/^[a-f0-9]{64}$/);
    expect(await offlineIdentityWitness(config,52,identity)).toBe(identity);
    await expect(offlineIdentityWitness(config,53)).rejects.toThrow('recovery_profile_mismatch');
  }
  const target=(await readMigrationManifest(true,true,true,true,true,true,true,true,
    true,true,true,true,true,true,true,true,true)).map(({version,digest})=>({version,digest}));
  expect(target.slice(0,52)).toEqual(migrations);
  expect(target).toHaveLength(53);
  expect(target[52]?.digest).toBe('31e4ce65c41c873f0f6ea0688ab2af8ce6e73e837cc6b0674279545104b37042');
  await upgradeLocalWorkspace(f.owner,config,true,true,true,undefined,true,true,true,true,
    true,true,undefined,undefined,true,undefined,true,migrations[51]!.digest,target.slice(38).map(row=>row.digest));
  migrations.push(target[52]!);
""" + start))
    for name, digest in inputs.items():
        require(sha(runtime / name) == digest, "Changed service bytes")
    require(sha(tests / "allura_actions.py") == sha(HERE.parent / "allura-actions/allura_actions.py"), "Client changed")
    browser = os.environ.get("ALLURA_BETA3_TEST_BROWSER", "bundled")
    test_browser(runtime, output.parent, browser)
    (output / "test-browser.json").write_text(json.dumps({"profile": browser,
        "archive": BROWSER_SHA if browser == "chrome-159" else None}) + "\n")
    with (runtime.parent / "verify.sha").open("x") as manifest:
        for path in sorted(runtime.rglob("*")):
            if path.is_file():
                print(sha(path), path.relative_to(runtime), sep="  ", file=manifest)
    return runtime


def check_startup(root, dest):
    # Reject hosted settings in the actual application. Each probe controls
    # its own environment so the operator's settings cannot mask a refusal.
    env = os.environ.copy()
    for name in ("ALLURA_DASHBOARD_ORIGIN", "ALLURA_ACCESS_ISSUER", "ALLURA_DASHBOARD_AUDIENCE"):
        env.pop(name, None)

    def run(label, *args, direct=False):
        path = root.parent / (label + ".log")
        with path.open("xb") as log:
            try:
                result = subprocess.run(["sh", "scripts/with-toolchain.sh", *args], cwd=root, env=env,
                                        stdout=subprocess.PIPE if direct else log, stderr=log, timeout=10)
            except subprocess.TimeoutExpired:
                log.write(b"\nStartup probe timed out after 10 seconds\n")
                raise
            if direct and result.stdout:
                log.write(result.stdout)
        if direct:
            require(result.returncode == 1 and not result.stdout and read(path) ==
                    {"outcome": "unavailable", "reason": "permanent_provisioning_required"},
                    "Unexpected standalone launch")
        else:
            result.check_returncode()

    # Exercise the extracted server in a disposable sibling. Never alter the release.
    with tempfile.TemporaryDirectory(dir=root.parent, prefix="startup-") as folder:
        copy = Path(folder)
        shutil.copytree(dest, copy, dirs_exist_ok=True)
        (copy / "node_modules").symlink_to(root / "node_modules", target_is_directory=True)
        run("direct", "bun", copy / SERVER, direct=True)
        # An ordinary core configuration path cannot opt into a listener.
        config = copy / "config.json"
        config.write_text("{}")
        run("direct-config", "bun", copy / SERVER, config, direct=True)
        config.unlink()
        manifest = copy / "release.json"
        release = read(manifest)
        run("startup", "bun", "-e", """
          const {startPermanentApplication}=await import(process.argv[1]);
          async function refused(reason){
            try{await startPermanentApplication();}catch(error){
              if(error.message===reason)return;
              throw error;
            }
            throw Error('Unprovisioned application started');
          }
          await refused('permanent_provisioning_required');
          for(const name of ['ALLURA_DASHBOARD_ORIGIN','ALLURA_ACCESS_ISSUER','ALLURA_DASHBOARD_AUDIENCE']){
            process.env[name]='';
            await refused('permanent_hosted_unsupported');
            delete process.env[name];
          }
        """, copy / SERVER)
        run("hosted-browser", "bun", "--no-install", "--no-env-file", HERE / "permanent-hosted.test.mjs", copy)
        for name, reason in (("src/resume-app.ts", "permanent_service_mismatch"),
                             ("dashboard/app.js", "permanent_service_mismatch"),
                             ("migrations/053-system-device-lifetime.sql", "permanent_migration_mismatch"),
                             ("migrations/001-authority.sql", "permanent_migration_mismatch")):
            path = copy / name
            original = path.read_bytes()
            path.unlink()
            check = """
              const {startPermanentApplication}=await import(process.argv[1]);
              try{await startPermanentApplication();}catch(error){
                if(error.message===process.argv[2])process.exit(0);
                throw error;
              }
              throw Error('Changed release accepted');
            """
            run("missing-" + path.stem, "bun", "-e", check, copy / SERVER, "core_release_integrity")
            # Rehash the changed payload too. Internal manifest consistency alone is insufficient.
            path.write_bytes(original + b"\n")
            changed = read(manifest)
            changed["inputs"][name] = sha(path)
            manifest.write_text(json.dumps(changed))
            run("changed-" + path.stem, "bun", "-e", check, copy / SERVER, reason)
            path.write_bytes(original)
            shutil.copyfile(dest / "release.json", manifest)
        require(read(manifest) == release, "Unexpected startup fixture mutation")


def main():
    os.umask(0o077)
    require(len(sys.argv) == 1, "No input paths or options accepted")
    require(not any(os.getenv(k) for k in ("ALLURA_DISPOSABLE_DB_URL", "ALLURA_DISPOSABLE_DB")), "Unexpected database")
    for key in ("HF_TOKEN", "HF_ACCESS_TOKEN"):
        os.environ.pop(key, None)
    before = {p.name: sha(p) for p in HERE.iterdir() if p.is_file()}
    out = inventory["prepare_inventory"]()
    print(out, flush=True)
    root = out / "foundation"
    base = Path(subprocess.check_output([sys.executable, "-IB", HERE / "pack-resume.test.py"], text=True).strip())
    old = read(base / "unpacked/release.json")
    pilot["verify_files"](base / "unpacked", old["inputs"])
    os.environ["TMPDIR"] = str(out)
    script = base / "foundation/scripts/pack-resume.ts"
    require(sha(script) == old["packScriptSha256"], "Unexpected packer")
    shutil.copy2(script, root / "scripts" / script.name)

    def run(label, *args):
        with (out / (label + ".log")).open("xb") as output:
            subprocess.run(["sh", "scripts/with-toolchain.sh", *args], cwd=root, check=True,
                           stdout=output, stderr=subprocess.STDOUT)

    # Pin the exact combined UI before the unchanged packer builds it again.
    with tempfile.TemporaryDirectory(dir=out, prefix="assets-") as assets:
        run("dashboard", "bun", "scripts/build-dashboard.ts", assets)
        compose(root, base / "unpacked", Path(assets))
    run("build", "bun", "scripts/pack-resume.ts", out / "trial")
    receipt = read(out / "build.log")
    archive = Path(receipt["tarball"]).resolve()
    require(archive.is_relative_to(out / "trial") and sha(archive) == receipt["sha256"], "Unexpected archive")
    dest = out / "unpacked"
    with tarfile.open(archive) as bundle:
        require(all(f.isfile() or f.isdir() for f in bundle), "Unexpected link")
        bundle.extractall(dest, filter="data")
    release = read(dest / "release.json")
    inputs = release["inputs"]
    pilot["verify_files"](dest, inputs)
    require(release["packScriptSha256"] == old["packScriptSha256"] and
            release["sourceHead"] == old["sourceHead"] and release["sourceDirty"] == old["sourceDirty"],
            "Source changed")
    require(len(inputs) == 165 and set(inputs) - old["inputs"].keys() ==
            {"src/native-lifetime.ts", "migrations/053-system-device-lifetime.sql"} and
            old["inputs"].keys() - set(inputs) == {COMBINED[0], COMBINED[2]}, "Unexpected delta")
    for name, digest in old["inputs"].items():
        if name.startswith("migrations/") or name in ("src/core-release.ts", "bun.lock"):
            require(inputs[name] == digest, "Changed baseline " + name)
    run("validation", "bun", "-e", """
      import ts from 'typescript';
      import {join,dirname} from 'node:path';
      import * as verify from './src/core-release.ts';
      import {systemLifetimeManifestMatches} from './src/local-identity-contract.ts';
      import {readMigrationManifest} from './src/persistence.ts';
      const root='../unpacked';
      const {inputs}=await verify.verifyCoreRelease(root);
      await verify.verifyApprovedSemanticRelease(root);
      await verify.verifyOwnerCapacityRelease(root);
      await verify.verifyWorkspaceGrantsRelease(root);
      for(const file of Object.keys(inputs).filter(path=>path.endsWith('.ts'))){
        const source=await Bun.file(join(root,file)).text();
        for(const {fileName} of ts.preProcessFile(source,true,true).importedFiles){
          if(!fileName.startsWith('.'))continue;
          const path=join(dirname(file),fileName);
          if(!inputs[path]&&!inputs[path.replace(/\\.js$/,'.ts')])throw Error(file+' missing '+path);
        }
      }
      const rows=(await readMigrationManifest(...Array(17).fill(true))).map(({version,digest})=>({version,digest}));
      const packed=Object.entries(inputs).filter(([path])=>path.startsWith('migrations/')).sort()
        .map(([path,digest])=>({version:Number(path.substring(11,14)),digest}));
      if(!systemLifetimeManifestMatches(packed,rows))throw Error('migration mismatch');
    """)
    origins = verify_origins(inputs, pilot["ADDITIONS"], COMBINED, root)
    (out / "origins.json").write_text(json.dumps(origins, indent=2) + "\n")
    # The configured core's consumer is the historical SDK. Its packer
    # must run from the original source tree, never the composed 053 tree.
    standard = read(base / "baseline/release.json")
    pilot["verify_files"](base / "baseline", standard["inputs"])
    core_packer = sha(base / "foundation/scripts/pack-core.ts")
    check_profiles(standard, release, core_packer, sha(script), origins[SERVER]["sha256"])
    check_startup(root, dest)
    profiles = {}
    for role, directory, archive in (("configured-core", base / "baseline", read(base / "original.log")),
                                    ("managed", dest, receipt)):
        bundle_path = Path(archive["tarball"])
        require(sha(bundle_path) == archive["sha256"], "Profile archive changed")
        profiles[role] = {"manifest": sha(directory / "release.json"),
                          "archive": archive["sha256"], "server": sha(directory / SERVER)}
    (out / "profiles.json").write_text(json.dumps(profiles, indent=2) + "\n")
    runtime = supervisor(out, root, base / "foundation", inputs)
    shutil.copytree(runtime / "tests", root / "tests", symlinks=True, dirs_exist_ok=True)
    run("types", "bun", "run", "typecheck")
    run("lint", "node", "node_modules/eslint/bin/eslint.js", "src/resume*.ts", "src/core-server.ts", "src/client-consent.ts",
        "tests/resume-permanent*.ts", "tests/permanent-*.ts", "tests/resume-client-fixture.ts", "tests/resume-bind-worker.test.ts", "--max-warnings", "0")
    require(before == {p.name: sha(p) for p in HERE.iterdir() if p.is_file()}, "Overlay changed")
    (out / "verified.json").write_text(json.dumps(dict(files=before, archive=receipt, inputs=inputs,
                                                      pilot=str(base.name)), indent=2))


if __name__ == "__main__":
    main()
