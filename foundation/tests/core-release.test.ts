import {test,expect,beforeAll,afterAll} from 'bun:test';
import {mkdtemp,writeFile,readFile,rm,stat,rename,mkdir,chmod,symlink} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {randomBytes,createHash,randomUUID,createHmac} from 'node:crypto';
import {prepareBumblebee} from '../scripts/prepare-bumblebee.ts';
import {capture} from '../src/capture.ts';
import {type BumblebeeLease} from '../src/bumblebee-leases.ts';
import {parseBumblebeeWire} from '../src/bumblebee-wire.ts';
import {runBumblebeeScan} from '../src/bumblebee-runner.ts';
import {SQL} from 'bun';
import {packCore} from '../scripts/pack-core.ts';
import {verifyCoreRelease} from '../src/core-release.ts';
import {withVerifiedStartup} from '../src/core-startup.ts';
import {migrate} from '../src/persistence.ts';
import {createRecoveryTarget,recoveryConnection,restartRecoveryTarget,closeRecoveryTarget,type RecoveryTarget} from '../src/recovery-target.ts';
import {fixture} from './lifecycle-fixture.ts';
import {preparePackedCore} from './packed-core-fixture.ts';
import {AlluraClient} from '../src/consumer-client.ts';
import {submitProposal} from '../src/proposals.ts';
import {decideProposal} from '../src/decisions.ts';
let target:RecoveryTarget,directory:string,environment:Record<string,string>,f:Awaited<ReturnType<typeof fixture>>,child:ReturnType<typeof Bun.spawn>|undefined,endpoint:string,credential:string,scannerEvidenceId:string;
async function run(args:string[],env=environment,timeout=180000){const p=Bun.spawn(args,{cwd:directory,env,stdout:'pipe',stderr:'pipe',timeout});const [stdout,stderr,exit]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);return {stdout,stderr,exit};}
async function start(protocol='http:',runtime=environment,file='config.json'){
 const p=Bun.spawn([process.execPath,'src/core-server.ts',file],{cwd:directory,env:runtime,stdout:'pipe',stderr:'pipe'});child=p;const reader=p.stdout.getReader();let text='';const timeout=setTimeout(()=>p.kill(),35000);
 try{while(!text.includes('\n')){const next=await reader.read();if(next.done){throw new Error('Core did not report readiness');}text+=new TextDecoder().decode(next.value);if(text.length>4096){throw new Error('Core readiness overflow');}}const ready=JSON.parse(text.split('\n')[0]!);expect(ready.event).toBe('listening');expect(ready.host).toBe('127.0.0.1');endpoint=`${protocol}//127.0.0.1:${ready.port}/mcp`;return p;
 }finally{clearTimeout(timeout);reader.releaseLock();}
}
async function stop(){if(child){child.kill('SIGTERM');await child.exited;child=undefined;}}
beforeAll(async()=>{
 directory=await mkdtemp(join(tmpdir(),'allura-core-clean-'));const artifact=await packCore();expect(createHash('sha256').update(await readFile(artifact.tarball)).digest('hex')).toBe(artifact.sha256);
 expect(Bun.spawnSync(['tar','-xzf',artifact.tarball,'-C',directory],{stdout:'pipe',stderr:'pipe'}).exitCode).toBe(0);const node=Bun.spawnSync(['node','-p','process.execPath'],{stdout:'pipe',stderr:'pipe'});expect(node.exitCode).toBe(0);
 const migration='migrations/033-work-plane-http-run8.sql',release=await verifyCoreRelease(directory),migrationBytes=await readFile(new URL('../'+migration,import.meta.url));
 expect(release.inputs[migration]).toBe(createHash('sha256').update(migrationBytes).digest('hex'));expect(await readFile(join(directory,migration))).toEqual(migrationBytes);
 const listMigration='migrations/034-work-plane-list.sql',listBytes=await readFile(new URL('../'+listMigration,import.meta.url));expect(release.inputs[listMigration]).toBe(createHash('sha256').update(listBytes).digest('hex'));expect(await readFile(join(directory,listMigration))).toEqual(listBytes);
 const createMigration='migrations/035-work-plane-create.sql',createBytes=await readFile(new URL('../'+createMigration,import.meta.url));expect(release.inputs[createMigration]).toBe(createHash('sha256').update(createBytes).digest('hex'));expect(await readFile(join(directory,createMigration))).toEqual(createBytes);
 environment={PATH:[dirname(node.stdout.toString().trim()),dirname(process.execPath),process.env.PATH].join(':'),HOME:directory,TMPDIR:tmpdir(),BUN_INSTALL_CACHE_DIR:join(tmpdir(),'allura-core-dependency-cache')};
 const offlineCache=await preparePackedCore(directory,environment,release);
 target=await createRecoveryTarget();const password=randomBytes(32).toString('hex'),ownerUrl=await recoveryConnection(target);
 const startupPassword=randomBytes(32).toString('hex');
 const init={...environment,ALLURA_INIT_DATABASE_URL:ownerUrl,ALLURA_INIT_APP_PASSWORD:password};
 for(const env of [init,{...init,ALLURA_INIT_STARTUP_PASSWORD:password},{...init,ALLURA_INIT_STARTUP_PASSWORD:new URL(ownerUrl).password}]){
  const invalid=await run([process.execPath,'src/core-init.ts'],env,10000);expect(invalid.exit).toBe(1);
  expect(invalid.stdout).toBe('');expect(JSON.parse(invalid.stderr)).toEqual({outcome:'unavailable',reason:'core_initialization_failed'});
 }
 const empty=new SQL(ownerUrl);
 try{
  await empty.unsafe('CREATE TABLE public.occupied (id integer)');
  const occupied=await run([process.execPath,'src/core-init.ts'],{...init,ALLURA_INIT_STARTUP_PASSWORD:startupPassword},10000);
  expect(occupied.exit).toBe(1);expect(occupied.stdout).toBe('');
  expect((await empty`SELECT to_regclass('public.occupied') IS NOT NULL AND to_regnamespace('allura') IS NULL
    AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('allura_app','allura_startup')) AS unchanged`)[0].unchanged).toBe(true);
  await empty.unsafe('DROP TABLE public.occupied');
  const refuseNonempty=async()=>{
   const denied=await run([process.execPath,'src/core-init.ts'],{...init,ALLURA_INIT_STARTUP_PASSWORD:startupPassword},10000);
   expect(denied.exit).toBe(1);expect(denied.stdout).toBe('');
   expect(JSON.parse(denied.stderr)).toEqual({outcome:'unavailable',reason:'core_initialization_failed'});
   expect((await empty`SELECT to_regnamespace('allura') IS NULL
     AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('allura_app','allura_startup')) AS unchanged`)[0].unchanged).toBe(true);
  };
  await empty.unsafe('ALTER DATABASE allura_test IS_TEMPLATE true');
  try{await refuseNonempty();}finally{await empty.unsafe('ALTER DATABASE allura_test IS_TEMPLATE false');}
  const [object]=await empty`SELECT lo_create(0) AS id`;
  try{await refuseNonempty();}finally{expect((await empty`SELECT lo_unlink(${object.id}::oid) AS removed`)[0].removed).toBe(1);}

  // A fresh connection must see this hostile default. Observe the initializer
  // waiting on our exact lock before committing an otherwise unrelated table.
  await empty.unsafe("ALTER ROLE postgres SET default_transaction_isolation='repeatable read'");
  const probe=new SQL(ownerUrl,{max:1});
  let attempt:ReturnType<typeof run>|undefined;
  try{
   expect((await probe`SHOW transaction_isolation`)[0].transaction_isolation).toBe('repeatable read');
   await empty.begin(async gate=>{
    await gate`SELECT pg_advisory_xact_lock(20861026)`;
    attempt=run([process.execPath,'src/core-init.ts'],{...init,ALLURA_INIT_STARTUP_PASSWORD:startupPassword},10000);
    const deadline=performance.now()+5000;
    let waiting=false;
    while(performance.now()<deadline){
     const [state]=await gate`SELECT EXISTS (SELECT FROM pg_locks l
       WHERE l.locktype='advisory' AND l.classid=0 AND l.objid=20861026 AND l.objsubid=1
         AND NOT l.granted AND pg_backend_pid()=ANY(pg_blocking_pids(l.pid))
         AND EXISTS (SELECT FROM pg_locks i WHERE i.pid=l.pid AND i.locktype='advisory'
           AND i.classid=0 AND i.objid=20861027 AND i.objsubid=1 AND i.granted)) AS waiting`;
     if(state.waiting){waiting=true;break;}
     await Bun.sleep(10);
    }
    expect(waiting).toBe(true);
    await gate.unsafe('CREATE TABLE public.overlap (id integer)');
   });
   const refused=await attempt!;
   expect(refused.exit).toBe(1);expect(refused.stdout).toBe('');
   expect(JSON.parse(refused.stderr)).toEqual({outcome:'unavailable',reason:'core_initialization_failed'});
   expect((await probe`SELECT to_regclass('public.overlap') IS NOT NULL AND to_regnamespace('allura') IS NULL
     AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('allura_app','allura_startup')) AS unchanged`)[0].unchanged).toBe(true);
   await empty.unsafe('DROP TABLE public.overlap');
  }finally{
   await attempt;await probe.close();await empty.unsafe('ALTER ROLE postgres RESET default_transaction_isolation');
  }
 }finally{await empty.close();}
 const initialized=await run([process.execPath,'run','init:empty'],{...init,ALLURA_INIT_STARTUP_PASSWORD:startupPassword});expect(initialized.exit).toBe(0);expect(initialized.stdout).toContain('initialized');expect(initialized.stderr).not.toContain(password);expect(initialized.stderr).not.toContain(startupPassword);
 expect(initialized.stdout+initialized.stderr).not.toContain('SCRAM-SHA-256$');
 environment.ALLURA_STARTUP_PASSWORD=startupPassword;
 // Check both original logins before fixture() replaces the application password.
 const original=new URL(ownerUrl);original.username='allura_app';original.password=password;
 environment.ALLURA_DATABASE_URL=original.href;environment.ALLURA_CURSOR_KEY=randomBytes(32).toString('base64url');
 const held=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response(null,{status:404})});
 const port=held.port!;await held.stop(true);
 await writeFile(join(directory,'config.json'),JSON.stringify({mode:'machine-only',origin:`http://127.0.0.1:${port}`,port}));
 try{
  await start();const health=await fetch(new URL('/health/live',endpoint));
  expect(health.status).toBe(200);expect(await health.json()).toEqual({status:'up'});
 }finally{await stop();}
 const owner=new SQL(ownerUrl);try{expect((await owner`SELECT count(*)::integer AS n FROM allura.events`)[0].n).toBe(0);expect((await owner`SELECT count(*)::integer AS n FROM allura.principals`)[0].n).toBe(0);}finally{await owner.close();}
 f=await fixture('allura-core-package',ownerUrl);credential=randomBytes(32).toString('base64url');await f.owner`INSERT INTO allura.machine_credentials(principal_id,digest,group_id,workspace_id,actions,expires_at) VALUES(${f.ids.machine}::uuid,decode(${createHash('sha256').update(credential).digest('hex')},'hex'),${f.scope.groupId},${f.scope.workspaceId}::uuid,ARRAY['memory:read','memory:capture'],clock_timestamp()+interval '1 hour')`;
 environment.ALLURA_DATABASE_URL=f.appUrl;await writeFile(join(directory,'config.json'),JSON.stringify({origin:'https://core.invalid',issuer:f.humanConfig.issuer,audience:f.humanConfig.audience,port:0,keys:[{kid:'key',pem:f.humanConfig.keys.get('key')!.export({type:'spki',format:'pem'}).toString()}]}));
 scannerEvidenceId=JSON.parse(await capture(f.app,f.identities.machine,f.scope,{idempotency_key:randomUUID(),content:'Owned scanner fixture authorization'})).event_id;
 console.log(JSON.stringify({coreArtifact:artifact,cleanInstall:true,publicModelPrepared:!offlineCache,offlineModelPrepared:!!offlineCache}));
},240000);
afterAll(async()=>{await stop();await f?.app.close();await f?.owner.close();if(target){await closeRecoveryTarget(target);}if(directory){await rm(directory,{recursive:true,force:true});}},60000);
test('packed DOC-J01 through DOC-J06 journey preserves review atomicity replay provenance and current retrieval',async()=>{
 await start();const agent=new AlluraClient({endpoint,groupId:f.scope.groupId,workspaceId:f.scope.workspaceId,token:async()=>credential,allowLoopback:true});
 const human=async(name:Parameters<typeof f.jwt>[0],path:string,body:Record<string,unknown>,workspace=f.scope.workspaceId)=>{const url=new URL(path,endpoint);url.searchParams.set('group_id',f.scope.groupId);url.searchParams.set('workspace_id',workspace);return fetch(url,{method:'POST',headers:{'content-type':'application/json',Origin:'https://core.invalid','Sec-Fetch-Site':'same-origin','Cf-Access-Jwt-Assertion':f.jwt(name)},body:JSON.stringify(body)});};
 const value=async(response:Response)=>{expect(response.status).toBe(200);return response.json() as Promise<Record<string,unknown>>;};
 const counts=async()=>{const result:Record<string,number>={};for(const table of ['events','semantic_versions','semantic_heads','semantic_provenance','decision_receipts','proposal_audit','semantic_intents']){result[table]=Number((await f.owner.unsafe(`SELECT count(*) AS n FROM allura.${table} WHERE group_id=$1`,[f.scope.groupId]))[0].n);}return result;};
 try{
  await agent.connect();const args={content:'Journey cobalt regulator calibration evidence',idempotency_key:'journey-capture',threshold:1};const receipt=await agent.add(args);expect(await agent.add(args)).toEqual(receipt);expect(receipt.promotion).toBe('not_requested');expect(receipt.proposal).toBe('not_generated');expect((await agent.search({query:'cobalt'})).results).toEqual([]);
  await f.owner`UPDATE allura.workspace_grants SET review_approve=true WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.author}::uuid`;
  const proposalInput={summary:'Journey cobalt regulator setting one',assertionKind:'observation',confidence:1,evidenceIds:[receipt.event_id]};expect((await human('curator','/api/review/submit',proposalInput)).status).toBe(404);const proposal=await value(await human('author','/api/review/submit',proposalInput));expect(proposal.state).toBe('pending');
  const request={proposalId:proposal.id,reviewedProposalVersion:1,decision:'approve',rationale:'Reviewed current source evidence',evidenceIds:[receipt.event_id],operationKey:'journey-decision'};
  const beforeDenials=await counts();expect((await human('author','/api/review/decision',request)).status).toBe(403);expect((await human('reviewer','/api/review/decision',request,f.foreignWorkspace)).status).toBe(403);expect((await human('reviewer','/api/review/decision',{...request,evidenceIds:[randomUUID()]})).status).toBe(404);expect(await counts()).toEqual(beforeDenials);
  const refreshed=await value(await human('author','/api/review/submit',{...proposalInput,proposalId:proposal.id,expectedVersion:1,summary:'Journey cobalt regulator setting two'}));expect(refreshed.version).toBe(2);const beforeStale=await counts();expect((await human('reviewer','/api/review/decision',request)).status).toBe(409);expect(await counts()).toEqual(beforeStale);request.reviewedProposalVersion=2;
  await f.owner.unsafe("CREATE FUNCTION allura.journey_receipt_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected journey commit fault'; END $$; CREATE CONSTRAINT TRIGGER journey_receipt_fault AFTER INSERT ON allura.decision_receipts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION allura.journey_receipt_fault()");
  try{const failure=await human('reviewer','/api/review/decision',request);expect(failure.status).toBe(503);expect(await failure.json()).toMatchObject({outcome:'unknown'});}finally{await f.owner.unsafe('DROP TRIGGER journey_receipt_fault ON allura.decision_receipts; DROP FUNCTION allura.journey_receipt_fault()');}
  expect(await counts()).toEqual(beforeStale);expect((await value(await human('reviewer','/api/review/proposal',{proposalId:proposal.id}))).state).toBe('pending');
  const approvedResponse=await human('reviewer','/api/review/decision',request);expect(approvedResponse.status).toBe(200);const bytes=await approvedResponse.text(),approved=JSON.parse(bytes);expect(await (await human('reviewer','/api/review/decision',request)).text()).toBe(bytes);
  for(let i=0;i<3;i++){const drain=await value(await human('curator','/api/index/drain',{}));expect(Array.isArray(drain.jobs)).toBe(true);expect((drain.jobs as unknown[]).length).toBeLessThanOrEqual(1);}expect((await human('viewer','/api/index/drain',{})).status).toBe(403);expect((await human('curator','/api/index/drain',{limit:999})).status).toBe(400);expect((await human('curator','/api/index/drain',{},f.foreignWorkspace)).status).toBe(403);
  const native=await value(await human('viewer','/api/memory/search',{query:'cobalt regulator',mode:'vector',limit:10}));expect(native.used).toContain('vector');expect(native.degraded).toBe(false);expect((native.results as {id:string}[]).map(r=>r.id)).toContain(approved.semantic_version_id);
  const graph=await value(await human('author','/api/memory/graph',{rootId:approved.semantic_version_id,includeEvidence:true}));expect(graph.edges).toContainEqual({from:approved.semantic_version_id,to:receipt.event_id,relation:'evidence'});expect((await human('viewer','/api/memory/graph',{rootId:approved.semantic_version_id,includeEvidence:true})).status).toBe(403);
  const second=new AlluraClient({endpoint,groupId:f.scope.groupId,workspaceId:f.scope.workspaceId,token:async()=>credential,allowLoopback:true});try{await second.connect();expect(await second.get({id:approved.semantic_version_id})).toMatchObject({id:approved.semantic_version_id,content:refreshed.summary,lifecycle:'current'});}finally{await second.close();}
  const correction=await value(await human('curator','/api/review/correction',{baseMemoryId:approved.semantic_version_id,expectedBaseVersion:'1',content:'Journey cobalt regulator setting three',rationale:'Revised interpretation of original evidence',evidenceIds:[receipt.event_id],operationKey:'journey-correction'}));const corrected=await value(await human('reviewer','/api/review/decision',{...request,proposalId:correction.proposal_id,reviewedProposalVersion:1,operationKey:'journey-correction-decision'}));
  await expect(agent.get({id:approved.semantic_version_id})).rejects.toThrow('not_found');expect((await agent.get({id:approved.semantic_version_id,history:true})).lifecycle).toBe('superseded');
  const current=await agent.get({id:String(corrected.semantic_version_id)});expect(current.content).toBe('Journey cobalt regulator setting three');expect((await human('viewer','/api/memory/get',{id:corrected.semantic_version_id},f.foreignWorkspace)).status).toBe(403);
  // Keep the ordinary semantic job first, then fill an otherwise empty drain
  // with just the correction author's local evidence. Never repeat either job.
  for(const expected of [
   [{kind:'semantic',id:corrected.semantic_version_id,state:'succeeded'}],
   [{kind:'event',id:correction.evidence_event_id,state:'succeeded'}],
   []
  ]){
   const drained=await value(await human('curator','/api/index/drain',{}));
   expect(drained.jobs).toEqual(expected);
  }
  const updated=await value(await human('viewer','/api/memory/search',{query:'cobalt regulator',mode:'vector',limit:10}));expect(updated.used).toContain('vector');const currentIds=(updated.results as {id:string}[]).map(r=>r.id);expect(currentIds).toContain(String(corrected.semantic_version_id));expect(currentIds).not.toContain(approved.semantic_version_id);
  const removed=await value(await human('author','/api/memory/delete',{memoryId:corrected.semantic_version_id,expectedHeadRevision:2,reason:'Journey fixture lifecycle validation',operationKey:'journey-delete'}));expect(removed.outcome).toBe('deprecated');await expect(agent.get({id:String(corrected.semantic_version_id)})).rejects.toThrow('not_found');expect((await agent.get({id:String(corrected.semantic_version_id),history:true})).lifecycle).toBe('deprecated');expect(await agent.get({kind:'receipt',id:String(receipt.receipt_id)})).toEqual(receipt);
  expect((await agent.search({query:'cobalt'})).results).toEqual([]);
 }finally{await agent.close();await stop();await f.owner`UPDATE allura.workspace_grants SET review_approve=false WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.author}::uuid`;}
},120000);
async function verifyRelayAssets(socketPath:string,configPath:string,base:Record<string,string>){
 // Use the pinned independent Node client with only the synthetic CA and
 // public profile. Exercise the Unix leg alone and the full adapter pair.
 const result=await run(['node','--input-type=module','-e',String.raw`
import {get} from 'node:https';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const [socketPath,configPath]=process.argv.slice(1);
const {origin,tls}=JSON.parse(await readFile(configPath,'utf8'));
const ca=await readFile(tls.certificateFile);
const files=['allura-lettermark.png','app.js','app.css'];
const rows=[];
for(const direct of [true,false]){
 const request=file=>new Promise((resolve,reject)=>{
  const options={agent:false,ca,rejectUnauthorized:true,headers:{Connection:'close'},...(direct?{socketPath}:{})};
  get(new URL('/assets/'+file,origin),options,response=>{
   response.once('error',reject);
   if(!response.socket.authorized||response.statusCode!==200){reject(new Error('unverified asset'));return;}
   response.pause();resolve(response);
  }).once('error',reject);
 });
 const digest=async response=>{
  const hash=createHash('sha256');let length=0;
  for await(const chunk of response){hash.update(chunk);length+=chunk.length;}
  if(!response.complete||String(length)!==response.headers['content-length']){throw new Error('incomplete asset');}
  return hash.digest('hex');
 };
 // Hold the larger streams behind a complete, independently verified
 // response. This creates backpressure without relying on a sleep.
 const waiting=await Promise.all(files.map(request));
 const control=await digest(await request('app.css'));
 rows.push([...await Promise.all(waiting.map(digest)),control]);
}
console.log(JSON.stringify(rows));
`,socketPath,configPath],base,5000);
 expect(result.exit).toBe(0);expect(result.stderr).toBe('');
 const {inputs}=await verifyCoreRelease(directory);
 const expected=['allura-lettermark.png','app.js','app.css','app.css'].map(name=>inputs['dashboard/'+name]);
 expect(JSON.parse(result.stdout)).toEqual([expected,expected]);
}
async function verifyPrivateRelay(configPath:string,configSha256:string,base:Record<string,string>,assertContext:()=>Promise<void>){
 const folder=await mkdtemp(join(tmpdir(),'rl-')),socketPath=join(folder,'core.sock'),planPath=join(folder,'relay.json');
 const args=[process.execPath,'src/core-relay.ts',configPath,planPath],serverPlan={configSha256,socketPath};
 const write=(plan:object)=>writeFile(planPath,JSON.stringify(plan),{mode:0o600});
 const spawn=()=>Bun.spawn(args,{cwd:directory,env:base,stdin:'ignore',stdout:'pipe',stderr:'pipe'});
 const processes:ReturnType<typeof spawn>[]=[];
 async function listen(plan:object){
  await write(plan);
  const p=spawn();processes.push(p);
  const reader=p.stdout.getReader(),timeout=setTimeout(()=>p.kill('SIGKILL'),5000);
  try{
   let line='';
   while(!line.includes('\n')){
    const next=await reader.read();
    if(next.done||line.length+next.value.length>4096){throw new Error('Relay readiness failed');}
    line+=new TextDecoder().decode(next.value);
   }
   if(line.indexOf('\n')!==line.length-1){throw new Error('Extra relay output');}
   return JSON.parse(line);
  }finally{clearTimeout(timeout);reader.releaseLock();}
 }
 async function refuse(plan:object){
  await write(plan);const failure=await run(args,base,3000);
  expect(failure.exit).toBe(1);expect(failure.stdout).toBe('');
  expect(JSON.parse(failure.stderr)).toEqual({outcome:'unavailable',reason:'private_relay_failed'});
 }
 try{
  await refuse({...serverPlan,configSha256:'0'.repeat(64)});
  await chmod(folder,0o755);
  try{await refuse(serverPlan);}finally{await chmod(folder,0o700);}
  const alias=join(folder,'alias');await symlink(planPath,alias);
  await refuse({...serverPlan,socketPath:alias});
  const server=await listen(serverPlan),socket=await stat(socketPath,{bigint:true});
  expect(socket.isSocket()).toBe(true);expect(socket.mode&0o777n).toBe(0o600n);
  const pin={socketDevice:String(socket.dev),socketInode:String(socket.ino)};
  expect(server).toEqual({event:'relay_listening',mode:'unix-server',...pin});
  await refuse(serverPlan);
  const inverse={...serverPlan,mode:'unix-client',...pin};
  await refuse({...inverse,socketInode:'0'});
  await refuse({...inverse,socketDevice:'0'});
  await refuse({...inverse,listenAddress:'127.0.0.2'});
  expect(await listen(inverse)).toEqual({event:'relay_listening',mode:'unix-client'});
  await verifyRelayAssets(socketPath,configPath,base);
  await assertContext();
 }finally{
  const outcomes=await Promise.all(processes.reverse().map(async p=>{
   const timeout=setTimeout(()=>p.kill('SIGKILL'),5000);
   try{
    p.kill('SIGTERM');
    const [exit,next,errors]=await Promise.all([p.exited,p.stdout.getReader().read(),new Response(p.stderr).text()]);
    return {exit,silent:next.done&&!errors};
   }finally{clearTimeout(timeout);}
  }));
  const socketGone=await stat(socketPath).then(()=>false,(error:NodeJS.ErrnoException)=>error.code==='ENOENT');
  await rm(folder,{recursive:true,force:true});
  expect(socketGone).toBe(true);
  for(const result of outcomes){expect(result).toEqual({exit:0,silent:true});}
 }
}
async function verifyPrivateInstall(){
 // This has its own isolated cluster. The separate init:empty fixture and its
 // zero-principal assertions must remain untouched.
 const fresh=await createRecoveryTarget();
 let db:SQL|undefined;
 try{
  const root=await recoveryConnection(fresh),app=new URL(root);
  const application=randomBytes(32).toString('hex'),startup=randomBytes(32).toString('hex');
  const base={PATH:environment.PATH!,HOME:directory,TMPDIR:tmpdir()};
  const init={...base,ALLURA_INIT_DATABASE_URL:root,ALLURA_INIT_APP_PASSWORD:application,ALLURA_INIT_STARTUP_PASSWORD:startup};
  db=new SQL(root,{max:1});
  const [target]=await db`SELECT d.datname AS database,d.oid::text AS "databaseOid",c.system_identifier::text AS "systemIdentifier"
   FROM pg_database d CROSS JOIN pg_control_system() c WHERE d.datname=current_database()`;
  const configPath=join(directory,'private-core.json'),planPath=join(directory,'first.json');
  const cert=join(directory,'private-cert.pem'),key=join(directory,'private-key.pem');
  expect(Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1'],{stdout:'pipe',stderr:'pipe'}).exitCode).toBe(0);
  await chmod(key,0o600);
  const held=()=>Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response(null,{status:404})});
  const core=held(),client=held();
  const origin=`https://127.0.0.1:${client.port}`;
  const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
  const groupId='allura-private-'+randomUUID(),workspaceId=randomUUID(),workspaceName='Private installation';
  const label=JSON.stringify(['allura-private-workspace-v1',groupId,workspaceId,workspaceName]);
  const profile=JSON.stringify({origin,port:core.port,issuer:f.humanConfig.issuer,audience:f.humanConfig.audience,workspaceLabelSha256:hash(label),
   keys:[{kid:'key',pem:f.humanConfig.keys.get('key')!.export({type:'spki',format:'pem'})}],tls:{certificateFile:cert,privateKeyFile:key}});
  await core.stop(true);await client.stop(true);
  await writeFile(configPath,profile,{mode:0o600});
  const plan={...target,configSha256:hash(profile),groupId,workspaceId,workspaceName,
   owner:{subject:f.scope.groupId+':author',principalId:randomUUID(),role:'workspace_admin',reviewApprove:false},
   reviewer:{subject:f.scope.groupId+':reviewer',principalId:randomUUID(),role:'curator',reviewApprove:true}};
  const digest=hash(JSON.stringify(plan)),owner=f.jwt('author'),reviewer=f.jwt('reviewer');
  const proofs=(sha:string)=>({owner:{assertion:owner,acceptedPlanSha256:sha},reviewer:{assertion:reviewer,acceptedPlanSha256:sha}});
  async function install(values:Record<string,unknown>=plan,custom?:string){
   const text=JSON.stringify(values);await writeFile(planPath,text,{mode:0o600});
   const processChild=Bun.spawn([process.execPath,'src/core-init.ts','--private',configPath,planPath],{cwd:directory,env:init,stdin:'pipe',stdout:'pipe',stderr:'pipe',timeout:10000});
   processChild.stdin.write(custom??JSON.stringify(proofs(hash(text))));processChild.stdin.end();
   const [stdout,stderr,exit]=await Promise.all([new Response(processChild.stdout).text(),new Response(processChild.stderr).text(),processChild.exited]);
   expect([owner,reviewer,application,startup,new URL(root).password,plan.owner.subject,plan.reviewer.subject].some(secret=>(stdout+stderr).includes(secret))).toBe(false);
   if(exit!==0){expect(stdout).toBe('');expect(JSON.parse(stderr)).toEqual({outcome:'unavailable',reason:'core_initialization_failed'});}
   return {exit,stdout};
  }
  await writeFile(planPath,JSON.stringify(plan),{mode:0o600});
  await chmod(planPath,0o644);
  try{expect((await install()).exit).toBe(1);}finally{await chmod(planPath,0o600);}
  // Keep an empty named FIFO open at both ends. The installer must
  // refuse the descriptor immediately, before attempting to read a proof.
  const fifo=join(directory,'private-named-fifo');
  expect((await run(['mkfifo','-m','600',fifo],base,3000)).exit).toBe(0);
  try{
   const denied=await run(['sh','-c','exec 0<>"$1"; shift; exec "$@"','-',fifo,process.execPath,'src/core-init.ts','--private',configPath,planPath],init,3000);
   expect(denied.exit).toBe(1);expect(denied.stdout).toBe('');
   expect(JSON.parse(denied.stderr)).toEqual({outcome:'unavailable',reason:'core_initialization_failed'});
  }finally{await rm(fifo);}
  const valid=proofs(digest);
  // Even an installation that displays only immutable IDs must reject
  // invisible direction changes in its consent-bound workspace name.
  const withoutLabel=JSON.stringify({...JSON.parse(profile),workspaceLabelSha256:undefined});
  await writeFile(configPath,withoutLabel,{mode:0o600});
  try{
   expect((await install({...plan,configSha256:hash(withoutLabel),workspaceName:'Private\u202e installation'})).exit).toBe(1);
  }finally{await writeFile(configPath,profile,{mode:0o600});}
  const trio={...plan,contributor:{subject:f.scope.groupId+':curator',principalId:randomUUID(),role:'curator',reviewApprove:false}};
  const three=proofs(hash(JSON.stringify(trio)));
  expect((await install(trio)).exit).toBe(1);
  expect((await install(trio,JSON.stringify({...three,contributor:three.reviewer}))).exit).toBe(1);

  for(const denied of [{...plan,databaseOid:'0'},{...plan,systemIdentifier:'0'},{...plan,configSha256:'0'.repeat(64)},
   {...plan,workspaceName:'Different name'},{...plan,workspaceId:randomUUID()},{...plan,groupId:'allura-other'},
   {...plan,reviewer:{...plan.reviewer,subject:plan.owner.subject}},{...plan,owner:{...plan.owner,reviewApprove:true}},
   {...plan,reviewer:{...plan.reviewer,subject:f.scope.groupId+':viewer'}}]){
   expect((await install(denied)).exit).toBe(1);
  }
  for(const denied of [{owner:valid.owner},{...valid,reviewer:valid.owner},{owner:valid.reviewer,reviewer:valid.owner},
   {...valid,reviewer:{...valid.reviewer,acceptedPlanSha256:'0'.repeat(64)}}]){
   expect((await install(plan,JSON.stringify(denied))).exit).toBe(1);
  }
  expect((await install(plan,'{"owner":{},'+JSON.stringify(valid).slice(1))).exit).toBe(1);
  expect((await db`SELECT to_regnamespace('allura') IS NULL AND NOT EXISTS
    (SELECT FROM pg_roles WHERE rolname IN ('allura_app','allura_startup')) AS untouched`)[0].untouched).toBe(true);
  await db.unsafe('CREATE TABLE public.occupied(id integer)');
  expect((await install()).exit).toBe(1);
  await db.unsafe('DROP TABLE public.occupied');
  const database=target.database as string;
  if(!/^[a-z][a-z0-9_]{0,62}$/.test(database)){throw new Error();}
  for(const object of ['SCHEMA public','DATABASE "'+database+'"']){
   await db.unsafe('GRANT CREATE ON '+object+' TO PUBLIC');
   try{
    expect((await install()).exit).toBe(1);
    expect((await db`SELECT to_regnamespace('allura') IS NULL AND NOT EXISTS
     (SELECT FROM pg_roles WHERE rolname IN ('allura_app','allura_startup')) AS untouched`)[0].untouched).toBe(true);
   }finally{await db.unsafe('REVOKE CREATE ON '+object+' FROM PUBLIC');}
  }
  const installed=await install();expect(installed.exit).toBe(0);
  expect(JSON.parse(installed.stdout)).toEqual({event:'initialized',knowledge:'empty',authority:'private_pair',planSha256:digest,
   groupId:plan.groupId,workspaceId:plan.workspaceId,ownerId:plan.owner.principalId,reviewerId:plan.reviewer.principalId});
  expect((await install()).exit).toBe(1);
  expect((await db`SELECT (SELECT count(*) FROM allura.principals)=2
   AND (SELECT count(*) FROM allura.workspace_grants)=2 AND (SELECT count(*) FROM allura.schema_migrations)=35
   AND NOT EXISTS(SELECT FROM allura.memberships WHERE org_admin OR workspace_create)
   AND NOT EXISTS(SELECT FROM allura.events) AND NOT EXISTS(SELECT FROM allura.machine_credentials) AS isolated`)[0].isolated).toBe(true);
  app.username='allura_app';app.password=application;
  await start('https:',{...base,ALLURA_DATABASE_URL:app.href,ALLURA_STARTUP_PASSWORD:startup,ALLURA_CURSOR_KEY:randomBytes(32).toString('base64url'),
   ALLURA_WORKSPACE_LABEL_B64URL:Buffer.from(label).toString('base64url')},configPath);
  const tls={ca:await readFile(cert,'utf8'),rejectUnauthorized:true},query=new URLSearchParams({group_id:plan.groupId,workspace_id:plan.workspaceId});
  const context=(token:string)=>fetch(new URL('/api/dashboard/context?'+query,endpoint),{tls,headers:{'Cf-Access-Jwt-Assertion':token}});
  for(const [token,actor] of [[owner,plan.owner],[reviewer,plan.reviewer]] as const){
   const response=await context(token);expect(response.status).toBe(200);
   const identity=await response.json() as {principalId:string;role:string;actions:string[];workspaceName:string};
   expect(identity.workspaceName).toBe(plan.workspaceName);
   expect(identity.principalId).toBe(actor.principalId);expect(identity.role).toBe(actor.role);
   expect(identity.actions.includes('review:approve')).toBe(actor.reviewApprove);
   expect(identity.actions.includes('workspace:grants:manage')).toBe(!actor.reviewApprove);
  }
  expect((await context(f.jwt('viewer'))).status).toBe(403);
  await verifyPrivateRelay(configPath,plan.configSha256,base,async()=>{
   const destination=new URL('/api/dashboard/context?'+query,origin);
   const request=(token:string)=>fetch(destination,{tls,keepalive:false,headers:{'Cf-Access-Jwt-Assertion':token}});
   const response=await request(owner);
   expect(response.status).toBe(200);
   expect((await response.json() as {principalId:string}).principalId===plan.owner.principalId).toBe(true);
   expect((await request(f.jwt('viewer'))).status).toBe(403);
   expect((await fetch(destination,{tls,keepalive:false})).status).toBe(401);
  });
 }finally{await stop();await db?.close();await closeRecoveryTarget(fresh);}
}
test('clean packed core initializes without seed knowledge and survives real server and database restarts',async()=>{
 await start();const options=()=>({endpoint,groupId:f.scope.groupId,workspaceId:f.scope.workspaceId,token:async()=>credential,allowLoopback:true});const a=new AlluraClient(options());await a.connect();const receipt=await a.add({content:'Packaged orchid system observation',idempotency_key:'core-restart'});await a.close();
 const proposal=await submitProposal(f.app,f.identities.machine,f.scope,{summary:'Approved orchid system knowledge',assertionKind:'observation',evidenceIds:[String(receipt.event_id)]});const approved=JSON.parse(await decideProposal(f.app,f.identities.reviewer,f.scope,{proposalId:proposal.id,reviewedProposalVersion:1,decision:'approve',rationale:'Independent fixture decision',evidenceIds:[receipt.event_id],operationKey:'core-approve'}));
 await stop();await f.close();await restartRecoveryTarget(target);const ownerUrl=await recoveryConnection(target),appUrl=new URL(f.appUrl);appUrl.port=new URL(ownerUrl).port;environment.ALLURA_DATABASE_URL=appUrl.href;f.owner=new SQL(ownerUrl);f.app=new SQL(appUrl.href);await start();
 const b=new AlluraClient(options());try{await b.connect();expect(await b.get({kind:'receipt',id:String(receipt.receipt_id)})).toEqual(receipt);expect((await b.get({id:approved.semantic_version_id})).content).toBe('Approved orchid system knowledge');await f.owner`UPDATE allura.workspace_grants SET active=false WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.machine}::uuid`;await expect(b.list()).rejects.toThrow('forbidden');}finally{await b.close();}
 await stop();
 await verifyPrivateInstall();
},60000);
// Hash every synthetic user-table row, the schema and grants without putting
// any of the source values in an assertion failure or a test report.
async function startupInventory(db:SQL){
 const [inventory]=await db`SELECT
   (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.oid) FROM pg_roles r WHERE rolname IN ('allura_app','allura_startup')) AS roles,
   (SELECT jsonb_agg(to_jsonb(n) ORDER BY n.oid) FROM pg_namespace n WHERE nspname IN ('allura','public','startup_create_only')) AS schemas,
   (SELECT jsonb_agg(jsonb_build_array(c.oid,c.relname,c.relkind,c.relowner,c.relacl,c.relrowsecurity,c.relforcerowsecurity) ORDER BY c.oid)
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('allura','public')) AS relations,
   (SELECT jsonb_agg(jsonb_build_array(a.attrelid,a.attnum,a.attname,a.atttypid,a.attacl) ORDER BY a.attrelid,a.attnum)
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('allura','public')) AS columns,
   (SELECT jsonb_agg(jsonb_build_array(p.oid,p.proname,p.proowner,p.proacl,md5(p.prosrc)) ORDER BY p.oid)
    FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid WHERE n.nspname IN ('allura','public')) AS functions`;
 const [tables]=await db`SELECT string_agg(format(
    'SELECT %L AS relation, md5(coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text)::text, ''[]'')) AS digest FROM ONLY %I.%I t',
    c.oid,n.nspname,c.relname),' UNION ALL ' ORDER BY c.oid) AS query
   FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid WHERE n.nspname IN ('allura','public') AND c.relkind='r'`;
 const data=tables.query?await db.unsafe(tables.query):[];
 return createHash('sha256').update(JSON.stringify([inventory,data])).digest('hex');
}

async function refusedGuard(db:SQL,app:SQL,env:Record<string,string>,reason:string){
 const before=await startupInventory(db);
 let called=false;
 await expect(withVerifiedStartup(app,env.ALLURA_DATABASE_URL!,env.ALLURA_STARTUP_PASSWORD,async()=>{called=true;})).rejects.toThrow(reason);
 expect(called).toBe(false);expect(await startupInventory(db)).toBe(before);
}

async function refusedStartup(db:SQL,env:Record<string,string>){
 const before=await startupInventory(db);
 const result=await run([process.execPath,'src/core-server.ts','config.json'],env,15000);
 expect(result.exit).toBe(1);expect(result.stdout).toBe('');
 expect(JSON.parse(result.stderr)).toEqual({outcome:'unavailable',reason:'core_start_failed'});
 expect(await startupInventory(db)).toBe(before);
}

test('packed startup refuses two distinct 43 row siblings and partial or filtered ledgers without writes',async()=>{
 const histories:{version:number;digest:string}[][]=[];
 for(const suffix of ['a','b']){
  const name='startup_sibling_'+suffix,ownerUrl=new URL(await recoveryConnection(target)),appUrl=new URL(environment.ALLURA_DATABASE_URL!);
  ownerUrl.pathname=appUrl.pathname='/'+name;
  await f.owner.unsafe('CREATE DATABASE '+name);
  const db=new SQL(ownerUrl.href),app=new SQL(appUrl.href),env:Record<string,string>={...environment,ALLURA_DATABASE_URL:appUrl.href};
  try{
   await f.owner.unsafe("ALTER DATABASE "+name+" SET default_transaction_isolation='repeatable read'");
   expect((await db`SHOW transaction_isolation`)[0].transaction_isolation).toBe('repeatable read');
   if(suffix==='a'){
    await db.unsafe('CREATE TABLE public.occupied (id integer)');await refusedStartup(db,env);
    await db.unsafe('DROP TABLE public.occupied');
   }
   await migrate(db);
   await db.unsafe('GRANT USAGE ON SCHEMA allura TO allura_startup; GRANT SELECT (version,digest) ON allura.schema_migrations TO allura_startup');
   const rows=async()=>[...await db`SELECT version,digest FROM allura.schema_migrations ORDER BY version`];
   const base=await rows();expect(base).toHaveLength(35);
   expect(base).toEqual([...await f.owner`SELECT version,digest FROM allura.schema_migrations ORDER BY version`]);
   let admitted=false;
   await withVerifiedStartup(app,appUrl.href,env.ALLURA_STARTUP_PASSWORD,async tx=>{
    const [mode]=await tx`SELECT current_setting('default_transaction_isolation') AS defaults,
      current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS readonly`;
    expect(mode).toEqual({defaults:'repeatable read',isolation:'read committed',readonly:'on'});
    admitted=true;
   });
   expect(admitted).toBe(true);
   // A valid ledger in a different database cannot vouch for the application.
   await expect(withVerifiedStartup(f.app,appUrl.href,env.ALLURA_STARTUP_PASSWORD,async()=>{throw new Error('listener reached');})).rejects.toThrow('startup_target_invalid');
   if(suffix==='a'){
    await db`UPDATE allura.schema_migrations SET version=36 WHERE version=35`;
    await refusedGuard(db,app,env,'startup_migration_mismatch');
    await db`UPDATE allura.schema_migrations SET version=35 WHERE version=36`;expect(await rows()).toEqual(base);
   }
   for(let version=36;version<=43;version++){
    const branch=version===43?suffix:'shared';
    const digest=createHash('sha256').update('synthetic-'+branch+'-'+version).digest('hex');
    await db`INSERT INTO allura.schema_migrations(version,digest) VALUES(${version},${digest})`;
   }
   const sibling=await rows();expect(sibling).toHaveLength(43);expect(sibling.slice(0,35)).toEqual(base);
   expect(sibling[35].version).toBe(36);expect(sibling[42].version).toBe(43);histories.push(sibling);
   await refusedStartup(db,env);
   expect(await rows()).toEqual(sibling);
   if(suffix==='b'){
    await db`DELETE FROM allura.schema_migrations WHERE version>36`;await refusedStartup(db,env);
    await db`DELETE FROM allura.schema_migrations WHERE version=17`;await refusedStartup(db,env); // 35, with a gap
    await db`UPDATE allura.schema_migrations SET version=17,digest=${base[16].digest} WHERE version=36`;
    await db`UPDATE allura.schema_migrations SET digest=repeat('0',64) WHERE version=21`;await refusedStartup(db,env);
    await db`UPDATE allura.schema_migrations SET digest=${base[20].digest} WHERE version=21`;
    await db.unsafe('ALTER TABLE allura.schema_migrations ENABLE ROW LEVEL SECURITY');await refusedStartup(db,env);
    await db.unsafe('ALTER TABLE allura.schema_migrations DISABLE ROW LEVEL SECURITY');
    await db`DELETE FROM allura.schema_migrations WHERE version=35`;await refusedStartup(db,env);
    await db.unsafe('ALTER TABLE allura.schema_migrations RENAME TO old_ledger');await refusedStartup(db,env);
   }
  }finally{
   await app.close();await db.close();await f.owner.unsafe('DROP DATABASE '+name+' WITH (FORCE)');
   expect(await f.owner`SELECT FROM pg_database WHERE datname=${name}`).toHaveLength(0);
  }
 }
 expect(histories).toHaveLength(2);
 expect(histories[0]!.slice(0,42)).toEqual(histories[1]!.slice(0,42));
 expect(histories[0]![42]!.digest).not.toBe(histories[1]![42]!.digest);
},60000);

test('packaged startup holds the migration lock through binding and rejects missing or overprivileged verification',async()=>{
 const url=new URL(environment.ALLURA_DATABASE_URL!);url.username='allura_startup';url.password=environment.ALLURA_STARTUP_PASSWORD!;
 const verifier=new SQL(url.href);
 try{
  expect(await verifier`SELECT version,digest FROM allura.schema_migrations ORDER BY version`).toHaveLength(35);
  await expect(verifier`SELECT applied_at FROM allura.schema_migrations`.execute()).rejects.toThrow();
  await expect(verifier`SELECT * FROM allura.events`.execute()).rejects.toThrow();
  await expect(verifier`UPDATE allura.schema_migrations SET digest='denied' WHERE false`.execute()).rejects.toThrow();
  await expect(f.app`SELECT version,digest FROM allura.schema_migrations`.execute()).rejects.toThrow();
 }finally{await verifier.close();}
 const exclusive=async()=>f.owner.begin(async tx=>(await tx`SELECT pg_try_advisory_xact_lock(20861026) AS held`)[0].held);
 await withVerifiedStartup(f.app,environment.ALLURA_DATABASE_URL!,environment.ALLURA_STARTUP_PASSWORD,async app=>{
  expect((await app`SHOW transaction_read_only`)[0].transaction_read_only).toBe('on');
  expect((await app`SELECT count(DISTINCT pid)::int AS holders FROM pg_locks
    WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
     AND locktype='advisory' AND classid=0 AND objid=20861026 AND objsubid=1 AND mode='ShareLock' AND granted`)[0].holders).toBe(2);
  expect(await exclusive()).toBe(false);
 });
 expect(await exclusive()).toBe(true);
 await f.owner.begin(async tx=>{await tx`SELECT pg_advisory_xact_lock(20861026)`;await refusedStartup(f.owner,environment);});
 expect(await exclusive()).toBe(true);
 const missing={...environment};delete missing.ALLURA_STARTUP_PASSWORD;
 await refusedStartup(f.owner,missing);
 await refusedStartup(f.owner,{...environment,ALLURA_STARTUP_PASSWORD:randomBytes(32).toString('hex')});
 for(const [fault,restore] of [
  ['ALTER ROLE allura_startup BYPASSRLS','ALTER ROLE allura_startup NOBYPASSRLS'],
  ['GRANT SELECT ON allura.events TO allura_startup','REVOKE SELECT ON allura.events FROM allura_startup'],
  ['REVOKE SELECT (digest) ON allura.schema_migrations FROM allura_startup','GRANT SELECT (digest) ON allura.schema_migrations TO allura_startup'],
  ['ALTER ROLE allura_startup NOLOGIN','ALTER ROLE allura_startup LOGIN'],
  ['REVOKE EXECUTE ON FUNCTION allura.claim_index(text,uuid,text,uuid,text) FROM allura_app',
   'GRANT EXECUTE ON FUNCTION allura.claim_index(text,uuid,text,uuid,text) TO allura_app']
 ] as const){
  await f.owner.unsafe(fault);try{await refusedStartup(f.owner,environment);}finally{await f.owner.unsafe(restore);}
 }
 for(const [fault,restore,reason] of [
  ['GRANT SELECT (digest) ON allura.schema_migrations TO allura_app','REVOKE SELECT (digest) ON allura.schema_migrations FROM allura_app','startup_target_invalid'],
  ['GRANT UPDATE (digest) ON allura.schema_migrations TO allura_app','REVOKE UPDATE (digest) ON allura.schema_migrations FROM allura_app','startup_target_invalid'],
  ['GRANT CREATE ON SCHEMA public TO allura_startup','REVOKE CREATE ON SCHEMA public FROM allura_startup','startup_ledger_invalid'],
  ['GRANT USAGE ON SCHEMA public TO allura_startup WITH GRANT OPTION','REVOKE USAGE ON SCHEMA public FROM allura_startup','startup_ledger_invalid'],
  ['CREATE SCHEMA startup_create_only; REVOKE ALL ON SCHEMA startup_create_only FROM PUBLIC,allura_startup; GRANT CREATE ON SCHEMA startup_create_only TO allura_startup',
   'DROP SCHEMA startup_create_only','startup_ledger_invalid'],
  ['CREATE VIEW public.startup_report AS SELECT id FROM allura.events; GRANT SELECT ON public.startup_report TO PUBLIC',
   'DROP VIEW public.startup_report','startup_ledger_invalid'],
  ['CREATE SEQUENCE allura.startup_sequence; GRANT USAGE ON SEQUENCE allura.startup_sequence TO allura_startup',
   'DROP SEQUENCE allura.startup_sequence','startup_ledger_invalid'],
  ['CREATE FUNCTION public.startup_report() RETURNS integer LANGUAGE SQL AS $$ SELECT 1 $$; GRANT EXECUTE ON FUNCTION public.startup_report() TO PUBLIC',
   'DROP FUNCTION public.startup_report()','startup_ledger_invalid']
 ] as const){
  await f.owner.unsafe(fault);try{await refusedGuard(f.owner,f.app,environment,reason);}finally{await f.owner.unsafe(restore);}
 }
 expect(await exclusive()).toBe(true);
},60000);

test('packed core refuses occupied initialization elevated runtime roles and missing offline model',async()=>{
 const count=Number((await f.owner`SELECT count(*) AS n FROM allura.events`)[0].n),ownerUrl=await recoveryConnection(target),password=randomBytes(32).toString('hex');
 const before=await startupInventory(f.owner);
 const denied=await run([process.execPath,'run','init:empty'],{...environment,ALLURA_INIT_DATABASE_URL:ownerUrl,ALLURA_INIT_APP_PASSWORD:password,ALLURA_INIT_STARTUP_PASSWORD:randomBytes(32).toString('hex')});expect(denied.exit).toBe(1);expect(denied.stderr).not.toContain(password);expect(await startupInventory(f.owner)).toBe(before);expect(Number((await f.owner`SELECT count(*) AS n FROM allura.events`)[0].n)).toBe(count);
 await f.owner.unsafe('ALTER ROLE allura_app BYPASSRLS');try{const elevated=await run([process.execPath,'src/core-server.ts','config.json']);expect(elevated.exit).toBe(1);expect(elevated.stdout).not.toContain('listening');}finally{await f.owner.unsafe('ALTER ROLE allura_app NOBYPASSRLS');}
 const model=join(directory,'node_modules/.cache/allura-models');await rename(model,model+'-held');try{const missing=await run([process.execPath,'src/core-server.ts','config.json']);expect(missing.exit).toBe(1);expect(missing.stdout).not.toContain('listening');await expect(stat(model)).rejects.toThrow();}finally{await rename(model+'-held',model);}
},60000);
test('packed recovery backs up and restores without a source checkout or git provenance fallback',async()=>{
 const context=Bun.spawnSync(['docker','context','inspect','--format','{{.Endpoints.docker.Host}}'],{stdout:'pipe',stderr:'pipe'});expect(context.exitCode).toBe(0);const dockerHost=process.env.DOCKER_HOST??context.stdout.toString().trim();expect(dockerHost.startsWith('unix:///')).toBe(true);
 const result=await run([process.execPath,'--eval',`
  import {SQL} from 'bun';import {mkdtemp,readFile,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
  import {createRecoveryTarget,recoveryConnection,closeRecoveryTarget} from './src/recovery-target.ts';import {backupRecovery,restoreRecovery} from './src/recovery.ts';import {migrate} from './src/persistence.ts';
  const targets=[],connections=[],output=await mkdtemp(join(tmpdir(),'allura-packed-backup-'));
  try{
   const source=await createRecoveryTarget();targets.push(source);const owner=new SQL(await recoveryConnection(source));connections.push(owner);await migrate(owner);await owner.unsafe("CREATE TABLE public.package_witness(value text); INSERT INTO public.package_witness VALUES ('packed archive selected exactly')");
   const manifestPath=await backupRecovery(source,output),manifest=JSON.parse(await readFile(manifestPath,'utf8')),release=JSON.parse(await readFile('./release.json','utf8'));
   if(manifest.source.head!==release.sourceHead||manifest.source.dirty!==release.sourceDirty||manifest.source.inputs['bun.lock']!==release.inputs['bun.lock']){throw new Error('wrong_release_provenance');}
   const destination=await createRecoveryTarget();targets.push(destination);await restoreRecovery(destination,manifestPath);const restored=new SQL(await recoveryConnection(destination));connections.push(restored);const [row]=await restored.unsafe('SELECT value FROM public.package_witness');
   console.log(JSON.stringify({marker:row.value,migrations:manifest.migrations.length,releaseProvenance:true}));
  }finally{for(const connection of connections){await connection.close();}for(const target of targets.reverse()){await closeRecoveryTarget(target);}await rm(output,{recursive:true,force:true});}
 `],{PATH:environment.PATH!,HOME:directory,TMPDIR:tmpdir(),DOCKER_HOST:dockerHost});expect(result.exit).toBe(0);expect(JSON.parse(result.stdout)).toEqual({marker:'packed archive selected exactly',migrations:35,releaseProvenance:true});
},120000);
test('packed dashboard serves integrity bound browser assets without granting anonymous content',async()=>{
 await start();try{const base=new URL('/dashboard',endpoint),shell=await fetch(base);expect(shell.status).toBe(200);expect(shell.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");expect(shell.headers.get('cache-control')).toBe('no-store');const html=await shell.text();expect(html).toContain('/assets/app.js');expect(html).not.toContain(f.scope.groupId);
 const release=JSON.parse(await readFile(join(directory,'release.json'),'utf8'));for(const name of ['app.js','app.css','allura-lettermark.png']){const response=await fetch(new URL('/assets/'+name,endpoint));expect(response.status).toBe(200);expect(createHash('sha256').update(new Uint8Array(await response.arrayBuffer())).digest('hex')).toBe(release.inputs['dashboard/'+name]);}
 const context=new URL('/api/dashboard/context',endpoint);context.searchParams.set('group_id',f.scope.groupId);context.searchParams.set('workspace_id',f.scope.workspaceId);expect((await fetch(context)).status).toBe(401);expect((await fetch(context,{headers:{'Cf-Access-Jwt-Assertion':f.jwt('reviewer')}})).status).toBe(200);
 }finally{await stop();}
 const configPath=join(directory,'config.json'),originalConfig=await readFile(configPath,'utf8');
 const workUrl=()=>{const u=new URL('/api/work-items',endpoint);u.search=new URLSearchParams({group_id:f.scope.groupId,workspace_id:f.scope.workspaceId,project_id:'packed-project',limit:'1'}).toString();return u;};
 try{
  await start();expect((await fetch(workUrl(),{headers:{'Cf-Access-Jwt-Assertion':f.jwt('author'),'X-Allura-Work-Contract':'work-plane-compatibility-v1'}})).status).toBe(404);await stop();
  await start();const disabledCreate=workUrl();disabledCreate.searchParams.delete('project_id');disabledCreate.searchParams.delete('limit');expect((await fetch(disabledCreate,{method:'POST',headers:{'Cf-Access-Jwt-Assertion':f.jwt('author')}})).status).toBe(404);await stop();
  await f.owner`INSERT INTO allura.work_authority VALUES(true,'packed-owner')`;
  await f.owner`INSERT INTO allura.work_projects VALUES(${f.scope.groupId},${f.scope.workspaceId},'packed-project','packed-owner',true)`;
  await f.owner`INSERT INTO allura.work_entitlements VALUES(${f.scope.groupId},${f.scope.workspaceId},${f.ids.author},'work:read',true)`;
  await writeFile(configPath,JSON.stringify({...JSON.parse(originalConfig),workCapability:'work-plane-compatibility-v1'}));await start();
  const headers={'Cf-Access-Jwt-Assertion':f.jwt('author'),'X-Allura-Work-Contract':'work-plane-compatibility-v1'};
  const empty=await fetch(workUrl(),{headers});expect(empty.status).toBe(200);expect(await empty.json()).toEqual({work_items:[],has_more:false,next_cursor:null});
  for(const id of ['packed+é','packed/a']){await f.owner`INSERT INTO allura.work_items(group_id,workspace_id,project_id,id,title,status,created_at,updated_at) VALUES(${f.scope.groupId},${f.scope.workspaceId},'packed-project',${id},${id},'ready','2026-01-02T03:04:05.123456Z','2026-01-02T03:04:05.123456Z')`;}
  const first=await fetch(workUrl(),{headers});expect(first.status).toBe(200);expect(first.headers.get('cache-control')).toBe('no-store');const p=await first.json() as {work_items:{id:string;updated_at:string}[];has_more:boolean;next_cursor:string};expect(p.work_items.map(x=>x.id)).toEqual(['packed/a']);expect(p.work_items[0]!.updated_at).toBe('2026-01-02T03:04:05.123456Z');expect(p.has_more).toBe(true);
  const u=workUrl();u.searchParams.set('cursor',p.next_cursor);const last=await fetch(u,{headers});expect(last.status).toBe(200);const end=await last.json() as typeof p;expect(end.work_items.map(x=>x.id)).toEqual(['packed+é']);expect(end.has_more).toBe(false);expect(end.next_cursor).toBeNull();
  expect((await f.owner`SELECT count(*)::int AS n FROM allura.work_receipts WHERE group_id=${f.scope.groupId}`)[0].n).toBe(0);
  await f.owner`INSERT INTO allura.work_entitlements VALUES(${f.scope.groupId},${f.scope.workspaceId},${f.ids.author},'work:write',true)`;
  const createUrl=workUrl();createUrl.searchParams.delete('project_id');createUrl.searchParams.delete('limit');const createBody={group_id:f.scope.groupId,workspace_id:f.scope.workspaceId,project_id:'packed-project',operation_key:'packed-create',title:'Packed creation 🧠'},writeHeaders={...headers,'Content-Type':'application/json',Origin:'https://core.invalid','Sec-Fetch-Site':'same-origin'};
  const create=()=>fetch(createUrl,{method:'POST',headers:writeHeaders,body:JSON.stringify(createBody)}),createdReply=await create();expect(createdReply.status).toBe(201);const createdRaw=await createdReply.text(),created=JSON.parse(createdRaw).work_item;
  const replay=await create();expect(replay.status).toBe(201);expect(await replay.text()).toBe(createdRaw);
  const transitionUrl=new URL(createUrl);transitionUrl.pathname+='/'+created.id+'/transition';const transition=await fetch(transitionUrl,{method:'POST',headers:writeHeaders,body:JSON.stringify({group_id:f.scope.groupId,workspace_id:f.scope.workspaceId,actor_id:f.ids.author,operation_key:'packed-created-ready',expected_updated_at:created.updated_at,to_status:'ready'})});expect(transition.status).toBe(200);const current=await transition.json() as {work_item:unknown};
  const itemUrl=new URL(createUrl);itemUrl.pathname+='/'+created.id;const item=await fetch(itemUrl,{headers});expect(item.status).toBe(200);expect(await item.json()).toEqual({work_item:current.work_item});const after=await create();expect(after.status).toBe(201);expect(await after.text()).toBe(createdRaw);
 }finally{await stop();await writeFile(configPath,originalConfig);}
 const path=join(directory,'dashboard/app.js'),original=await readFile(path);try{await writeFile(path,Buffer.concat([original,Buffer.from('\n/* tampered UI */')]));const denied=await run([process.execPath,'src/core-server.ts','config.json']);expect(denied.exit).toBe(1);expect(denied.stdout).not.toContain('listening');}finally{await writeFile(path,original);}
},60000);
test('packed core leases actual pinned scanner evidence over verified TLS without executing package scripts',async()=>{
 const original=await readFile(join(directory,'config.json'),'utf8'),cert=join(directory,'scanner-cert.pem'),key=join(directory,'scanner-key.pem'),scanRoot=join(directory,'owned-scanner-fixture'),deviceId=randomUUID(),sourceId=randomUUID(),redactionKey=randomBytes(32),marker=join(scanRoot,'SCRIPT-MUST-NOT-RUN');
 expect(Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1'],{stdout:'pipe',stderr:'pipe'}).exitCode).toBe(0);await chmod(key,0o600);
 const config={...JSON.parse(original),tls:{certificateFile:cert,privateKeyFile:key},scanner:{leaseKeyRevision:'packed-lease-1',redactionKeyRevision:'packed-redaction-1'}};environment.ALLURA_BUMBLEBEE_LEASE_KEY=randomBytes(32).toString('base64url');environment.ALLURA_BUMBLEBEE_REDACTION_KEY=redactionKey.toString('base64url');await writeFile(join(directory,'config.json'),JSON.stringify(config));
 try{
  await chmod(key,0o644);expect((await run([process.execPath,'src/core-server.ts','config.json'],environment,5000)).exit).toBe(1);await chmod(key,0o600);await symlink(key,key+'-link');await writeFile(join(directory,'config.json'),JSON.stringify({...config,tls:{...config.tls,privateKeyFile:key+'-link'}}));expect((await run([process.execPath,'src/core-server.ts','config.json'],environment,5000)).exit).toBe(1);await writeFile(join(directory,'config.json'),JSON.stringify(config));
  await start('https:');const tls={ca:await readFile(cert,'utf8'),rejectUnauthorized:true},human=async(path:string,body:unknown)=>{const u=new URL(path,endpoint);u.searchParams.set('group_id',f.scope.groupId);u.searchParams.set('workspace_id',f.scope.workspaceId);return fetch(u,{method:'POST',headers:{'content-type':'application/json',Origin:'https://core.invalid','Sec-Fetch-Site':'same-origin','Cf-Access-Jwt-Assertion':f.jwt('author')},body:JSON.stringify(body),tls});};
  const mapping=await human('/api/bumblebee/roots/fingerprint',{profile:'project',roots:[{path:scanRoot,kind:'project_root'}]});expect(mapping.status).toBe(200);const mapped=await mapping.json() as {keyRevision:string;roots:{digest:string;kind:string}[]};expect(mapped.keyRevision).toBe('packed-redaction-1');expect(JSON.stringify(mapped)).not.toContain(scanRoot);expect(Object.keys(mapped).sort()).toEqual(['keyRevision','roots']);
  const evidenceIds=[scannerEvidenceId],rootDigest=createHmac('sha256',redactionKey).update(JSON.stringify(['bumblebee-redaction-v1',f.scope.groupId,f.scope.workspaceId,'root',scanRoot])).digest('hex'),source={sourceId,endpointId:deviceId,profile:'project',roots:mapped.roots,ecosystems:['npm'],catalogRevisionId:null};expect(mapped.roots).toEqual([{digest:rootDigest,kind:'project_root'}]);
  for(const body of [{profile:'deep',roots:[{path:scanRoot,kind:'project_root'}]},{profile:'project',roots:[{path:scanRoot+'/../private',kind:'project_root'}]},{profile:'project',roots:[{path:'/',kind:'project_root'}]},{profile:'project',roots:[{path:scanRoot,kind:'global_package_root'}]},{profile:'project',roots:Array.from({length:9},()=>({path:scanRoot,kind:'project_root'}))}]){const denied=await human('/api/bumblebee/roots/fingerprint',body);expect(denied.status).toBe(400);expect(await denied.text()).not.toContain(scanRoot);}
  const mappingUrl=new URL('/api/bumblebee/roots/fingerprint',endpoint);mappingUrl.search=new URLSearchParams({group_id:f.scope.groupId,workspace_id:f.scope.workspaceId}).toString();for(const actor of ['org','reviewer'] as const){expect((await fetch(mappingUrl,{method:'POST',headers:{'Cf-Access-Jwt-Assertion':f.jwt(actor),'content-type':'application/json',Origin:'https://core.invalid','Sec-Fetch-Site':'same-origin'},body:JSON.stringify({profile:'project',roots:[{path:scanRoot,kind:'project_root'}]}),tls})).status).toBe(403);}
  expect((await human('/api/bumblebee/source/configure',{source,expectedRevision:0,enabled:true,evidenceIds,rationale:'Owned scanner fixture',operationKey:randomUUID()})).status).toBe(200);const issued=await human('/api/bumblebee/runner/issue',{sourceId,sourceRevision:1,evidenceIds,rationale:'Owned scanner fixture',operationKey:randomUUID()});expect(issued.status).toBe(200);const runner=await issued.json() as {token:string;receipt:{credentialId:string}};
  const leased=await fetch(new URL('/api/bumblebee/lease',endpoint),{method:'POST',headers:{Authorization:`Bearer ${runner.token}`,'content-type':'application/json'},body:JSON.stringify({sourceRevision:1,operationKey:randomUUID()}),tls});expect(leased.status).toBe(200);const lease=await leased.json() as BumblebeeLease;
  await mkdir(join(scanRoot,'node_modules/example-pkg'),{recursive:true});await writeFile(join(scanRoot,'node_modules/example-pkg/package.json'),JSON.stringify({name:'example-pkg',version:'1.2.3',scripts:{install:`touch ${marker}`}}));const binary=await prepareBumblebee();expect(createHash('sha256').update(await readFile(binary)).digest('hex')).toBe(lease.artifactSha256);
  for(let i=0;i<80;i++){const path=join(scanRoot,`node_modules/fixture-${i}`);await mkdir(path);await writeFile(join(path,'package.json'),JSON.stringify({name:`fixture-${i}`,version:'1.2.3'}));}
  const installedScan=(await import(pathToFileURL(join(directory,'src/bumblebee-runner.ts')).href)).runBumblebeeScan as typeof runBumblebeeScan,roots=[{path:scanRoot,digest:rootDigest,kind:'project_root' as const}],scanned=await installedScan({binary,source:lease.source,roots});expect(scanned.length).toBeGreaterThan(65536);expect(scanned.length).toBeLessThanOrEqual(4194304);const wire=parseBumblebeeWire(scanned);expect(wire.some(r=>r.record_type==='package'&&r.normalized_name==='example-pkg'&&r.version==='1.2.3')).toBe(true);expect(wire.at(-1)?.status).toBe('complete');await expect(stat(marker)).rejects.toThrow();
  await symlink(join(directory,'config.json'),join(scanRoot,'foreign-link'));await expect(installedScan({binary,source:lease.source,roots})).rejects.toThrow('bumblebee_scan_failed');await rm(join(scanRoot,'foreign-link'));const preparing=new AbortController(),timer=setTimeout(()=>preparing.abort(),2);try{await expect(installedScan({binary,source:lease.source,roots,signal:preparing.signal})).rejects.toThrow('bumblebee_scan_failed');}finally{clearTimeout(timer);}
  await expect(runBumblebeeScan({binary,source:lease.source,roots:[{...roots[0]!,digest:'a'.repeat(64)}]})).rejects.toThrow('bumblebee_scan_failed');await symlink(scanRoot,scanRoot+'-link');await expect(runBumblebeeScan({binary,source:lease.source,roots:[{...roots[0]!,path:scanRoot+'-link'}]})).rejects.toThrow('bumblebee_scan_failed');const abort=new AbortController();abort.abort();await expect(runBumblebeeScan({binary,source:lease.source,roots,signal:abort.signal})).rejects.toThrow('bumblebee_scan_failed');await writeFile(join(directory,'not-scanner'),'not executable');await expect(runBumblebeeScan({binary:join(directory,'not-scanner'),source:lease.source,roots})).rejects.toThrow('bumblebee_scan_failed');
  const createRun=(await import(pathToFileURL(join(directory,'src/bumblebee-client.ts')).href)).createBumblebeeRun as typeof import('../src/bumblebee-client.ts').createBumblebeeRun;
  const baselineRoot=join(directory,'owned-baseline-fixture'),python=join(baselineRoot,'example_pkg-2.0.dist-info');await mkdir(python,{recursive:true});await writeFile(join(python,'METADATA'),'Metadata-Version: 2.1\nName: example-pkg\nVersion: 2.0\n');
  const baselineMapping=await human('/api/bumblebee/roots/fingerprint',{profile:'baseline',roots:[{path:baselineRoot,kind:'user_package_root'}]});expect(baselineMapping.status).toBe(200);const baselineMapped=await baselineMapping.json() as {roots:{digest:string;kind:'user_package_root'}[]},baseline={sourceId:randomUUID(),endpointId:deviceId,profile:'baseline' as const,roots:baselineMapped.roots,ecosystems:['pypi' as const],catalogRevisionId:null as string|null};
  expect((await human('/api/bumblebee/source/configure',{source:baseline,expectedRevision:0,enabled:true,evidenceIds,rationale:'Owned baseline Python fixture',operationKey:randomUUID()})).status).toBe(200);const catalogRevisionId=randomUUID(),now=Date.now();expect((await human('/api/bumblebee/catalog/approve',{sourceId:baseline.sourceId,revisionId:catalogRevisionId,publisher:'owned-fixture',sourceUrl:'https://advisory.fixture.invalid/catalog',publishedAt:now,fetchedAt:now,expiresAt:now+3600000,entries:[{id:randomUUID(),ecosystem:'pypi',name:'example-pkg',version:'2.0',severity:'high'}],evidenceIds,rationale:'Synthetic exact presence advisory',operationKey:randomUUID()})).status).toBe(200);baseline.catalogRevisionId=catalogRevisionId;
  expect((await human('/api/bumblebee/source/configure',{source:baseline,expectedRevision:1,enabled:true,evidenceIds,rationale:'Bind reviewed fixture catalog',operationKey:randomUUID()})).status).toBe(200);const baselineIssued=await human('/api/bumblebee/runner/issue',{sourceId:baseline.sourceId,sourceRevision:2,evidenceIds,rationale:'Owned baseline Python fixture',operationKey:randomUUID()});expect(baselineIssued.status).toBe(200);const baselineRunner=await baselineIssued.json() as {token:string};
  let proxyMode='drop',uploads=0,leaseCalls=0;const relay=Bun.serve({hostname:'127.0.0.1',port:0,tls:{cert:await readFile(cert),key:await readFile(key)},fetch:async request=>{const path=new URL(request.url).pathname;if(path.endsWith('/lease')){leaseCalls++;if(proxyMode==='redirect'){return new Response(null,{status:307,headers:{Location:new URL(path,endpoint).href}});}if(proxyMode==='oversize'){return new Response(' '.repeat(65537),{headers:{'content-type':'application/json'}});}if(proxyMode==='malformed'){return new Response('private-response-marker',{headers:{'content-type':'application/json'}});}}else{uploads++;}const response=await fetch(new URL(path,endpoint),{method:'POST',headers:request.headers,body:await request.arrayBuffer(),tls});if(path.endsWith('/lease')&&proxyMode==='foreign'){return Response.json({...await response.json() as Record<string,unknown>,groupId:'allura-foreign'});}if(path.endsWith('/ingest')&&proxyMode==='drop'){await response.arrayBuffer();return new Response(null,{status:503});}if(path.endsWith('/ingest')&&proxyMode==='inconsistent'){return Response.json({...await response.json() as Record<string,unknown>,replacedCurrent:false});}return response;}});
  const clientOptions={origin:`https://127.0.0.1:${relay.port}`,scope:f.scope,source:baseline,sourceRevision:2,operationKey:randomUUID(),runnerToken:baselineRunner.token,binary,roots:[{path:baselineRoot,...baselineMapped.roots[0]!}],ca:tls.ca},attempt=createRun(clientOptions);
  try{await expect(attempt.run()).rejects.toThrow('bumblebee_run_unknown');expect(uploads).toBe(1);expect(leaseCalls).toBe(1);await writeFile(join(python,'METADATA'),'Metadata-Version: 2.1\nName: example-pkg\nVersion: 3.0\n');proxyMode='normal';const result=await attempt.submit();expect(result.state).toBe('complete');expect(result.packageCount).toBe(1);expect(result.exposureCount).toBe(1);expect(await attempt.submit()).toEqual(result);expect(uploads).toBe(3);expect(leaseCalls).toBe(1);await expect(attempt.run()).rejects.toThrow('bumblebee_run_invalid');
   for(const mode of ['foreign','oversize','malformed','redirect']){proxyMode=mode;const invalid=createRun({...clientOptions,operationKey:randomUUID()});try{await expect(invalid.run()).rejects.toThrow('bumblebee_run_unknown');expect(uploads).toBe(3);}finally{invalid.close();}}
   for(const origin of ['http://127.0.0.1','https://fixture.invalid/path','https://user:private@fixture.invalid','https://fixture.invalid?secret=private']){expect(()=>createRun({...clientOptions,origin})).toThrow('bumblebee_run_invalid');}
   proxyMode='inconsistent';const inconsistent=createRun({...clientOptions,operationKey:randomUUID()});try{await expect(inconsistent.run()).rejects.toThrow('bumblebee_run_unknown');proxyMode='normal';const reconciled=await inconsistent.submit();expect(reconciled.state).toBe('complete');expect(reconciled.replacedCurrent).toBe(true);expect(reconciled.exposureCount).toBe(0);}finally{inconsistent.close();}
   const closing=createRun({...clientOptions,operationKey:randomUUID()}),pending=closing.run();closing.close();await expect(pending).rejects.toThrow('bumblebee_run_unknown');await expect(closing.submit()).rejects.toThrow('bumblebee_run_invalid');
   const cancelled=createRun({...clientOptions,operationKey:randomUUID()}),controller=new AbortController();controller.abort();const before=leaseCalls;try{await expect(cancelled.run(controller.signal)).rejects.toThrow('bumblebee_run_unknown');expect(leaseCalls).toBe(before);}finally{cancelled.close();}
  }finally{attempt.close();await relay.stop(true);}await expect(attempt.submit()).rejects.toThrow('bumblebee_run_invalid');
  const baselineView=new URL('/api/bumblebee/inventory',endpoint);baselineView.search=new URLSearchParams({group_id:f.scope.groupId,workspace_id:f.scope.workspaceId,id:baseline.sourceId}).toString();const baselineInventory=await (await fetch(baselineView,{headers:{'Cf-Access-Jwt-Assertion':f.jwt('author')},tls})).json() as {current:{packageCount:number};alerts:unknown[]};expect(baselineInventory.current.packageCount).toBe(1);expect(baselineInventory.alerts).toHaveLength(1);expect(JSON.stringify(baselineInventory)).not.toContain(baselineRoot);
  const upload=()=>fetch(new URL('/api/bumblebee/ingest',endpoint),{method:'POST',headers:{Authorization:`Bearer ${lease.ingestToken}`,'content-type':'application/x-ndjson'},body:scanned,tls});const accepted=await upload();expect(accepted.status).toBe(200);const receipt=await accepted.text();expect(JSON.parse(receipt).state).toBe('complete');expect(await (await upload()).text()).toBe(receipt);
  const viewUrl=new URL('/api/bumblebee/inventory',endpoint);viewUrl.search=new URLSearchParams({group_id:f.scope.groupId,workspace_id:f.scope.workspaceId,id:sourceId}).toString();const view=await fetch(viewUrl,{headers:{'Cf-Access-Jwt-Assertion':f.jwt('author')},tls});expect(view.status).toBe(200);const text=await view.text();expect(text).not.toContain(scanRoot);expect(text).not.toContain(marker);expect(text).not.toContain(runner.token);const inventory=JSON.parse(text);expect(inventory.current.leaseId).toBe(lease.leaseId);expect(inventory.current.packageCount).toBe(81);expect(inventory.current.packages).toHaveLength(50);expect(inventory.current.packagesTruncated).toBe(true);
  await stop();await start('https:');viewUrl.host=new URL(endpoint).host;expect((await fetch(viewUrl,{headers:{'Cf-Access-Jwt-Assertion':f.jwt('author')},tls})).status).toBe(200);expect((await human('/api/bumblebee/runner/revoke',{sourceId,credentialId:runner.receipt.credentialId,evidenceIds,rationale:'Fixture complete',operationKey:randomUUID()})).status).toBe(200);expect((await upload()).status).toBe(403);
 }finally{await stop();delete environment.ALLURA_BUMBLEBEE_LEASE_KEY;delete environment.ALLURA_BUMBLEBEE_REDACTION_KEY;await writeFile(join(directory,'config.json'),original);}
},90000);
test('packed core refuses tampered source before database work and never prints injected credentials',async()=>{
 const migration='migrations/033-work-plane-http-run8.sql',migrationPath=join(directory,migration),original=await readFile(migrationPath),manifestPath=join(directory,'release.json'),manifestBytes=await readFile(manifestPath),release=await verifyCoreRelease(directory);
 try{await writeFile(migrationPath,Buffer.concat([original,Buffer.from('\n-- deliberate migration integrity fault\n')]));await expect(verifyCoreRelease(directory)).rejects.toThrow('core_release_integrity');const denied=await run([process.execPath,'src/core-server.ts','config.json']);expect(denied.exit).toBe(1);expect(denied.stdout).not.toContain('listening');}finally{await writeFile(migrationPath,original);}
 expect(await verifyCoreRelease(directory)).toEqual(release);
 const createPath=join(directory,'migrations/035-work-plane-create.sql'),createOriginal=await readFile(createPath);
 try{await writeFile(createPath,Buffer.concat([createOriginal,Buffer.from('\n-- create integrity fault\n')]));await expect(verifyCoreRelease(directory)).rejects.toThrow('core_release_integrity');await rm(createPath);await expect(verifyCoreRelease(directory)).rejects.toThrow('core_release_integrity');}finally{await writeFile(createPath,createOriginal);}
 expect(await verifyCoreRelease(directory)).toEqual(release);
 const listPath=join(directory,'migrations/034-work-plane-list.sql'),listOriginal=await readFile(listPath);
 try{await writeFile(listPath,Buffer.concat([listOriginal,Buffer.from('\n-- list integrity fault\n')]));await expect(verifyCoreRelease(directory)).rejects.toThrow('core_release_integrity');await rm(listPath);await expect(verifyCoreRelease(directory)).rejects.toThrow('core_release_integrity');}finally{await writeFile(listPath,listOriginal);}
 expect(await verifyCoreRelease(directory)).toEqual(release);
 for(const file of ['migrations/033-work-plane-http-run9.sql','migrations/034-work-plane-http-run8.sql','migrations/33-work-plane-http-run8.sql','migrations/033-work-plane-http-run88.sql','migrations/033-work-plane-http-run8.sql.bak','033-work-plane-http-run8.sql']){
  const path=join(directory,file);try{await writeFile(path,original);await writeFile(manifestPath,JSON.stringify({...release,inputs:{...release.inputs,[file]:release.inputs[migration]}}));await expect(verifyCoreRelease(directory)).rejects.toThrow('core_release_integrity');}finally{await writeFile(manifestPath,manifestBytes);await rm(path);}
 }
 expect(await verifyCoreRelease(directory)).toEqual(release);
 const verifier=join(directory,'src/core-startup.ts'),bytes=await readFile(verifier);
 try{
  await rm(verifier);await refusedStartup(f.owner,environment);
  const init=await run([process.execPath,'src/core-init.ts'],environment,10000);
  expect(init.exit).toBe(1);expect(init.stdout).toBe('');
  expect(JSON.parse(init.stderr)).toEqual({outcome:'unavailable',reason:'core_initialization_failed'});
 }finally{await writeFile(verifier,bytes);}
 const path=join(directory,'src/core-api.ts');expect((await stat(path)).isSymbolicLink()).toBe(false);await writeFile(path,(await readFile(path,'utf8'))+'\n// deliberate integrity fault\n');const denied=await run([process.execPath,'src/core-server.ts','config.json']);expect(denied.exit).toBe(1);expect(denied.stdout).not.toContain('listening');expect(denied.stderr).not.toContain(environment.ALLURA_DATABASE_URL!);expect(denied.stderr).not.toContain(environment.ALLURA_CURSOR_KEY!);expect(denied.stderr).not.toContain(environment.ALLURA_STARTUP_PASSWORD!);
});
