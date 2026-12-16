// Disposable 053 app. Only the parent owns the database fixture, setup role
// and lifecycle read authority. Each visit starts an independent app process.
import {SQL} from 'bun';
import {test,expect} from 'bun:test';
import {randomUUID,createHash} from 'node:crypto';
import {existsSync,mkdirSync,cpSync} from 'node:fs';
import {join} from 'node:path';
import {LocalIdentityService} from '../src/local-identity.ts';
import {LocalMachineService} from '../src/local-machine.ts';
import {createLocalIdentityHandler} from '../src/local-identity-api.ts';
import {tokenDigest,identityProfileDigest,type LocalIdentityConfig} from '../src/local-identity-contract.ts';
import type {LocalIdentityPersistence} from '../src/local-identity-persistence.ts';
import {offlineIdentityWitness,startPermanentApplication,startPermanentListener,type PermanentHost} from '../src/core-server.ts';
import {reviewDigest,observeMachine,type Instance,type Observations} from '../src/native-lifetime.ts';
import {readLocalSession} from '../src/local-account-view.ts';
import {IdentityBrowserClient,localIdentityFixture} from './local-account-browser-fixture.ts';
import {ownedInput} from './resume-owned.ts';
import {upgradeFixture} from './resume-upgrade.ts';
import {provision,provisionAuto} from './resume-journal-fixture.ts';
import {reviewFixture} from './resume-review-fixture.ts';
import {recoveryFixture} from './permanent-pair.ts';
import {connectInBrowser,fixtureTls} from './permanent-browser.ts';
import {privateClient} from './resume-client-fixture.ts';
import {enableAuto} from './resume-auto.ts';
import {appsPath,validateApps,type AppSummary,type AppRequest,type ResumeScope} from './resume-contract.ts';
import {clientPartition,type ClientProvision,type VerifiedClient} from './client-consent.ts';
import {openSelection,openSelectedEvidence,initializeSelection,sourceBinding,verifyEvidenceHistory,
 type SelectionPoint,type FirstPartySource,type Folder,type CompletedAudit} from '../src/resume.ts';
import type {Grant,NativeEvidence} from './resume.ts';
import type {Lifecycle} from './resume-client.ts';

const peer='172.30.87.1';
const loginName='fixtureowner';
const system={groupId:'allura-system',workspaceId:'__PINNED_SYSTEM_WORKSPACE__'};
type Setup={
 config:LocalIdentityConfig;scope:ResumeScope;accountRevision:number;instance:Instance;principal:string;
 device:{id:string;secret:string};key:string;writer:string;reader:string;consent:{url:string;key:string};
};
type Receipt={id:string;receipt:string;native:string};
type HomeVisit={kind:'home';id:string;port:number;decidedAt:string;withdrawn:boolean};
type Catalog={directory:string;authority:string;floor:SelectionPoint;binding?:string;auditDigest:string};
function auditDigest(audit:CompletedAudit){return createHash('sha256').update(JSON.stringify(audit)).digest('hex');}
type Visit=Setup&{catalog:Catalog;content?:string;answerHash:string;phase:'save'|'read'|'revoke'|'after';receipt?:Receipt;password?:string};
let stage='init';
function decisionHash(source:{decision:string;why:string;sourceId:string;version:number}){
 return createHash('sha256').update(JSON.stringify([source.sourceId,source.version,source.decision,source.why])).digest('hex');
}
function enabledFolder({scope,config,instance}:Setup):Folder{
 return {...scope,installationId:config.installationId,folder:'archives',system:'test',category:'routine',policyRevision:1,
   audienceRevision:1,consentRevision:1,readers:[instance.ownerAccount],enabled:true,consent:true};
}
function autoPolicy():Grant['policy']{return {revision:1,requested:'Auto',enabled:true,rule:{above:0.72}};}
function options(data:Setup,catalog:Catalog){
 const {config,device,instance,scope,accountRevision}=data;
 const partition={...scope,installationId:config.installationId},owner=instance.ownerAccount;
 const policy=autoPolicy();
 const evidence=openSelectedEvidence(catalog,enabledFolder(data),catalog.floor,{
  folder:()=>enabledFolder(data),
  binding:()=>catalog.binding,
  auditCurrent:audit=>auditDigest(audit)===catalog.auditDigest,
  permits(g){
   if(g.account!==owner||g.owner!==owner||g.accountRevision!==accountRevision||g.coverage!=='complete'){return false;}
   if(g.kind==='human'){
    return g.principal===data.principal&&g.device==='home'&&g.rights.length===1&&g.rights[0]==='read';
   }
   return g.device===device.id&&g.principal===device.id&&g.kind==='agent'&&
    g.rights.every(right=>right==='read'||right==='capture');
  },
  resolve(id,target){
   if(id!==device.id||target.groupId!==scope.groupId||target.workspaceId!==scope.workspaceId){return;}
   return {...partition,principal:id,device:id,kind:'agent',owner,account:owner,accountRevision,
     coverage:'complete',policy,rights:['read','capture']};
  },
 });
 return {partition,device:device.id,key:Buffer.from(data.key,'hex'),...evidence};
}
async function login(owner:IdentityBrowserClient,passphrase:string){
 expect((await owner.context('login')).status).toBe(200);
 expect((await owner.request('/auth/local/login',{loginName,passphrase})).status).toBe(200);
}
function mark(data:Pick<Setup,'instance'|'device'>,channel:Observations,request:Request,generation=1){
 channel.requests.set(request,[{...data.instance,kind:'use',observedAt:Date.now(),generation,machineId:data.device.id}]);
}
async function visit(data:Visit){
 const {config,device,scope,instance,accountRevision,phase}=data;
 if(phase!=='save'){expect(data.content).toBeUndefined();}
 const requestKey={installationId:config.installationId,accountId:instance.ownerAccount};
 const reader=new SQL(data.reader,{max:1}),writer=new SQL(data.writer,{max:1});
 const records=new SQL(data.consent.url,{max:2});
 let service:Awaited<ReturnType<typeof startPermanentApplication>>|undefined;
 let evidence:ReturnType<typeof options>|undefined;
 try{
  stage='provision';
  const observations:Observations={peer,requests:new WeakMap()};
  const codes=new WeakMap<Request,VerifiedClient>(),offers=new WeakMap<Request,unknown>();
  const at=()=>Date.now()+(phase==='save'?0:31*86400000);
  const candidate=():VerifiedClient=>({...requestKey,registrationId:device.id,nativeGeneration:1,generation:1,at:at(),
   binding:{deviceId:instance.physicalDevice,instanceId:instance.instance,applicationId:instance.application,kind:'application',issuer:'fixture'}});
  let mismatch=false;
  let onOffer:(()=>void)|undefined,pauseRead:(()=>Promise<void>)|undefined;
  const consent=new Proxy(records,{get(target,key){
   if(key!=='begin'){return Reflect.get(target,key);}
   if(!pauseRead){return target.begin.bind(target);}
   const wait=pauseRead;
   pauseRead=undefined;
   return async(work:SQL.TransactionContextCallback<unknown>)=>{
    await wait();
    return target.begin(work);
   };
  }});
  const clients:ClientProvision={db:phase==='read'?consent:records,key:Buffer.from(data.consent.key,'hex'),
   policy:{...requestKey,system,provisionedOwner:requestKey.accountId},now:at,
   account:()=>({...requestKey,revision:accountRevision,system:[],projects:(['read','capture','search'] as const).map(action=>({...scope,action}))}),
   managedIds:[device.id],observe:r=>codes.get(r),display:id=>id===device.id?{device:'Dell',app:'Codex'}:undefined,
   candidates:()=>{const item=candidate();if(mismatch){item.binding.deviceId=randomUUID();}return [item];}};
  const observe:Lifecycle=async(grant,native)=>{
   const id=randomUUID();
   return await new Promise((resolve,reject)=>{
    function receive(packet:{id:string;value?:Awaited<ReturnType<Lifecycle>>}){
     if(packet.id!==id){return;}
     process.off('message',receive);
     if(!packet.value){reject(new Error('unavailable'));return;}
     resolve(packet.value);
    }
    process.on('message',receive);
    process.send!({kind:'lookup',grant,native,id});
   });
  };
  evidence=options(data,data.catalog);
  const host:PermanentHost={config,observations,clients,options:evidence,
   writer,reader,observe,peer:()=>peer,offer:r=>{onOffer?.();return offers.get(r);},
   human(account){
    const owner=instance.ownerAccount;
    if(account.accountId!==owner||account.principalId!==data.principal||account.accountRevision!==accountRevision){return;}
    return {...scope,installationId:config.installationId,account:owner,principal:data.principal,owner,device:'home',
     kind:'human',rights:['read'],accountRevision,coverage:'complete',policy:autoPolicy()};
   },
   codexMachines:device.id+':'+createHash('sha256').update('Bearer '+device.secret).digest('hex')};
  if(phase==='save'){
   stage='refuse-start';
   const wrong={...config,tlsLeafSha256:'0'.repeat(64)};
   wrong.profileDigest=identityProfileDigest(wrong);
   await expect(startPermanentListener({...host,config:wrong},'loopback')).rejects.toThrow('permanent_tls_mismatch');
   await expect(startPermanentApplication({...host,config:{...config,location:'cloud'}}))
    .rejects.toThrow('permanent_hosted_unsupported');
   await expect(startPermanentApplication({...host,clients:{...clients,managedIds:[]}}))
    .rejects.toThrow('permanent_provisioning_required');
   await expect(startPermanentApplication({...host,codexMachines:host.codexMachines.replace(device.id,randomUUID())}))
    .rejects.toThrow('permanent_provisioning_required');
   const unlisted={machineId:randomUUID(),digest:'0'.repeat(64)};
   await expect(startPermanentApplication({...host,observations:{...observations,projectPins:[unlisted]}}))
    .rejects.toThrow('denied');
   const duplicate={...unlisted,machineId:device.id};
   await expect(startPermanentApplication({...host,observations:{...observations,projectPins:[duplicate]}}))
    .rejects.toThrow('invalid');
   const {offer,...withoutOffer}=host;
   await expect(startPermanentApplication(withoutOffer as PermanentHost)).rejects.toThrow('permanent_provisioning_required');
   const inherited=Object.assign(Object.create({offer}),withoutOffer);
   await expect(startPermanentApplication(inherited)).rejects.toThrow('permanent_provisioning_required');
   // The application rejects a shared journal connection after lease acquisition.
   // The next startup on this same database must be able to acquire the lease.
   await expect(startPermanentApplication({...host,reader:writer})).rejects.toThrow('denied');
  }
  stage='open';
  const cwd=process.cwd();
  try{
   if(phase==='save'){process.chdir('..');}
   service=await startPermanentListener(host,'loopback');
   expect(service.port).toBeGreaterThan(0);
   await expect(offlineIdentityWitness(config,53)).rejects.toThrow('recovery_requires_offline');
   if(phase==='save'){
    const asset=await service.fetch(new Request(config.origin+'/assets/app.js'));
    expect(asset.status).toBe(200);
    const release=await Bun.file(new URL('../release.json',import.meta.url)).json();
    expect(createHash('sha256').update(new Uint8Array(await asset.arrayBuffer())).digest('hex'))
     .toBe(release.inputs['dashboard/app.js']);
   }
  }finally{process.chdir(cwd);}
  const application=service.fetch;
  const dashboard=await application(new Request(config.origin+'/dashboard'));
  expect(dashboard.status).toBe(200);
  expect(await dashboard.text()).toContain('data-client-consent="v2"');
  async function caps(client:VerifiedClient|undefined,generation=1,target=scope){
   const params=new URLSearchParams({group_id:target.groupId,workspace_id:target.workspaceId});
   const req=new Request(config.origin+'/api/local-machine/capabilities?'+params,{headers:{Authorization:'Bearer '+device.secret}});
   if(generation){mark(data,observations,req,generation);}
   if(client){codes.set(req,client);}
   return application(req);
  }
  const events=async()=>(await records`SELECT COUNT(*)::int n FROM resume.events`)[0].n;
  if(phase==='save'||phase==='revoke'){
   stage='consent-before';
   expect((await caps(candidate())).status).toBe(phase==='save'?403:200);
   const owner=new IdentityBrowserClient(application,config.origin);
   await login(owner,data.password!);
   async function view(fields:Partial<AppRequest>={}){
    const input={...scope,requestId:randomUUID(),...fields},body=JSON.stringify(input);
    const response=await application(new Request(config.origin+appsPath,{method:'POST',body,
      headers:{'content-type':'application/json','content-length':String(Buffer.byteLength(body)),
       origin:config.origin,'sec-fetch-site':'same-origin','x-allura-csrf':owner.csrf,
       cookie:[...owner.cookies].map(([name,value])=>name+'='+value).join('; ')}}));
    expect(response.status).toBe(200);
    const value=await response.json() as AppSummary;
    validateApps(value,input,config.installationId,accountRevision);
    return value;
   }
   stage='projection';
   if(phase==='save'){mismatch=true;expect((await view()).rows).toHaveLength(0);mismatch=false;}
   const list=await view();
   expect(list.rows).toHaveLength(1);
   const row=list.rows[0]!;
   expect(row.nativeUntil).toBe('until-revoked');
   expect(row.client?.applicationId).toBe('Codex');
   expect(row.client?.deviceId).toBe('Dell');
   for(const privateId of [instance.application,instance.instance,instance.physicalDevice,device.id]){
    expect(JSON.stringify(list)).not.toContain(privateId);
   }
   expect(row.state).toBe(phase==='save'?'pending':'connected');
   const request:Partial<AppRequest>={operationKey:randomUUID(),choice:phase==='save'?
    {action:'connect',handle:row.handle,rights:['read','capture','search'],duration:'until-revoked'}:
    {action:'revoke',handle:row.handle,rights:[],duration:'unchanged'}};
   stage='preview';
   const preview=await view(request);
   expect(preview.approval).toBeDefined();
   expect(await events()).toBe(phase==='save'?0:1);
   if(phase==='revoke'){
    stage='confirm';
    const saved=await view({...request,approval:preview.approval!});
    expect(saved.outcome).toBe('saved');
    expect(saved.occupied).toBe(0);
   }
   expect((await owner.request('/auth/local/logout',{})).status).toBe(204);
   expect((await owner.request('/auth/local/session')).status).toBe(401);
   if(phase==='save'){
    stage='browser';
    const count=await connectInBrowser(service.port!,config,{origin:config.origin,loginName,password:data.password!,
     choice:scope.groupId+'/'+scope.workspaceId});
    expect(count).toBeGreaterThanOrEqual(102);
    expect(await events()).toBe(1);
   }
  }
  stage='client';
  const client=privateClient(async(req,offer)=>{
   mark(data,observations,req);codes.set(req,candidate());offers.set(req,offer);
   return application(req);
  },config.origin,scope,true,true);
  const question={query:'Why should we keep vegetables in the refrigerator?'};
  if(phase==='revoke'||phase==='after'){
   expect((await caps(candidate())).status).toBe(403);
   expect((await client(device,'ask_allura',question)).failure).toBe(403);
   expect(await events()).toBe(2);
   return;
  }
  if(phase==='save'){expect((await caps(candidate())).status).toBe(200);}
  expect((await caps(undefined)).status).toBe(403);
  expect((await caps(candidate(),0)).status).toBe(401);
  expect((await caps(candidate(),2)).status).toBe(401);
  expect((await caps(candidate(),1,system)).status).toBe(401);
  const wrong=candidate();wrong.binding.instanceId=randomUUID();
  expect((await caps(wrong)).status).toBe(403);
  expect((await caps({...candidate(),nativeGeneration:2})).status).toBe(403);
  if(phase==='save'){
   stage='save';
   const saved=await client(device,'save_for_review',{content:data.content!,source:'test',operation_key:randomUUID()});
   expect(saved.writes).toBe(1);
   expect(saved.response.status).toBe('verified');
   expect(saved.response.policy.state).toBe('approved');
   expect(await events()).toBe(1);
   return {id:saved.response.id,receipt:saved.response.policy.receiptId,native:JSON.stringify(saved.response.native)};
  }
  stage='receipt';
  const receipt=data.receipt!;
  const checked=await client(device,'check_saved_item',{id:receipt.id});
  expect(checked.response.native).toEqual(JSON.parse(receipt.native));
  stage='recall';
  const answer=await client(device,'ask_allura',question);
  expect(answer.response).toMatchObject({requested:'Auto',effective:'Auto',status:'approved_matches',
   decision:{receiptId:receipt.receipt,actor:'policy',policyRevision:1,state:'approved'}});
  expect(decisionHash(answer.response.decision)).toBe(data.answerHash);
  expect(Number.isFinite(Date.parse(answer.response.decision.decidedAt))).toBe(true);
  expect(answer.response.native).toEqual(JSON.parse(receipt.native));
  expect(await events()).toBe(1);
  // The parent owns the expected source and browser login. Only a check
  // count comes back to this worker over the fixture channel.
  async function checkHome(withdrawn:boolean){
   stage=withdrawn?'withdrawn-home':'restored-home';
   const id=randomUUID();
   const count=await new Promise<number>(resolve=>{
    function receive(packet:{id:string;count?:number}){
     if(packet.id!==id){return;}
     process.off('message',receive);
     resolve(packet.count??0);
    }
    process.on('message',receive);
    process.send!({kind:'home',id,port:service!.port!,decidedAt:answer.response.decision.decidedAt,withdrawn} satisfies HomeVisit);
   });
   expect(count).toBeGreaterThanOrEqual(withdrawn?20:40);
   expect(await events()).toBe(1);
  }
  await checkHome(false);
  stage='withdraw-source';
  const {sourceId,version}=answer.response.decision;
  const importer=openSelection(data.catalog,enabledFolder(data),data.catalog.floor);
  try{
   const prior=importer.current();
   const withdrawn=importer.publish(prior,{withdraw:[{sourceId,version}]});
   expect(withdrawn.revision).toBe(3);
   expect(importer.publish(prior,{withdraw:[{sourceId,version}]})).toEqual(withdrawn);
  }finally{importer.close();}
  const withdrawn=await client(device,'ask_allura',question);
  expect(withdrawn.response?.status).toBe('no_approved_match');
  expect(withdrawn.response?.decision).toBeFalsy();
  expect(await events()).toBe(1);
  await checkHome(true);
  // Close synchronously from the existing capability read. Hold its first
  // consent check so the service must refuse new calls but finish this one.
  stage='close-read';
  const reached=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  let stopping:Promise<void>|undefined,closed=false;
  onOffer=()=>{onOffer=undefined;stopping=service!.close().then(()=>{closed=true;});};
  pauseRead=async()=>{reached.resolve();await resume.promise;};
  const active=caps(candidate());
  try{
   await Promise.race([reached.promise,active.then(()=>{throw new Error('missing active read');})]);
   expect(stopping).toBeDefined();
   await expect(application(new Request(config.origin))).rejects.toThrow('permanent_application_closed');
   expect(closed).toBe(false);
  }finally{resume.resolve();}
  expect((await active).status).toBe(200);
  await stopping;
  expect(closed).toBe(true);
 }finally{
  try{
   if(service){
    const closed=service.close();
    expect(service.close()).toBe(closed);
    await closed;
    await expect(service.fetch(new Request(config.origin))).rejects.toThrow('permanent_application_closed');
   }
  }finally{
   try{evidence?.close();}finally{await Promise.all([writer,reader,records].map(connection=>connection.close()));}
  }
 }
}

async function exercise(url:string){
 const f=await localIdentityFixture(undefined,false,true,true,fixtureTls);
 const {config}=f;
 const recovery=await recoveryFixture(url,f.dir);
 const admin=new SQL(recovery.journal,{max:1});
 let activeOwner:SQL|undefined;
 let native:LocalIdentityPersistence|undefined;
 try{
  stage='bootstrap';
  const password=randomUUID();
  await f.service.execute('bootstrap',{setupProof:f.setupProof,loginName,displayName:'Owner',passphrase:password},{source:peer});
  native=await upgradeFixture(f,loginName,true);
  const observations:Observations={peer,requests:new WeakMap()};
  const identity=new LocalIdentityService(native),machine=new LocalMachineService(native,config);
  const handler=createLocalIdentityHandler(identity,config,()=>peer,Date.now,machine,undefined,undefined,observations);
  let confirmation:(r:Request)=>void=()=>{};
  const owner=new IdentityBrowserClient(r=>{confirmation(r);return handler(r);},config.origin);
  stage='owner';
  await login(owner,password);
  const first=await owner.request('/auth/local/session');
  const kit=await owner.request('/auth/local/recovery-kit/issue',{expectedAccountRevision:first.body.accountRevision,operationKey:randomUUID()});
  expect(kit.status).toBe(201);
  expect((await owner.request('/auth/local/recovery-kit/acknowledge',{kitId:kit.body.kitId,expectedRevision:kit.body.revision})).status).toBe(200);
  const session=readLocalSession((await owner.request('/auth/local/session')).body,'allura-local-display-v1');
  const {groupId,workspaceId}=session.scopes.find(item=>item.kind==='home')!;
  const scope={groupId,workspaceId},partition={...scope,installationId:config.installationId};
  const context={source:peer,sessionDigest:tokenDigest('session',owner.cookies.get('__Host-allura_session')!)};
  const {accountId}=await identity.desktopOwner(context,owner.csrf,undefined);
  const instance:Instance={installation:config.installationId,ownerAccount:accountId,physicalDevice:randomUUID(),
    application:randomUUID(),instance:randomUUID()};
  const fields={...scope,label:'Fixture app',approvedSearch:true,consent:true,operationKey:randomUUID(),
    expiresAt:'until-revoked',ceiling:['memory:capture','memory:read']};
  stage='registration';
  confirmation=request=>observations.requests.set(request,[{...instance,kind:'confirmation',observedAt:Date.now(),
    reviewed:reviewDigest(instance,context.sessionDigest,fields)}]);
  const result=await owner.request('/auth/local/machines/enroll',fields);
  confirmation=()=>{};
  expect(result.status).toBe(201);
  expect(result.body.expiresAt).toBe('until-revoked');
  expect((await machine.list(context)).capacity).toMatchObject({occupied:1,allowed:25});
  const device={id:String(result.body.machineId),secret:String(result.body.machineSecret)};
  const access=await provisionAuto(recovery.journal,JSON.stringify([partition.installationId,groupId,workspaceId]));
  const consent=await provision(admin,recovery.journal,clientPartition({installationId:instance.installation,accountId}),'resume_settings');
  await admin`GRANT INSERT ON resume.events TO resume_settings`;
  const principal=(await native.snapshot(loginName))!.principalId;
  const data:Setup={config,scope,instance,device,accountRevision:session.accountRevision,consent,principal,
    writer:access.writer,reader:access.reader,key:access.key.toString('hex')};
  const folder=enabledFolder(data);
  const audit:CompletedAudit={context:folder,status:'complete',startedAt:100,completedAt:1_500_000_000_000,expiresAt:4_000_000_000_000,
   outcomes:Array.from({length:20},(_,i)=>({id:'review-'+i,sourceId:'sample-'+i,author:'writer',
    authorPrincipal:'writer-principal',reviewer:'peer',reviewerPrincipal:'peer-principal',reviewerKind:'human' as const,
    authorized:true,at:1_400_000_000_000,result:'approved' as const}))};
  const directory=join(f.dir,'folder');
  mkdirSync(directory,{mode:0o700});
  const authority=join(f.dir,'retained');
  mkdirSync(authority,{mode:0o700});
  const paths={directory,authority},enrollment=initializeSelection(paths,folder);
  const importer=openSelection(paths,folder,enrollment);
  let initial:SelectionPoint;
  try{initial=importer.publish(enrollment,{audits:[audit]});}finally{importer.close();}
  const app=options(data,{...paths,floor:initial,auditDigest:auditDigest(audit)});
  const setup=new SQL(access.setup,{max:1});
  stage='activation';
  try{
   const check=new Request(config.origin);
   mark(data,observations,check);
   const proof={...machine.proof(device.secret),observation:observeMachine(observations,check)};
   expect(app.repository.folder(app.repository.resolve(device.id,scope)!)).toEqual(folder);
   await enableAuto(setup,{...app,machine},{context,identity,csrf:owner.csrf,proof,consent:true});
  }finally{try{app.close();}finally{await setup.close();}}
  expect((await owner.request('/auth/local/logout',{})).status).toBe(204);
  await native.close();
  const details={owner:'Produce team',next:'Check the cold room.',change:'Moved the crates.',blocker:'Delivery pending.'};
  const source:FirstPartySource={...details,sourceId:'produce',decision:'Refrigerate the vegetables.',why:'Cold storage prevents spoilage.',
    title:'Archive produce',version:1,content:'Refrigerate the vegetables. Cold storage prevents spoilage. '+
     Object.values(details).join(' ')+' '.repeat(1510)+'Last bytes.',
    context:folder,createdAt:Date.now(),state:'available',
    principal:device.id,author:accountId,readers:[accountId],firstParty:true,classification:'routine'};
  const publisher=openSelection(paths,folder,initial);
  let checkpoint:SelectionPoint;
  try{checkpoint=publisher.publish(initial,{sources:[source]});}finally{publisher.close();}
  expect(checkpoint.revision).toBe(2);
  const catalog:Catalog={...paths,floor:checkpoint,binding:sourceBinding(source),auditDigest:auditDigest(audit)};
  const answerHash=decisionHash(source);
  await admin.close();
  await f.owner.close();
  await f.app.close();
  let firstCopy:Setup|undefined;
  const processes:number[]=[],checks:number[]=[];
  let receipt:Receipt|undefined;
  const homeChecks:number[]=[];
  for(const phase of ['save','read','revoke','after'] as const){
   stage=phase;
   let current=data,restoredCatalog=catalog;
   if(phase==='read'||phase==='after'){
    stage=phase+'-clone';
    const original=await offlineIdentityWitness(data.config,53);
    const {restored,expected}=await recovery.copy(data,source);
    expect(await offlineIdentityWitness(restored.config,53,original)).toBe(original);
    await expect(offlineIdentityWitness(restored.config,52)).rejects.toThrow('recovery_profile_mismatch');
    await expect(offlineIdentityWitness(restored.config,53,'0'.repeat(64))).rejects.toThrow('recovery_witness_mismatch');
    if(phase==='read'){
     firstCopy=restored;
     await expect(recovery.verify(restored,{...source,why:'Changed'},expected)).rejects.toThrow();
    }else{
     stage='refuse-rollback';
     expect(firstCopy).toBeDefined();
     await expect(offlineIdentityWitness(firstCopy!.config,53,original)).rejects.toThrow('recovery_witness_mismatch');
     await expect(offlineIdentityWitness({...restored.config,securityDirectory:firstCopy!.config.securityDirectory},
       53,original)).rejects.toThrow();
     await expect(recovery.verify(firstCopy!,source,expected)).rejects.toThrow();
     await expect(recovery.verify({...restored,writer:firstCopy!.writer,reader:firstCopy!.reader,
      consent:firstCopy!.consent},source,expected)).rejects.toThrow();
    }
    restoredCatalog={...catalog,directory:join(f.dir,'folder-'+phase)};
    cpSync(catalog.directory,restoredCatalog.directory,{recursive:true,force:false,errorOnExist:true});
    expect(verifyEvidenceHistory(restoredCatalog.directory,folder,checkpoint.digest!))
     .toEqual({snapshots:2,versions:1,withdrawn:0,audits:1});
    if(phase==='after'){
     expect(verifyEvidenceHistory(restoredCatalog.directory,folder,catalog.floor.digest!))
      .toEqual({snapshots:3,versions:1,withdrawn:1,audits:1});
    }
    current=restored;
    stage=phase;
   }
   activeOwner=recovery.nativeOwner(current);
   const reviews=reviewFixture({...f,owner:activeOwner},partition,accountId,device);
   const payload:Visit={...current,phase,catalog:restoredCatalog,answerHash,...(phase==='save'?{content:source.content}:{}),
     ...(phase==='save'||phase==='revoke'?{password}:{}),...(phase==='read'?{receipt:receipt!}:{})};
   if(phase==='read'||phase==='after'){
    expect(restoredCatalog.directory).not.toBe(directory);
    expect(JSON.stringify(payload)).not.toContain(password);
    expect(JSON.stringify(payload)).not.toContain(source.why);
    expect(JSON.stringify(payload)).not.toContain('reviewerPrincipal');
   }
   let finished=false;
   const child=Bun.spawn([process.execPath,'test','tests/resume-permanent-worker.test.ts'],{
    stdin:'ignore',stdout:'pipe',stderr:'pipe',
    env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,ALLURA_FIXTURE_VISIT:'yes'},
    ipc(message,sub){
     const packet=message as {kind:string;id:string;grant:Grant;native:NativeEvidence;receipt?:Receipt};
     if(packet.kind==='ready'){sub.send(payload);}
     if(packet.kind==='finished'){finished=true;if(packet.receipt){receipt=packet.receipt;}}
     if(packet.kind==='home'&&phase==='read'&&receipt){
      const {port,id,decidedAt,withdrawn}=message as HomeVisit;
      const {decision,why,title,content,sourceId}=source;
      const item={...details,decision,why,title,content,sourceId,receiptId:receipt.receipt,decidedAt,withdrawn};
      void connectInBrowser(port,current.config,{origin:current.config.origin,loginName,password,choice:groupId+'/'+workspaceId},item)
       .then(count=>{homeChecks.push(count);sub.send({id,count});})
       .catch(()=>sub.send({id}));
     }
     if(packet.kind==='lookup'){
      void reviews.read(packet.grant,packet.native,AbortSignal.timeout(2000)).then(row=>{
       if(!row){throw new Error('missing');}
       const {state,currentVersion,trace_type,metadata,threshold}=row;
       sub.send({id:packet.id,value:{state,currentVersion,trace_type,metadata,threshold,submitted:!!row.submission}});
      }).catch(()=>sub.send({id:packet.id}));
     }
    },
   });
   const [exit,errors,output]=await Promise.all([child.exited,new Response(child.stderr).text(),new Response(child.stdout).text()]);
   await activeOwner.close();
   activeOwner=undefined;
   const failedCheck=errors.match(/safe-stage: (browser-(?:[0-9]+|(?:preview|enroll|session)-(?:[1-5][0-9]{2}|load|json|failed|timeout)))\b/)?.[1];
   const diagnostic=failedCheck??errors.match(/visit-step: ([a-z0-9-]{1,22})/)?.[1];
   if(exit!==0){stage=phase+'-'+(diagnostic??'exit');}
   expect(exit).toBe(0);
   expect(finished).toBe(true);
   if(phase==='save'){
    const browserAssertions=Number(output.match(/"browserAssertions":(\d+)/)?.[1]);
    expect(browserAssertions).toBeGreaterThanOrEqual(105);
    console.log(JSON.stringify({browserAssertions}));
   }
   expect(receipt?.id).toBeTruthy();
   expect(receipt?.receipt).toBeTruthy();
   if(phase==='read'){
    // The restored reader published a withdrawal. The old directory is now stale,
    // even with its original checkpoint. Carry forward the later evidence.
    expect(()=>options(data,catalog)).toThrow();
    const latest=openSelection(restoredCatalog,folder,checkpoint);
    try{
     catalog.floor=latest.current();
     expect(catalog.floor.revision).toBe(3);
     catalog.directory=restoredCatalog.directory;
    }finally{latest.close();}
   }
   expect(existsSync('/proc/'+child.pid)).toBe(false);
   const count=Number(errors.match(/(\d+) expect\(\) calls/)?.[1]);
   expect(count).toBeGreaterThan(0);
   processes.push(child.pid);checks.push(count);
  }
  expect(new Set(processes).size).toBe(4);
  expect(homeChecks).toHaveLength(2);
  activeOwner=recovery.nativeOwner(data);
  expect((await activeOwner`SELECT count(*)::int AS n FROM allura.capture_replay`)[0].n).toBe(1);
  const checkAdmin=new SQL(recovery.journal,{max:1});
  try{expect((await checkAdmin`SELECT count(*)::int AS n FROM resume.auto WHERE kind='activation'`)[0].n).toBe(1);}
  finally{await checkAdmin.close();}
  await Bun.write('../permanent.json',JSON.stringify({processes,checks,homeChecks,oneActivation:true,oneNativeSave:true,receiptMatched:true,evidenceRestored:true,retainedHead:true,staleEvidenceRefused:true,withdrawalObserved:true,revocationPersisted:true,matchedCopies:2,stalePairRefused:true,mixedPairRefused:true}));
 }finally{
  try{
   await activeOwner?.close();
   await native?.close();
   await admin.close();
  }finally{try{await recovery.close();}finally{await f.close();}}
 }
}

test('permanent registration and signed-out Auto across app process exits',async()=>{
 const child=process.env.ALLURA_FIXTURE_VISIT==='yes';
 try{
  if(child){
   const data=await new Promise<Visit>(resolve=>{process.once('message',v=>resolve(v as Visit));process.send!({kind:'ready'});});
   const receipt=await visit(data);
   process.send!({kind:'finished',receipt});
  }else{
   const url=await ownedInput();
   process.env.ALLURA_DISPOSABLE_DB='owned-test-container';
   process.env.ALLURA_DISPOSABLE_DB_URL=url;
   await exercise(url);
  }
 }catch(error){
  const line=error instanceof Error?error.stack?.match(/resume-permanent-worker\.test\.ts:(\d+):/)?.[1]:undefined;
  console.error((child?'visit-step: ':'safe-stage: ')+stage+(line?'-'+line:''));
  throw new Error('Private application journey failed');
 }finally{if(child&&process.connected){process.disconnect();}}
},120_000);
