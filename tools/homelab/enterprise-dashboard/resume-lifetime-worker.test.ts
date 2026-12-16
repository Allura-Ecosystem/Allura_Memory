import {test,expect} from 'bun:test';
import {createHash,randomUUID} from 'node:crypto';
import {instanceDigest,reviewDigest,type Instance,type Observation,type Observations} from '../src/native-lifetime.ts';
import {ownedInput} from './resume-owned.ts';
import {LocalSecurityAnchor,type AnchorFault} from '../src/local-identity-anchor.ts';
import {identityProfilePreimage,publicDigest,systemLifetimeManifestMatches,tokenDigest} from '../src/local-identity-contract.ts';
import {upgradeLocalWorkspace} from '../src/local-identity-init.ts';
import {LocalIdentityPersistence} from '../src/local-identity-persistence.ts';
import {createLocalIdentityHandler} from '../src/local-identity-api.ts';
import {LocalIdentityService} from '../src/local-identity.ts';
import {LocalMachineService,APPROVED_COVERAGE} from '../src/local-machine.ts';
import {MACHINE_RESOURCE,parseMachineCommand} from '../src/local-machine-contract.ts';
import {readLocalMachineList,readLocalMachineMutation,readLocalMachines,type LocalMachineMutation,verifyMachineGrantMutation} from '../src/local-account-view.ts';
import {readMigrationManifest} from '../src/persistence.ts';
import {localIdentityFixture} from './local-account-browser-fixture.ts';

const system={groupId:'allura-system',workspaceId:'__PINNED_SYSTEM_WORKSPACE__'};
const persistent={...system,label:'Local system',expiresAt:'until-revoked',consent:true,
 approvedSearch:true,ceiling:['memory:capture','memory:read'],operationKey:randomUUID()};
const manifest=()=>readMigrationManifest(true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true);

const historical=[
 '3b8e8a63223ae725be680236bac8b4676d1ef863a9c8ad5b0472bad1f4d27e7b',
 'bd7d3c86bca739a81f59cd168db56948d7e3494c6be81911747d567248b9b0ca',
];
let stage='setup';
async function exercise(){
 const f=await localIdentityFixture(undefined,false,true,true);
 const {owner,config}=f;
 let store:LocalIdentityPersistence|undefined;
 try{
  const ctx={source:'owned-system-lifetime'};
  const ownerLogin='fixtureowner',passphrase=randomUUID();
  await f.service.execute('bootstrap',{setupProof:f.setupProof,loginName:ownerLogin,displayName:'Owner',passphrase},ctx);
  let login=await f.service.execute('login',{loginName:ownerLogin,passphrase},ctx);
  let signed={...ctx,sessionDigest:tokenDigest('session',login.secrets.session!),
   csrfHex:Buffer.from(login.secrets.csrf!,'base64url').toString('hex')};
  const kit=await f.service.execute('kit_issue',{expectedAccountRevision:1,operationKey:randomUUID()},signed);
  await f.service.execute('kit_acknowledge',{kitId:kit.body.kitId,expectedRevision:kit.body.revision},signed);
  const personal=(await f.service.session(signed)).scopes.find(s=>s.kind==='personal')!;
  await f.store.close();
  const migrations=(await manifest()).map(({version,digest})=>({version,digest}));
  for(const n of [40,41,42,43,44,45,46,47,48,49,51,52]){
   await upgradeLocalWorkspace(owner,config,n>=41,n>=42,n>=43,undefined,n>=44,n>=45,n>=46,n>=47,n>=48,n>=49,
    n===49?{installationId:config.installationId,ownerLogin}:undefined,undefined,n>=51,undefined,n>=52);
  }
  const anchor=()=>LocalSecurityAnchor.load(config.securityDirectory);
  const plan={...system,installationId:config.installationId,ownerLogin,label:'System',
   expectedSecurityHead:(await (await anchor()).read()).head};
  await upgradeLocalWorkspace(owner,config,true,true,true,{kind:'create-business',lines:[JSON.stringify(plan)]});
  const open=async(count=53,fault?:AnchorFault)=>LocalIdentityPersistence.start(f.app,await LocalSecurityAnchor.load(config.securityDirectory,fault),{installationId:config.installationId,
   origin:config.origin,profileDigest:config.profileDigest,profilePreimage:identityProfilePreimage(config),migrations:migrations.slice(0,count)});
  store=await open(52);
  let service=new LocalMachineService(store,config);
  const enroll=(patch:Record<string,unknown>)=>service.execute('machine_enroll',{...persistent,operationKey:randomUUID(),...patch},signed);
  const scope={groupId:personal.groupId,workspaceId:personal.workspaceId};
  const ordinary={...scope,expiresAt:new Date(Date.now()+86400000).toISOString()};
  const existing=readLocalMachineMutation(JSON.parse((await enroll(ordinary)).wire),'enroll');
  const proof052=service.proof(existing.machineSecret!);
  const project={groupId:'allura-test-grant',workspaceId:randomUUID()};
  await store.close();
  const grantPlan={...plan,...project,label:'Test grant',expectedSecurityHead:(await (await anchor()).read()).head};
  await upgradeLocalWorkspace(owner,config,true,true,true,{kind:'create-business',lines:[JSON.stringify(grantPlan)]});
  const extraScopes=Array.from({length:19},(_,index)=>({
   groupId:'allura-synthetic-boundary-workspace-density-sample-'+index,workspaceId:randomUUID(),
  }));
  for(const extra of extraScopes){
   const extraPlan={...plan,...extra,label:extra.groupId,expectedSecurityHead:(await (await anchor()).read()).head};
   await upgradeLocalWorkspace(owner,config,true,true,true,{kind:'create-business',lines:[JSON.stringify(extraPlan)]});
  }
  store=await open(52);
  service=new LocalMachineService(store,config);
  await service.execute('machine_grant',{machineId:existing.machineId,expectedGeneration:1,...project,
   consent:true,operationKey:randomUUID(),ceiling:['memory:read'],approvedSearch:true},signed);
  const priorLimit=11;
  const legacy=readLocalMachineMutation(JSON.parse((await service.execute('machine_enroll',
   {...ordinary,consent:true,label:'Timed without search',operationKey:randomUUID(),ceiling:['memory:read']},signed)).wire),'enroll');
  const legacyProof=service.proof(legacy.machineSecret!);
  const legacyIdentity=await service.capabilities(legacyProof,scope);
  await expect(service.approvedSearch(legacyProof,scope,'Synthetic',1)).rejects.toThrow('denied');
  for(let index=2;index<priorLimit-1;index++){await enroll(ordinary);}
  // Leave the eleventh registration committed with only its signed intent on disk.
  stage='pending-anchor';
  await store.close();
  let renames=0;
  store=await open(52,phase=>{
   if(phase==='before-rename'&&++renames===2){throw new Error('Interrupted finalization');}
  });
  service=new LocalMachineService(store,config);
  await expect(enroll(ordinary)).rejects.toThrow('unknown');
  await store.close();
  const pending=await (await anchor()).read();
  expect(pending.pending).not.toBeNull();
  const [head]=await owner`SELECT id AS head,security_sequence::int AS sequence,
   encode(request_digest,'hex') AS "commandDigest" FROM allura.local_identity_receipts
   WHERE id=(SELECT security_head FROM allura.local_installation WHERE singleton)`;
  expect(pending.pending).toEqual(head);
  const pins=migrations.slice(38).map(row=>row.digest);
  const upgrade=(values=pins)=>upgradeLocalWorkspace(owner,config,true,true,true,undefined,true,true,true,true,
   true,true,undefined,undefined,true,undefined,true,migrations[51]!.digest,values);
  // Reject each historical digest before any upgrade or history operation can
  // reconcile the pending intent. Only the exact 052 startup may clear it here.
  for(const digest of historical){
   await expect(upgrade([...pins.slice(0,-1),digest])).rejects.toThrow('conflict');
   await owner`INSERT INTO allura.schema_migrations(version,digest) VALUES(53,${digest})`;
   await expect(upgrade()).rejects.toThrow('conflict');
   expect(await (await anchor()).read()).toEqual(pending);
   for(const kind of ['create-business','import'] as const){
    await expect(upgradeLocalWorkspace(owner,config,true,true,true,{kind,lines:[JSON.stringify(plan)]})).rejects.toThrow('conflict');
    expect(await (await anchor()).read()).toEqual(pending);
   }
   expect((await owner`SELECT digest FROM allura.schema_migrations WHERE version=53`)[0].digest).toBe(digest);
   expect((await owner`SELECT to_regclass('allura.local_machine_policy') IS NULL AS absent`)[0].absent).toBe(true);
   await owner`DELETE FROM allura.schema_migrations WHERE version=53 AND digest=${digest}`;
  }
  store=await open(52);
  service=new LocalMachineService(store,config);
  expect((await (await anchor()).read()).pending).toBeNull();
  const originalRows=readLocalMachines(await service.list(signed),true);
  expect(originalRows).toHaveLength(priorLimit);
  const originalGrant=await service.capabilities(proof052,project);
  expect(originalGrant.ceiling).toEqual(['memory:read']);
  await expect(enroll(ordinary)).rejects.toThrow('limited');
  await store.close();
  stage='ordered-history';
  const originalHead=await (await anchor()).read();
  const evidence=async()=>(await owner`SELECT
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY security_sequence) FROM allura.local_identity_receipts r) AS receipts,
    (SELECT jsonb_agg(to_jsonb(b) ORDER BY device_id) FROM allura.local_machine_bindings b) AS bindings,
    (SELECT jsonb_agg(to_jsonb(g) ORDER BY receipt_id) FROM allura.local_machine_workspace_grants g) AS grants`)[0];
  const prior=await evidence();
  expect(prior.bindings.length).toBe(11);
  expect(prior.grants.length).toBe(1);
  expect(systemLifetimeManifestMatches(migrations,migrations)).toBe(true);
  for(const index of [0,37,38,51,52]){
   const wrong=migrations.map((row,n)=>n===index?{...row,digest:'0'.repeat(64)}:row);
   expect(systemLifetimeManifestMatches(wrong,wrong)).toBe(false);
  }
  expect(systemLifetimeManifestMatches(migrations.slice().reverse(),migrations)).toBe(false);
  for(const bad of [pins.slice(1),pins.slice().reverse(),[...pins.slice(0,-1),'0'.repeat(64)]]){
   await expect(upgrade(bad)).rejects.toThrow('conflict');
  }
  await owner`DELETE FROM allura.schema_migrations WHERE version=27`;
  await expect(upgrade()).rejects.toThrow('conflict');
  await owner`INSERT INTO allura.schema_migrations(version,digest) VALUES(27,${migrations[26]!.digest})`;
  await owner`UPDATE allura.schema_migrations SET digest=repeat('0',64) WHERE version=1`;
  await expect(upgrade()).rejects.toThrow('conflict');
  await owner`UPDATE allura.schema_migrations SET digest=${migrations[0]!.digest} WHERE version=1`;
  expect(await evidence()).toEqual(prior);
  stage='upgrade';
  await upgrade();
  const state=async()=>owner`SELECT version,digest,xmin::text AS revision FROM allura.schema_migrations ORDER BY version`;
  const applied=await state();
  expect(applied).toHaveLength(53);
  await upgrade();
  expect(await state()).toEqual(applied);
  expect(await evidence()).toEqual(prior);
  store=await open();
  service=new LocalMachineService(store,config);
  expect(await (await anchor()).read()).toEqual(originalHead);
  const list=async()=>readLocalMachineList(await service.list(signed),true,true);
  const upgraded=await list();
  expect(upgraded.installerEligible).toBe(true);
  expect(upgraded.rows.every(row=>row.occupiesSlot)).toBe(true);
  expect(upgraded.rows.map(row=>{
   const copy={...row};delete copy.occupiesSlot;return copy;
  })).toEqual(originalRows);
  expect(upgraded.capacity).toEqual({occupied:priorLimit,allowed:25,full:false});
  expect(await owner`SELECT rolname FROM pg_roles WHERE rolname IN ('allura_app','allura_identity_app') AND
   (has_any_column_privilege(oid,'allura.local_machine_policy','INSERT,UPDATE')
    OR has_table_privilege(oid,'allura.local_machine_policy','DELETE,TRUNCATE')
    OR has_function_privilege(oid,'allura.local_machine_capacity_v1(allura.local_installation,allura.local_sessions)','EXECUTE'))`).toHaveLength(0);
  await expect(enroll({...ordinary,ownerDeviceLimit:25})).rejects.toThrow('invalid');
  stage='confirmation';
  expect(await service.capabilities(proof052,project)).toEqual(originalGrant);
  const installation=config.installationId;
  const ownerAccount=(await store.snapshot(ownerLogin))!.accountId;
  const client=():Instance=>({installation,ownerAccount,physicalDevice:randomUUID(),application:randomUUID(),instance:randomUUID()});
  const a=client(),b={...client(),physicalDevice:a.physicalDevice},c=client();
  const peer='172.30.87.1',origin=config.origin;
  const observations:Observations={peer,requests:new WeakMap()};
  const handler=(pins?:string,source=peer,issuer:Observations|undefined=observations)=>
   createLocalIdentityHandler(new LocalIdentityService(store!),config,()=>source,Date.now,service,undefined,pins,issuer);
  let direct=handler();
  type Body=Record<string,unknown>;
  const confirm=(app:Instance,fields:Body,session=signed.sessionDigest):Observation=>({
    ...app,kind:'confirmation',observedAt:Date.now(),reviewed:reviewDigest(app,session,fields)});
  const post=(action:string,fields:Body,candidates:Observation[]=[],extra:Record<string,string>={},listener=direct)=>{
   const request=new Request(origin+'/auth/local/machines/'+action,{method:'POST',headers:{
    Origin:origin,'Sec-Fetch-Site':'same-origin','Content-Type':'application/json',
    'X-Allura-CSRF':login.secrets.csrf!,Cookie:'__Host-allura_session='+login.secrets.session!,...extra},
    body:JSON.stringify({contract:'allura-local-identity-v1',...fields})});
   if(candidates.length){observations.requests.set(request,candidates);}
   return listener(request);
  };
  const valid=confirm(a,persistent);
  for(const invalid of [[],[valid,valid],[{...valid,observedAt:Date.now()-20000}],
   [{...valid,observedAt:Date.now()+20000}],[{...valid,instance:randomUUID()}],
   [confirm({...a,installation:randomUUID()},persistent)],[confirm({...a,ownerAccount:randomUUID()},persistent)],
   [confirm(a,persistent,randomUUID())]]){
   expect((await post('enroll',persistent,invalid)).status).toBe(403);
  }
  for(const changes of [{label:'Other'},{...scope},{expiresAt:ordinary.expiresAt},{ceiling:['memory:read']},{approvedSearch:undefined},{operationKey:randomUUID()}]){
   expect((await post('enroll',{...persistent,...changes},[confirm(a,persistent)])).status).toBe(403);
  }
  for(const changes of [{instanceDigest:instanceDigest(a)},{ownerAccount},{projectClient:'codex-dell'},
    {consent:false},{workspaceId:randomUUID()},{groupId:scope.groupId}]){
   expect((await post('enroll',{...persistent,...changes},[confirm(a,persistent)])).status).toBe(400);
  }
  expect((await post('enroll',persistent,[valid],{Via:'proxy'})).status).toBe(403);
  expect((await post('enroll',persistent,[valid],{},handler(undefined,'127.0.0.2'))).status).toBe(403);
  expect((await post('enroll',persistent,[valid],{'X-Allura-CSRF':randomUUID()})).status).toBe(400);
  expect(()=>parseMachineCommand('machine_enroll',{contract:'allura-local-identity-v1',...persistent},true)).toThrow();
  await expect(enroll({expiresAt:new Date(Date.now()+31*86400000).toISOString()})).rejects.toThrow('invalid');
  expect((await list()).capacity?.occupied).toBe(11);

  stage='enroll';
  async function issue(app:Instance,fields:Body,reviewed=fields){
   const response=await post('enroll',fields,[confirm(app,reviewed)]);
   expect(response.status).toBe(201);
   const digest=instanceDigest(app);
   const device=readLocalMachineMutation(await response.json(),'enroll',undefined,'until-revoked',digest);
   const [row]=await owner`SELECT encode(request_digest,'hex') AS digest,group_id,workspace_id,public_result
    FROM allura.local_identity_receipts WHERE operation_key=${fields.operationKey}::uuid AND command='machine_enroll'`;
   const decision=parseMachineCommand('machine_enroll',{contract:'allura-local-identity-v1',...reviewed},true,true);
   expect(decision.ceiling).toEqual(device.ceiling);
   expect(device.approvedSearch).toBe(decision.approvedSearch===true);
   const expected={...fields,instanceDigest:digest,installation,ownerAccount};
   expect(row.digest).toBe(publicDigest('machine_enroll',Object.entries(expected).sort(([x],[y])=>x.localeCompare(y))));
   expect([row.group_id,row.workspace_id]).toEqual([fields.groupId,fields.workspaceId]);
   expect(row.public_result).toMatchObject({instanceDigest:digest,machineId:device.machineId,
     ceiling:fields.ceiling,approvedSearch:fields.approvedSearch===true,expiresAt:'until-revoked'});
   expect(Object.hasOwn(row.public_result,'machineSecret')).toBe(false);
   return device;
  }
  const first=await issue(a,persistent,{...persistent,label:'  Local system  ',ceiling:['memory:read','memory:capture']});
  const replay=await post('enroll',persistent,[confirm(a,persistent)]);
  expect(replay.status).toBe(201);
  const same=readLocalMachineMutation(await replay.json(),'enroll',undefined,'until-revoked',instanceDigest(a));
  expect(same.machineId).toBe(first.machineId);
  expect(same.secretUnavailable).toBe(true);
  expect(same.machineSecret).toBeUndefined();
  for(const fields of [{...persistent,label:'Changed'},{...persistent,operationKey:randomUUID()}]){
   expect((await post('enroll',fields,[confirm(a,fields)])).status).toBe(409);
  }
  expect((await post('enroll',persistent,[confirm(b,persistent)])).status).toBe(409);
  const {approvedSearch,...noSearch}=persistent;
  expect(approvedSearch).toBe(true);
  const secondDecision={...noSearch,operationKey:randomUUID(),ceiling:['memory:read']};
  const second=await issue(b,secondDecision);
  let third=await issue(c,{...persistent,...scope,operationKey:randomUUID()});
  expect(new Set([first.machineSecret,second.machineSecret,third.machineSecret]).size).toBe(3);
  expect((await list()).capacity?.occupied).toBe(14);
  const byId=async(device:LocalMachineMutation)=>(await list()).rows.find(row=>row.machineId===device.machineId)!;
  expect((await byId(first)).instanceDigest).toBe(instanceDigest(a));
  expect((await byId(second)).instanceDigest).toBe(instanceDigest(b));
  const pin=(device:LocalMachineMutation)=>device.machineId+':'+createHash('sha256').update('Bearer '+device.machineSecret!).digest('hex');
  const use=(app:Instance,device:LocalMachineMutation):Observation=>({...app,kind:'use',observedAt:Date.now(),
    machineId:device.machineId,generation:device.generation});
  type Scope=typeof system;
  async function request(listener:typeof direct,device:LocalMachineMutation,target:Scope,proofs:Observation[],
    tool?:Body,extra:Record<string,string>={},method='tools/call'){
   const path=tool?'/mcp':'/api/local-machine/capabilities';
   const req=new Request(origin+path+'?group_id='+target.groupId+'&workspace_id='+target.workspaceId,{
    headers:{Authorization:'Bearer '+device.machineSecret!,'X-Allura-Consumer-Contract':'allura-consumer-v2',
     'Content-Type':'application/json',Accept:'application/json, text/event-stream',...extra},
    ...(tool?{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:tool})}:{})});
   if(proofs.length){observations.requests.set(req,proofs);}
   return listener(req);
  }
  stage='proof';
  const read=(device:LocalMachineMutation,target:Scope,app:Instance,listener=direct)=>
   request(listener,device,target,[use(app,device)]);
  expect((await read(first,system,a)).status).toBe(200);
  expect((await read(second,system,b)).status).toBe(200);
  expect((await read(third,scope,c)).status).toBe(403);
  // One application can be persistent without being a dedicated Codex device.
  const ordinaryPin={machineId:third.machineId,digest:pin(third).split(':')[1]!};
  const restricted=(projectPins:NonNullable<Observations['projectPins']>,dedicated?:string)=>
   handler(dedicated,peer,{...observations,projectPins});
  const regular=restricted([ordinaryPin]);
  expect((await read(third,scope,c,regular)).status).toBe(200);
  expect((await read(third,project,c,regular)).status).toBe(401);
  expect((await read(third,system,c,regular)).status).toBe(401);
  expect((await read(third,scope,b,regular)).status).toBe(401);
  expect((await request(regular,third,scope,[])).status).toBe(401);
  expect((await read(third,scope,c,restricted([{...ordinaryPin,machineId:randomUUID()}]))).status).toBe(403);
  expect((await read(third,scope,c,restricted([{...ordinaryPin,digest:'0'.repeat(64)}]))).status).toBe(403);
  for(const rows of [[ordinaryPin,ordinaryPin],[ordinaryPin,{...ordinaryPin,machineId:randomUUID()}],
   [ordinaryPin,{...ordinaryPin,digest:'0'.repeat(64)}],[{...ordinaryPin,digest:'invalid'}],
   [{...ordinaryPin,machineId:'invalid'}]]){
   expect(()=>restricted(rows)).toThrow();
  }
  expect(()=>restricted([ordinaryPin],pin(third))).toThrow();
  expect(()=>restricted([{...ordinaryPin,machineId:randomUUID()}],pin(third))).toThrow();
  expect(()=>restricted([{...ordinaryPin,digest:'0'.repeat(64)}],pin(third))).toThrow();
  direct=handler(pin(third));
  expect((await read(third,scope,c)).status).toBe(200);
  expect((await read(third,system,c)).status).toBe(401);
  expect((await read(first,scope,a)).status).toBe(401);
  expect((await read(third,project,c)).status).toBe(401);
  await expect(service.capabilities(service.proof(first.machineSecret!),system)).rejects.toThrow('unauthorized');
  const good=use(a,first);
  for(const invalid of [[],[good,good],[use(b,first)],[use(a,second)],[use({...a,ownerAccount:randomUUID()},first)],
   [use({...a,physicalDevice:randomUUID()},first)],[use({...a,application:randomUUID()},first)],
   [use({...a,installation:randomUUID()},first)],[{...good,observedAt:Date.now()-20000}]]){
   expect([401,403]).toContain((await request(direct,first,system,invalid)).status);
  }
  expect((await request(direct,first,system,[good],undefined,{'X-Forwarded-For':peer})).status).toBe(401);
  expect((await request(handler(pin(third),'127.0.0.2'),third,scope,[use(c,third)])).status).toBe(401);
  const grant={...project,machineId:third.machineId,consent:true,operationKey:randomUUID(),expectedGeneration:1,ceiling:['memory:read']};
  for(const changes of [system,{machineId:first.machineId}]){
   expect((await post('workspace/grant',{...grant,...changes})).status).toBe(403);
  }
  const added=await post('workspace/grant',grant);
  expect(added.status).toBe(200);
  verifyMachineGrantMutation(await added.json(),'grant',third,project);
  expect((await read(third,scope,c)).status).toBe(401);
  third={...third,generation:2};
  expect((await read(third,project,c)).status).toBe(200);
  expect((await list()).capacity?.occupied).toBe(14);
  expect((await byId(third)).grants).toEqual([{...project,approvedSearch:false,ceiling:['memory:read']}]);
  stage='discovery';
  async function discover(device:LocalMachineMutation,target:Scope,app:Instance|undefined,method:string){
   const res=await request(direct,device,target,app?[use(app,device)]:[],
    method==='resources/read'?{uri:MACHINE_RESOURCE}:{},{},method);
   expect(res.status).toBe(200);
   return (await res.json() as {result:{contents:{text:string}[];tools:{name:string}[];resources:{uri:string}[]}}).result;
  }
  const identityText=async(device:LocalMachineMutation,target:Scope,app?:Instance)=>
   (await discover(device,target,app,'resources/read')).contents[0]!.text;
  expect(await identityText(legacy,scope)).toBe(JSON.stringify(legacyIdentity));
  await expect(service.approvedSearch(legacyProof,scope,'Synthetic',1)).rejects.toThrow('denied');
  expect(await identityText(existing,project)).toBe(JSON.stringify(originalGrant));
  for(const [device,target,app,searchAllowed] of [
   [first,system,a,true],[second,system,b,false],[third,scope,c,true],[third,project,c,false]
  ] as const){
   const tools=(await discover(device,target,app,'tools/list')).tools.map(tool=>tool.name);
   expect(tools.includes('memory_search')).toBe(searchAllowed);
   expect(tools.includes('memory_get')).toBe(true);
   const resources=(await discover(device,target,app,'resources/list')).resources;
   expect(resources.some(item=>item.uri===APPROVED_COVERAGE)).toBe(searchAllowed);
   const identity=JSON.parse(await identityText(device,target,app));
   expect(identity.approvedSearch).toBe(searchAllowed);
   expect(identity.supportedMemoryTools).toEqual(tools);
  }
  stage='time-control';
  const [control]=await owner`SELECT allura.local_iso_v1(clock_timestamp()+interval '5 seconds') AS deadline`;
  const timed=readLocalMachineMutation(JSON.parse((await enroll({...ordinary,expiresAt:control.deadline})).wire),'enroll');
  const timedProof=service.proof(timed.machineSecret!);
  expect((await service.capabilities(timedProof,scope)).machineId).toBe(timed.machineId);
  const previous=new LocalIdentityService(store);
  await previous.execute('logout',{},signed);
  await expect(previous.session(signed)).rejects.toThrow();
  await store.close();
  const expired=async()=>(await owner`SELECT expires_at<=clock_timestamp() AS expired
   FROM allura.machine_credentials WHERE principal_id=${timed.machineId}::uuid AND NOT revoked`)[0].expired;
  const stop=performance.now()+8000;
  while(performance.now()<stop&&!await expired()){await Bun.sleep(100);}
  expect(performance.now()).toBeLessThan(stop);
  expect(await expired()).toBe(true);
  stage='reconstruct';
  store=await open();
  service=new LocalMachineService(store,config);
  direct=handler(pin(third));
  const horizon=async(device:LocalMachineMutation)=>(await owner`SELECT expires_at>clock_timestamp()+interval '32 days'
    AS beyond,expires_at='infinity'::timestamptz AS perpetual FROM allura.machine_credentials
    WHERE principal_id=${device.machineId}::uuid AND NOT revoked`)[0];
  for(const device of [first,second,third]){expect(await horizon(device)).toEqual({beyond:true,perpetual:true});}
  expect(await horizon(timed)).toEqual({beyond:false,perpetual:false});
  await expect(service.capabilities(timedProof,scope)).rejects.toThrow('unauthorized');
  await expect(service.list(signed)).rejects.toThrow();
  expect((await read(first,system,a)).status).toBe(200);
  expect((await read(second,system,b)).status).toBe(200);
  expect((await read(third,scope,c)).status).toBe(200);
  expect(await service.capabilities(proof052,project)).toEqual(originalGrant);
  stage='memory';
  async function call(app:Instance,device:LocalMachineMutation,target:Scope,name:string,args:Body){
   const res=await request(direct,device,target,[use(app,device)],{name,arguments:args});
   expect(res.status).toBe(200);
   return (await res.json() as {result:{isError?:boolean;structuredContent?:{data:{pending:{id:string;state:string};items:unknown[]}}}}).result;
  }
  const save={content:'Synthetic persistent capture',idempotency_key:'synthetic-native-v1'};
  const result=await call(a,first,system,'memory_add',save);
  expect(result.structuredContent?.data.pending.state).toBe('pending');
  const id=result.structuredContent!.data.pending.id;
  expect((await call(a,first,system,'memory_get',{kind:'pending',id})).structuredContent?.data.pending.id).toBe(id);
  const search={query:'Synthetic',limit:1};
  expect((await call(a,first,system,'memory_search',search)).structuredContent?.data.items).toEqual([]);
  expect((await call(b,second,system,'memory_search',search)).isError).toBe(true);
  expect((await call(b,second,system,'memory_add',save)).isError).toBe(true);
  expect((await call(c,third,scope,'memory_search',search)).structuredContent?.data.items).toEqual([]);
  expect((await call(c,third,project,'memory_search',search)).isError).toBe(true);
  expect((await call(c,third,project,'memory_add',save)).isError).toBe(true);
  stage='capacity';
  const reauth=new LocalIdentityService(store);
  login=await reauth.execute('login',{loginName:ownerLogin,passphrase},ctx);
  signed={...ctx,sessionDigest:tokenDigest('session',login.secrets.session!),
   csrfHex:Buffer.from(login.secrets.csrf!,'base64url').toString('hex')};
  expect(await byId(timed)).toMatchObject({status:'expired',occupiesSlot:true});
  for(let n=15;n<24;n++){await enroll(ordinary);}
  const attempts=await Promise.allSettled([enroll(ordinary),enroll(ordinary)]);
  expect(attempts.filter(item=>item.status==='fulfilled')).toHaveLength(1);
  expect(attempts.find(item=>item.status==='rejected')?.reason.message).toBe('limited');
  const full={occupied:25,allowed:25,full:true};
  expect((await list()).capacity).toEqual(full);
  await expect(enroll(ordinary)).rejects.toThrow('limited');
  stage='rotation';
  const rotate={machineId:first.machineId,expectedGeneration:1,operationKey:randomUUID(),consent:true};
  expect((await post('rotate',rotate,[],{Via:'proxy'})).status).toBe(403);
  const changed=await post('rotate',rotate);
  expect(changed.status).toBe(200);
  const rotated=readLocalMachineMutation(await changed.json(),'rotate',first);
  expect(rotated.generation).toBe(2);
  expect((await read(first,system,a)).status).toBe(401);
  expect((await request(direct,rotated,system,[use(a,first)])).status).toBe(401);
  expect((await read(rotated,system,a)).status).toBe(200);
  expect((await read(second,system,b)).status).toBe(200);
  expect((await list()).capacity).toEqual(full);
  expect((await post('revoke',{machineId:second.machineId,operationKey:randomUUID()})).status).toBe(200);
  expect((await read(second,system,b)).status).toBe(401);
  expect((await read(rotated,system,a)).status).toBe(200);
  expect((await read(third,project,c)).status).toBe(200);
  expect(await service.capabilities(proof052,project)).toEqual(originalGrant);
  expect((await list()).capacity).toEqual({occupied:24,allowed:25,full:false});
  const retry={...secondDecision,operationKey:randomUUID()};
  expect((await post('enroll',retry,[confirm(b,retry)])).status).toBe(409);
  expect((await list()).capacity).toEqual({occupied:24,allowed:25,full:false});
  await enroll(ordinary);
  await expect(enroll(ordinary)).rejects.toThrow('limited');
  const history=await list();
  expect(history.capacity).toEqual(full);
  expect(history.rows).toHaveLength(26);
  expect(await byId(second)).toMatchObject({status:'revoked',occupiesSlot:false});
  stage='ordinary';
  // Another authenticated account on this installation gets no owner allowance.
  const identity=new LocalIdentityService(store);
  const home=(await identity.session(signed)).scopes.find(s=>s.kind==='home')!;
  const issued=await identity.execute('invitation_issue',{groupId:home.groupId,workspaceId:home.workspaceId,
   recipientLabel:'Member',capabilities:['memory:read'],expectedGrantRevision:0,operationKey:randomUUID()},signed);
  const invitationProof=issued.secrets.invitation!;
  const preview=(await identity.execute('invitation_preview',{invitationProof},ctx)).body;
  const member={loginName:'fixturemember',passphrase:randomUUID()};
  await identity.execute('invitation_consent',{...member,displayName:'Member',choice:'accept',invitationProof,
   reviewedInvitationId:preview.invitationId,reviewedProposalRevision:preview.proposalRevision,
   reviewedProposalDigest:preview.proposalDigest,reviewedProposalFormat:preview.proposalFormat},ctx);
  await identity.execute('invitation_confirm',{invitationId:preview.invitationId,expectedRevision:2,operationKey:randomUUID()},signed);
  const memberLogin=await identity.execute('login',member,ctx);
  const memberSession={...ctx,sessionDigest:tokenDigest('session',memberLogin.secrets.session!),
   csrfHex:Buffer.from(memberLogin.secrets.csrf!,'base64url').toString('hex')};
  const memberKit=await identity.execute('kit_issue',{expectedAccountRevision:(await identity.session(memberSession)).accountRevision,
   operationKey:randomUUID()},memberSession);
  await identity.execute('kit_acknowledge',{kitId:memberKit.body.kitId,expectedRevision:memberKit.body.revision},memberSession);
  const memberEnroll=()=>service.execute('machine_enroll',{...ordinary,groupId:home.groupId,workspaceId:home.workspaceId,
   label:'Member device',ceiling:['memory:read'],consent:true,operationKey:randomUUID()},memberSession);
  const memberAccount=(await store.snapshot(member.loginName))!.accountId;
  const candidate={...client(),ownerAccount:memberAccount};
  await expect(service.execute('machine_enroll',{...persistent,operationKey:randomUUID(),groupId:home.groupId,
    workspaceId:home.workspaceId,ceiling:['memory:read'],instanceDigest:instanceDigest(candidate),
    observedAt:Date.now(),ownerAccount:memberAccount,installation},memberSession)).rejects.toThrow('denied');
  for(let n=0;n<8;n++){await memberEnroll();}
  await expect(memberEnroll()).rejects.toThrow('limited');
  expect(readLocalMachineList(await service.list(memberSession),true,true).capacity).toEqual({occupied:8,allowed:8,full:true});
  expect((await list()).capacity).toEqual(history.capacity);
  expect(Object.hasOwn(await service.list(memberSession),'installerEligible')).toBe(false);

  const rawList=async()=>(await f.app`SELECT result,octet_length(result::text) AS spaced FROM
   allura.local_machine_read_v1('machines',${{sessionDigest:signed.sessionDigest}}::jsonb,'{}'::jsonb) AS raw(result)`)[0];
  stage='quota';
  const ordinaryHandler=handler(pin(third));
  const ordinaryProject=restricted([ordinaryPin]);
  for(let n=0;n<61;n++){
   expect((await request(ordinaryHandler,existing,scope,[])).status).toBe(n<60?200:429);
   expect((await read(third,scope,c,ordinaryProject)).status).toBe(n<60?200:429);
   expect((await read(third,scope,c,ordinaryHandler)).status).toBe(200);
  }
  expect((await read(second,system,b,ordinaryHandler)).status).toBe(401);
  for(let n=0;n<11;n++){
   const req=new Request(origin+'/auth/local/login',{method:'POST',headers:{Origin:origin,
    'Content-Type':'application/json','Sec-Fetch-Site':'same-origin'},body:'{}'});
   const response=await ordinaryHandler(req);
   if(n<10){expect(response.status).not.toBe(429);}else{expect(response.status).toBe(429);}
  }

  stage='dense';
  const targets=history.rows.filter(row=>!row.instanceDigest&&row.status==='current');
  // 22 valid timed registrations × 19 native grants. The grant bytes alone
  // exceed the response limit, independently of native timestamp formatting.
  expect(targets).toHaveLength(22);
  for(const device of targets){
   let generation=device.generation;
   for(const extra of extraScopes){
    await service.execute('machine_grant',{machineId:device.machineId,expectedGeneration:generation++,
     ...extra,consent:true,operationKey:randomUUID(),ceiling:['memory:read'],approvedSearch:true},signed);
   }
  }
  expect(Buffer.byteLength(JSON.stringify((await rawList()).result))).toBeGreaterThan(65536);
  const dense=await service.list(signed);
  expect(Buffer.byteLength(JSON.stringify(dense))).toBeLessThanOrEqual(65536);
  const summary=readLocalMachineList(dense,true,true);
  expect(summary.grantDetails).toBe('omitted-size');
  expect(summary.installerEligible).toBe(true);
  expect(summary.rows.map(r=>r.machineId)).toEqual(history.rows.map(r=>r.machineId));
  expect(summary.capacity).toEqual(history.capacity);
  for(const device of summary.rows){
   expect(device.grants).toBeUndefined();
   const previous=history.rows.find(r=>r.machineId===device.machineId)!;
   expect(device.grantCount).toBe(previous.grants!.length+(targets.includes(previous)?extraScopes.length:0));
  }
  stage='late-delivery';
  const timedGrant={...originalGrant,generation:Number(originalGrant.generation)+extraScopes.length};
  expect(await service.capabilities(proof052,project)).toEqual(timedGrant);
  // Stop after the real read has returned and released its database lock.
  // Revocation must win before the handler hands the buffered result back.
  let ready!:()=>void,release!:()=>void;
  const observed=new Promise<void>(resolve=>{ready=resolve;});
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const originalRead=service.pendingRead.bind(service);
  service.pendingRead=async(...args)=>{
   const value=await originalRead(...args);
   expect(value.pending).toMatchObject({id,state:'pending'});
   ready();
   await gate;
   return value;
  };
  const delayed=request(direct,rotated,system,[use(a,rotated)],{name:'memory_get',arguments:{kind:'pending',id}});
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   await Promise.race([observed,delayed.then(()=>{throw new Error('Unexpected delivery');}),
    new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Pending read timeout')),5000);})]);
   expect((await post('revoke',{machineId:rotated.machineId,operationKey:randomUUID()})).status).toBe(200);
  }finally{
   clearTimeout(timer);
   service.pendingRead=originalRead;
   release();
  }
  const withheld=await delayed;
  expect(withheld.status).toBe(401);
  expect(await withheld.json()).toEqual({contract:'allura-local-machine-v1',outcome:'unauthorized'});
  expect((await read(third,project,c)).status).toBe(200);
  expect(await service.capabilities(proof052,project)).toEqual(timedGrant);
 }finally{try{await store?.close();}finally{await f.close();}}
}

test('isolated populated native lifetime transition',async()=>{
 const url=await ownedInput();
 process.env.ALLURA_DISPOSABLE_DB='owned-test-container';
 process.env.ALLURA_DISPOSABLE_DB_URL=url;
 try{await exercise();}
 catch(error){
  const line=error instanceof Error?error.stack?.match(/resume-lifetime-worker\.test\.ts:(\d+):/)?.[1]:undefined;
  const code=(error as {code?:unknown})?.code;
  const detail=typeof code==='string'&&/^[0-9A-Z]{5}$/.test(code)?'-'+code:'';
  console.error('safe-stage: '+stage+(line?'-'+line:'')+detail);
  throw new Error('Native lifetime journey failed');
 }
},120_000);
