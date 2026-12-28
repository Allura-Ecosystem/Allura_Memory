"""Run one synthetic timeout on a fresh verified 053 package under the ordinary supervisor."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
supervisor = runpy.run_path(str(HERE / 'verify-permanent.test.py'))
require, command = (supervisor[name] for name in ('require', 'command'))


def once(text, old, new):
    require(text.count(old) == 1, "Unrecognized disposable worker")
    return text.replace(old, new)


def section(text, start, end, new):
    require(text.count(start) == text.count(end) == 1 and text.index(start) < text.index(end),
            "Unrecognized disposable worker section")
    return text[:text.index(start)] + new + text[text.index(end):]


def worker(text):
    # Reuse the real fixture, browser consent and service. Replace only the
    # synthetic save and omit the three later visits and their recovery proof.
    text = "import {shutdownProbe} from './shutdown-save.ts';\n" + text
    text = section(text, '  let onOffer:', '  const clients:ClientProvision=', """
  const probe=shutdownProbe(records);
""")
    text = once(text, "db:phase==='read'?consent:records", 'db:probe.consent')
    text = once(text, 'offer:r=>{onOffer?.();return offers.get(r);}', 'offer:r=>offers.get(r)')
    text = section(text, "   stage='save';", " }finally{\n  try{\n   if(service){", """
   stage='timeout';
   const operation_key=randomUUID();
   const report=await probe.exercise(service,config.origin,requestKey,()=>
    client(device,'save_for_review',{content:data.content!,source:'test',operation_key}));
   expect(await events()).toBe(1);
   return report;
  }
  throw new Error('Unexpected supplemental visit');
""")
    text = section(text, '  let firstCopy:Setup|undefined;', '   activeOwner=recovery.nativeOwner(current);', """
  const phase='save',current=data;
  stage=phase;
  let report:Awaited<ReturnType<typeof visit>>;
""")
    text = section(text, '   const payload:Visit=', '   let finished=false;', """
   const payload:Visit={...current,phase,catalog,answerHash,content:source.content,password};
""")
    text = once(text, "if(packet.receipt){receipt=packet.receipt;}", "report=packet.receipt;")
    text = section(text, "     if(packet.kind==='home'", "     if(packet.kind==='lookup')", "")
    text = once(text, "receipt?:Receipt};\n     if(packet.kind", "receipt?:Awaited<ReturnType<typeof visit>>};\n     if(packet.kind")
    text = section(text, "   expect(receipt?.id)", " }finally{\n  try{\n   await activeOwner", r"""
   expect(report).toMatchObject({unknown:true,nativeHeld:true,rollbackHeld:true,closedAfterTransaction:true,calls:1});
   expect(existsSync('/proc/'+child.pid)).toBe(false);
   const visitChecks=Number(errors.match(/(\d+) expect\(\) calls/)?.[1]);
   expect(visitChecks).toBeGreaterThan(0);
   activeOwner=recovery.nativeOwner(data);
   expect((await activeOwner`SELECT count(*)::int n FROM allura.capture_replay`)[0].n).toBe(1);
   expect((await activeOwner`SELECT count(*)::int n FROM pg_stat_activity
    WHERE datname=current_database() AND usename='allura_identity_app'`)[0].n).toBe(0);
   await Bun.write('../shutdown.json',JSON.stringify({scope:'single supplemental save',visits:1,visitChecks,
    nativeReplayRows:1,remainingIdentitySessions:0,report}));
""")
    text = once(text, "permanent registration and signed-out Auto across app process exits",
                "close through native timeout and consent rollback")
    text = once(text, r"resume-permanent-worker\.test\.ts:", r"(?:shutdown-save|resume-permanent-worker\.test)\.ts:")
    return text.replace('resume-permanent-worker', 'resume-shutdown-worker')


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def main():
    os.umask(0o077)
    require(len(sys.argv) == 1 and command("git", "branch", "--show-current") in ("beta-v3", "release/1.3"),
            "Use the release/1.3 or beta-v3 checkout without options")
    require(not any(os.getenv(key) for key in ('ALLURA_DISPOSABLE_DB_URL', 'ALLURA_DISPOSABLE_DB')),
            "Unexpected database override")
    for name in ('HF_TOKEN', 'HF_ACCESS_TOKEN'):
        os.environ.pop(name, None)
    supervisor['idle']()
    installed = supervisor['inventory']()
    out = Path(command(sys.executable, '-B', HERE / 'pack-permanent.test.py'))
    require(out.resolve().parent == REPO / '_bmad/render', "Unexpected private export")
    print(out, flush=True)
    os.environ['TMPDIR'] = str(out)
    root = out / 'run/foundation'
    supervisor['verify'](root)
    tests = root / 'tests'
    entry = once((tests / 'resume-permanent.test.ts').read_text(),
                 "one permanent registration, fresh process Auto recall and durable app withdrawal",
                 "supplemental save timeout and shutdown")
    # The test-only lane has a unique name so the unmodified supervisor
    # never treats its one save as a four-process permanent journey.
    entry = once(entry, "runOwned('permanent')", "runOwned('shutdown' as Parameters<typeof runOwned>[0])")
    additions = {'resume-shutdown.test.ts': entry, 'shutdown-save.ts': (HERE / 'shutdown-save.ts').read_text(),
                 'resume-shutdown-worker.test.ts': worker((tests / 'resume-permanent-worker.test.ts').read_text())}
    with (root.parent / 'verify.sha').open('a') as manifest:
        for name, code in additions.items():
            target = tests / name
            with target.open('x') as script:
                script.write(code)
            print(digest(target), 'tests/' + name, sep='  ', file=manifest)
    paths = ['../run/foundation/tests/' + name for name in additions]
    with (out / 'shutdown-types.log').open('xb') as log:
        subprocess.run(['sh', 'scripts/with-toolchain.sh', 'node', 'node_modules/typescript/bin/tsc',
                        '--noEmit', '--allowImportingTsExtensions', '--module', 'preserve', '--moduleResolution',
                        'bundler', '--types', 'bun', '--target', 'es2022', '--lib', 'es2022', '--skipLibCheck',
                        '--strict', '--noUncheckedIndexedAccess', '--exactOptionalPropertyTypes', *paths],
                       cwd=out / 'foundation', check=True, stdout=log, stderr=subprocess.STDOUT)
    result = supervisor['supervise'](out, 'shutdown', installed)
    proof = json.loads((root.parent / 'shutdown.json').read_bytes())
    require(not (root.parent / 'permanent.json').exists() and proof['visits'] == 1 and proof['visitChecks'] > 0
            and proof['remainingIdentitySessions'] == 0 and proof['nativeReplayRows'] == 1
            and proof['report']['calls'] == 1 and 0 < proof['report']['replyMs'] < 3000
            and all(proof['report'][key] is True for key in ('unknown', 'nativeHeld', 'rollbackHeld', 'closedAfterTransaction')),
            "Missing shutdown evidence")
    receipt = json.loads((out / 'verified.json').read_bytes())
    require(all(digest(HERE / name) == sha for name, sha in receipt['files'].items()), "Source changed")
    require(len(receipt['inputs']) == 165 and all(digest(root / name) == sha for name, sha in receipt['inputs'].items()),
            "Packaged application changed")
    summary = dict(manifest=digest(root / 'release.json'), installedCount=len(installed), result=result, proof=proof)
    (out / 'shutdown-evidence.json').write_text(json.dumps(summary, indent=2))
    print(json.dumps(summary))


if __name__ == '__main__':
    main()
