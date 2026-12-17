"""Run the exact packed local host command against isolated, synthetic providers."""
import copy
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from uuid import uuid4

HERE = Path(__file__).resolve().parent
HOST = "allura-permanent-host-v1"
BUN = shutil.which("bun")

# This limited fixture consumes native observations exactly once. The separate
# authenticated channel keeps the registration ticket for the final recheck.
APPLICATION = """
import assert from 'node:assert/strict';
export function verifiedHostedProfile(browser){
 assert.equal(browser.origin,'https://dashboard.example.org');
 assert.equal(browser.issuer,'https://fixture.cloudflareaccess.com');
 assert.equal(browser.audience,'a'.repeat(64));
 return browser;
}
export async function startPermanentListener(host,endpoint,browser){
 const t=globalThis.testAccount;
 assert.equal(endpoint,'profile');
 t.note('profile');
 assert.deepEqual(browser,t.hosted);
 if(browser)t.note('hosted');
 if(t.mode==='route-change'){
  const routes=[host,...host.additionalProjects].map(({options:{partition,device}})=>({...partition,device}));
  assert.deepEqual(routes,t.routes);
  t.note('routes-preserved');
 }
 if(t.mode==='open-failed')throw new Error('private reason');
 assert.equal(host.offer(new Request('https://allura.home.arpa:8443/dashboard')),undefined);
 t.note('legacy');
 return {port:8443,async fetch(r){
  const observation=host.observations.requests.get(r);
  host.observations.requests.delete(r);
  assert.equal(host.clients.observe(r).registrationId,observation);
  assert.equal(host.peer(r),'127.0.0.1');
  assert.equal(host.offer(r).contract,'allura-decisions-v1');
  if(r.method==='POST'){
   if(observation!==host.options.device){t.note('write-denied');return new Response(null,{status:403});}
   t.note('write');
  }
  if(t.withdraw){t.active.delete(observation);t.withdraw=false;}
  if(t.stale){t.replay=true;t.stale=false;}
  return new Response('scoped receipt');
 },async close(){await Bun.sleep(15);t.note('app-drained');}};
}
"""

PROVIDER = """
import assert from 'node:assert/strict';
import {appendFileSync,readFileSync} from 'node:fs';
import {sign} from 'node:crypto';
const note=name=>appendFileSync('steps',name+'\\n');
const mode=readFileSync('case','utf8');
export async function openManagedHost(plan){
 note('provider');
 const {installationId,accountId,profileDigest}=plan.identity;
 const {groupId,workspaceId,device}=plan.scopes[0];
 const second=readFileSync('reader','utf8');
 const observations={peer:'127.0.0.1',requests:new WeakMap()};
 const active=new Set([device,second]);
 const t=globalThis.testAccount={mode,note,active,hosted:plan.hosted};
 const tickets=new WeakMap();
 const url='https://allura.home.arpa:8443/mcp?group_id='+groupId+'&workspace_id='+workspaceId;
 const channel={observations,peer:r=>tickets.has(r)?observations.peer:null,
   offer:r=>tickets.has(r)?{contract:'allura-decisions-v1'}:undefined,
   observe:r=>active.has(tickets.get(r))?{registrationId:tickets.get(r),installationId,accountId,generation:1,nativeGeneration:1}:undefined,
   async listen(endpoint,dispatch){
    note('enrolled');
    if(mode==='route-change'){
     host.options.partition.groupId='allura-other';
     host.options.device=second;
     host.additionalProjects[0].options.partition.workspaceId=second;
     note('routes-changed');
    }
    const keep=setTimeout(()=>process.exit(9),15000);
    let finish,exercise;
    const exited=new Promise(resolve=>{finish=resolve;});
    async function invoke(id,write=false,path=url,mark=true){
     const req=new Request(write?path:path.replace('/mcp?','/api/local-machine/capabilities?'),{method:write?'POST':'GET'});
     tickets.set(req,id);if(mark)observations.requests.set(req,id);
     try{return await dispatch(req);}finally{tickets.delete(req);}
    }
    await assert.rejects(invoke(device));note('early-denied');
    if(mode==='exercise'||mode==='route-change')exercise=setTimeout(async()=>{
     assert.equal((await invoke(device,true)).status,200);
     assert.equal(await (await invoke(second)).text(),'scoped receipt');
     assert.equal((await invoke(second,true)).status,403);
     await assert.rejects(invoke(second,false,url+'&group_id='+groupId));
     await assert.rejects(invoke(second,false,url.replace(groupId,'allura-wrong')));
     await assert.rejects(invoke(second,false,url,false));
     t.stale=true;await assert.rejects(invoke(second));note('replay-denied');
     t.withdraw=true;await assert.rejects(invoke(device));note('delivery-denied');
     await assert.rejects(invoke(device));note('revoked');
     assert.equal(await (await invoke(second)).text(),'scoped receipt');note('reader-unchanged');
     process.kill(process.pid,'SIGTERM');
    },40);
    if(mode==='exit')setTimeout(()=>finish(2),40);
    return {...endpoint,...(mode==='wrong-port'?{port:8443}:{}),exited,async close(){
      clearTimeout(keep);clearTimeout(exercise);finish(0);note('channel-drained');
    }};
   }};
 const host={config:{installationId,profileDigest,port:8443,location:'laptop',profileId:'local-direct-tls-v1',
  origin:'https://allura.home.arpa:8443',tlsLeafSha256:'f'.repeat(64)},
  clients:{policy:{installationId,accountId},managedIds:[device,second],observe:channel.observe},
  options:{partition:{groupId,workspaceId,installationId},device},observations,peer:channel.peer,offer:channel.offer};
 if(mode==='route-change'){
  t.routes=plan.scopes.map(scope=>({...scope,installationId}));
  const other=plan.scopes[1];
  host.additionalProjects=[{options:{partition:{installationId,groupId:other.groupId,workspaceId:other.workspaceId},device:other.device}}];
 }
 if(mode==='wrong-owner')host.clients.policy.accountId=second;
 if(mode==='wrong-device')host.options.device=second;
 let count=0;
 const head=plan.enrolled.floor;
 let last;
 return {host,channel,head:()=>head,async confirm(nonce){
   count++;
   if(mode==='route-change'&&count===2)host.additionalProjects.push(host.additionalProjects[0]);
   if(mode==='absent')throw new Error('holder missing');
   if(count===2&&(mode==='hang'||mode==='interrupt')){
    note('paused');
    if(mode==='interrupt')setTimeout(()=>process.kill(process.pid,'SIGTERM'),20);
    return new Promise(()=>{});
   }
   if(t.replay){t.replay=false;return last;}
   const message=JSON.stringify({contract:'allura-directory-observation-v1',nonce,head});
   const signature=sign(null,Buffer.from(message),readFileSync('holder')).toString('hex');
   last={message,signature};
   return mode==='forged'?{message,signature:'0'.repeat(128)}:last;
  },async close(){note('provider-closed');}};
}
"""


def encode(value):
    return json.dumps(value, separators=(",", ":")).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


class Command(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not BUN:
            raise RuntimeError("Use the pinned toolchain")
        folder = tempfile.TemporaryDirectory(prefix="allura-host-")
        cls.addClassCleanup(folder.cleanup)
        cls.root = Path(folder.name).resolve()
        cls.runtime = dict(HOME=str(cls.root), TMPDIR=str(cls.root), PATH=str(Path(BUN).parent))
        for name in ("a", "b", "core", "core/src", "core/migrations"):
            (cls.root / name).mkdir(mode=0o700)
        for name in ("a", "b"):
            subprocess.run([sys.executable, "-IBS", HERE / "pack-host.py", cls.root / name], check=True,
                           cwd=cls.root, env=cls.runtime, stdout=subprocess.PIPE, timeout=5)
        with tarfile.open(cls.root / "a" / (HOST + ".tar")) as archive:
            if archive.getnames() != ["permanent-host.ts", "release.json"]:
                raise AssertionError("Unexpected bundle")
            for item in archive:
                (cls.root / "a" / item.name).write_bytes(archive.extractfile(item).read())
        cls.launcher = cls.root / "a/permanent-host.ts"
        core = cls.root / "core"
        inputs = {"src/core-server.ts": APPLICATION, "src/resume-app.ts": "// checked",
                  "src/native-lifetime.ts": "// checked", "migrations/053-system-device-lifetime.sql": "-- checked"}
        inputs.update({f"src/test-{n}.ts": "// checked" for n in range(161)})
        for name, text in inputs.items():
            (core / name).write_text(text)
        release = encode(dict(contract="allura-core-release-v1", inputs={n: sha(t.encode()) for n, t in inputs.items()}))
        (core / "release.json").write_bytes(release)
        cls.provider = cls.root / "provider.mjs"
        cls.provider.write_text(PROVIDER)
        cls.provider.chmod(0o600)
        (cls.root / "reader").write_text(str(uuid4()))
        keys = """
        import {generateKeyPairSync} from 'node:crypto';
        import {writeFileSync} from 'node:fs';
        const keys=generateKeyPairSync('ed25519');
        writeFileSync('holder',keys.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
        console.log(keys.publicKey.export({type:'spki',format:'der'}).toString('base64'));
        """
        holder = subprocess.check_output([BUN, "--no-install", "--no-env-file", "-e", keys],
                                         cwd=cls.root, env=cls.runtime, text=True, timeout=5).strip()
        installation, account = str(uuid4()), str(uuid4())
        issuer = sha(b"fixture issuer")
        scope = sha(encode(["directory-v1", installation, account, "fixture", 25, issuer]))
        cls.plan = dict(contract=HOST, application=dict(directory=str(core), sha256=sha(release)),
                        provider=dict(module=str(cls.provider), sha256=sha(PROVIDER.encode())),
                        identity=dict(installationId=installation, accountId=account, profileDigest="1" * 64),
                        scopes=[dict(groupId="allura-synthetic", workspaceId=str(uuid4()), device=str(uuid4()))],
                        enrolled=dict(port=18443, clientCaSha256="2" * 64, issuer="fixture", issuerKeySha256=issuer,
                                      limit=25, holder=holder, floor=dict(scope=scope, revision=1, digest="3" * 64)))

    def run_case(self, mode="reject", *, plan=None, digest=None, permissions=0o600, environment=None):
        path = self.root / "selection.json"
        path.write_bytes(encode(self.plan if plan is None else plan))
        path.chmod(permissions)
        (self.root / "case").write_text(mode)
        marker = self.root / "steps"
        marker.unlink(missing_ok=True)
        run = subprocess.run([BUN, "--no-install", "--no-env-file", self.launcher,
                              path, digest or sha(path.read_bytes())], cwd=self.root,
                             env={**self.runtime, **(environment or {})}, capture_output=True, text=True, timeout=10)
        steps = marker.read_text().splitlines() if marker.exists() else []
        if mode in ("exercise", "route-change"):
            self.assertEqual((run.returncode, run.stderr), (0, ""), steps)
            self.assertEqual([json.loads(line)["event"] for line in run.stdout.splitlines()], ["ready", "closed"])
        else:
            self.assertEqual(run.returncode, 1)
            self.assertEqual(json.loads(run.stderr), {"contract": HOST, "outcome": "unavailable"})
            if mode != "exit":
                self.assertFalse(run.stdout)
        return steps

    def test_reproducible_command_only(self):
        first, second = (self.root / name / (HOST + ".tar") for name in ("a", "b"))
        self.assertEqual(first.read_bytes(), second.read_bytes())
        self.assertEqual(self.launcher.read_bytes(), (HERE / "permanent-host.ts").read_bytes())
        self.assertEqual(json.loads((self.root / "a/release.json").read_bytes())["inputs"],
                         {"permanent-host.ts": sha(self.launcher.read_bytes())})

    def test_two_clients_one_scope(self):
        steps = self.run_case("exercise")
        self.assertEqual(steps[:4], ["provider", "enrolled", "early-denied", "profile"])
        self.assertEqual(steps.count("profile"), 1)
        self.assertEqual(steps[4:-3], ["legacy", "write", "write-denied", "replay-denied",
                                        "delivery-denied", "revoked", "reader-unchanged"])
        self.assertEqual(steps[-3:], ["channel-drained", "app-drained", "provider-closed"])

    def test_project_routes_are_bound_before_listening(self):
        plan = copy.deepcopy(self.plan)
        plan["scopes"].append(dict(groupId="allura-additional", workspaceId=str(uuid4()),
                                   device=(self.root / "reader").read_text()))
        steps = self.run_case("route-change", plan=plan)
        self.assertEqual(steps[:6], ["provider", "enrolled", "routes-changed", "early-denied",
                                     "profile", "routes-preserved"])
        self.assertEqual(steps[6:-3], ["legacy", "write", "write-denied", "replay-denied",
                                        "delivery-denied", "revoked", "reader-unchanged"])
        self.assertEqual(steps[-3:], ["channel-drained", "app-drained", "provider-closed"])

    def test_hosted_inputs_never_open_the_provider(self):
        for key in ("ALLURA_DASHBOARD_ORIGIN", "ALLURA_ACCESS_ISSUER", "ALLURA_DASHBOARD_AUDIENCE"):
            with self.subTest(name=key):
                self.assertEqual(self.run_case(environment={key: "unconfigured"}), [])

    def test_public_browser_requires_a_separately_bound_hosted_plan(self):
        plan = copy.deepcopy(self.plan)
        hosted = plan["hosted"] = dict(origin="https://dashboard.example.org",
                                       issuer="https://fixture.cloudflareaccess.com", audience="a" * 64)
        environment = dict(ALLURA_DASHBOARD_ORIGIN=hosted["origin"], ALLURA_ACCESS_ISSUER=hosted["issuer"],
                           ALLURA_DASHBOARD_AUDIENCE=hosted["audience"])
        self.assertEqual(self.run_case(environment=environment), [])
        self.assertEqual(self.run_case(plan=plan), [])
        for key in environment:
            with self.subTest(key=key):
                partial = environment.copy()
                del partial[key]
                self.assertEqual(self.run_case(plan=plan, environment=partial), [])
                self.assertEqual(self.run_case(plan=plan, environment={**environment, key: "different"}), [])
        altered = copy.deepcopy(plan)
        altered["hosted"]["other"] = True
        self.assertEqual(self.run_case(plan=altered, environment=environment), [])
        steps = self.run_case("exercise", plan=plan, environment=environment)
        self.assertEqual(steps[:6], ["provider", "enrolled", "early-denied", "profile", "hosted", "legacy"])
        self.assertEqual(steps.count("profile"), 1)
        self.assertEqual(steps[-5:], ["revoked", "reader-unchanged", "channel-drained", "app-drained", "provider-closed"])

    def test_unapproved_bytes_or_plan_do_not_load(self):
        self.assertEqual(self.run_case(digest="0" * 64), [])
        self.assertEqual(self.run_case(permissions=0o644), [])
        for kind in ("application", "provider"):
            altered = copy.deepcopy(self.plan)
            altered[kind]["sha256"] = "0" * 64
            self.assertEqual(self.run_case(plan=altered), [])
        extra = copy.deepcopy(self.plan)
        extra["scopes"].append(extra["scopes"][0])
        self.assertEqual(self.run_case(plan=extra), [])
        asset = self.root / "core/src/test-7.ts"
        before = asset.read_bytes()
        try:
            asset.write_bytes(b"// changed")
            self.assertEqual(self.run_case(), [])
        finally:
            asset.write_bytes(before)
        try:
            self.provider.chmod(0o644)
            self.assertEqual(self.run_case(), [])
        finally:
            self.provider.chmod(0o600)

    def test_missing_authority_or_binding_closes_provider(self):
        for mode in ("absent", "forged", "wrong-owner", "wrong-device"):
            with self.subTest(mode=mode):
                self.assertEqual(self.run_case(mode), ["provider", "provider-closed"])

    def test_no_profile_during_stalled_or_interrupted_startup(self):
        for mode in ("hang", "interrupt", "wrong-port"):
            with self.subTest(mode=mode):
                steps = self.run_case(mode)
                self.assertNotIn("profile", steps)
                self.assertEqual(steps[-2:], ["channel-drained", "provider-closed"])
                if mode != "wrong-port":
                    self.assertIn("paused", steps)

    def test_listener_departure_or_failed_profile_drains_before_provider(self):
        self.assertEqual(self.run_case("open-failed")[-3:], ["profile", "channel-drained", "provider-closed"])
        self.assertEqual(self.run_case("exit")[-3:], ["channel-drained", "app-drained", "provider-closed"])


if __name__ == "__main__":
    os.umask(0o077)
    unittest.main()
