// Private synthetic fixture. The authority can inspect native evidence.
// Application connections retain the pilot role and journal RLS.
import {SQL} from 'bun';
import {test,expect} from 'bun:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createHash,X509Certificate} from 'node:crypto';
import {runBrowserScenario} from './resume-browser-runtime.ts';
import {reviewFixture} from './resume-review-fixture.ts';
import {clientMac,clientPartition,type ClientProvision,type VerifiedClient} from './client-consent.ts';
import {appsPath,recoveryPath,type AppSummary,type AppChoice} from './resume-contract.ts';
import {APPROVED_COVERAGE} from '../src/local-machine.ts';
import {CAPTURE_CONTRACT,CONSUMER_HEADER} from '../src/consumer-contract.ts';
import {LocalIdentityService} from '../src/local-identity.ts';
import {tokenDigest} from '../src/local-identity-contract.ts';
import {LocalMachineService} from '../src/local-machine.ts';
import {createLocalIdentityHandler} from '../src/local-identity-api.ts';
import {readLocalSession,type LocalMachineRow} from '../src/local-account-view.ts';
import {IdentityBrowserClient,localIdentityFixture} from './local-account-browser-fixture.ts';
import {ownedInput} from './resume-owned.ts';
import {upgradeFixture} from './resume-upgrade.ts';
import {provision,provisionAuto} from './resume-journal-fixture.ts';
import {sourceBinding,type FirstPartySource,type Folder,type Repository} from './resume-assessment.ts';
import type {Grant} from './resume.ts';
import {enableAuto} from './resume-auto.ts';
import {type Lifecycle} from './resume-client.ts';
import {privateClient} from './resume-client-fixture.ts';
import {buildDashboard} from '../scripts/build-dashboard.ts';
import {createResumeApplication} from './resume-app.ts';
import {decisionPath} from './resume-session.ts';

let stage='startup';
async function exercise(url:string,f:Awaited<ReturnType<typeof localIdentityFixture>>,native:Awaited<ReturnType<typeof upgradeFixture>>){
  stage='bootstrap';
  expect(native.workspaceGrantsReady&&native.semanticReady&&native.captureReady).toBe(true);
  const machine=new LocalMachineService(native,f.config),identity=new LocalIdentityService(native);
  const api=createLocalIdentityHandler(identity,f.config,()=>'127.0.0.1',Date.now,machine);
  const password='Synthetic owner '+randomBytes(24).toString('hex')+'!',loginName='socowner';
  const login=async(client:IdentityBrowserClient)=>{
    expect((await client.context('login')).status).toBe(200);
    expect((await client.request('/auth/local/login',{loginName,passphrase:password})).status).toBe(200);
  };
  const owner=new IdentityBrowserClient(api,f.config.origin);
  expect((await owner.context('bootstrap')).status).toBe(200);
  expect((await owner.request('/auth/local/bootstrap',{setupProof:f.setupProof,loginName,
    displayName:'SOC owner',passphrase:password})).status).toBe(201);
  await login(owner);
  const first=await owner.request('/auth/local/session');
  const kit=await owner.request('/auth/local/recovery-kit/issue',{
    expectedAccountRevision:first.body.accountRevision,operationKey:randomUUID()});
  expect(kit.status).toBe(201);
  expect((await owner.request('/auth/local/recovery-kit/acknowledge',{
    kitId:kit.body.kitId,expectedRevision:kit.body.revision})).status).toBe(200);
  const session=readLocalSession((await owner.request('/auth/local/session')).body,'allura-local-display-v1');
  const {groupId,workspaceId}=session.scopes.find(s=>s.kind==='home')!;
  const scope={groupId,workspaceId},partition={...scope,installationId:f.config.installationId};
  const project=JSON.stringify([partition.installationId,groupId,workspaceId]);
  stage='devices';
  async function enroll(label:string,write:boolean,search=true,ttl=3600000){
    const result=await owner.request('/auth/local/machines/enroll',{...scope,label,...(search?{approvedSearch:true}:{}),
      ceiling:write?['memory:capture','memory:read']:['memory:read'],consent:true,
      expiresAt:new Date(Date.now()+ttl).toISOString(),operationKey:randomUUID()});
    expect(result.status).toBe(201);
    return {id:String(result.body.machineId),secret:String(result.body.machineSecret),proof:machine.proof(String(result.body.machineSecret))};
  }
  const writer=await enroll('Writing device',true),reader=await enroll('Reading device',false);
  const other=await enroll('Ordinary device',true);
  const daily=await enroll('Day test',false);
  const retired:{id:string;expiresAt:number}[]=[];
  for(const ttl of [3600000,7200000]){
    const old=await enroll('Past registration',false,true,ttl);
    const proof=await machine.capabilities(old.proof,scope);
    expect((await owner.request('/auth/local/machines/revoke',{machineId:old.id,operationKey:randomUUID()})).status).toBe(200);
    retired.push({id:old.id,expiresAt:Date.parse(String(proof.expiresAt))});
  }
  const expiring=await enroll('Short lived',false,true,4500);
  const nativeExpiry=Date.parse(String((await machine.capabilities(expiring.proof,scope)).expiresAt));
  const {accountId}=await identity.desktopOwner({source:'127.0.0.1',
    sessionDigest:tokenDigest('session',owner.cookies.get('__Host-allura_session')!)},owner.csrf,undefined);
  const policy:Grant['policy']={revision:1,requested:'Auto',enabled:true,rule:{above:0.72}};
  const context:Folder={...partition,folder:'archives',system:'test',category:'routine',policyRevision:1,
    audienceRevision:1,consentRevision:1,readers:[accountId],enabled:true,consent:true};
  const records=new Map<string,{source:FirstPartySource;binding:string}>();
  const principal=(await native.snapshot(loginName))!.principalId;
  const access=await provisionAuto(url,project);
  const scoring=true,samples=20;
  const accountRevision=session.accountRevision;
  const repository:Repository={
    resolve(device,target){
      if(target.groupId!==groupId||target.workspaceId!==workspaceId||![writer.id,reader.id,other.id].includes(device)){return;}
      return {...partition,principal:device,device,kind:'agent',owner:accountId,account:accountId,accountRevision,
        coverage:'complete',policy,rights:device===reader.id?['read']:['read','capture']};
    },
    folder:()=>context,
    record:(_,ref)=>ref.version===1?records.get(ref.sourceId):undefined,
    audit:()=>scoring?{context,status:'complete',startedAt:100,completedAt:1_500_000_000_000,expiresAt:4_000_000_000_000,
      outcomes:Array.from({length:samples},(_,i)=>({id:'review-'+i,sourceId:'sample-'+i,author:'writer',
        authorPrincipal:'writer-principal',reviewer:'peer',reviewerPrincipal:'peer-principal',reviewerKind:'human' as const,
        authorized:true,at:1_400_000_000_000,result:'approved' as const}))}:undefined,
  };
  const options={partition,device:writer.id,repository,key:access.key,
    locate:(_grant:Grant,system:string,content:string)=>{
      const matches=[...records.values()].filter(r=>r.source.content===content&&r.source.context.system===system);
      return matches.length===1?{sourceId:matches[0]!.source.sourceId,version:1}:undefined;
    }};
  stage='setup';
  const setup=new SQL(access.setup,{max:1});
  const auth={context:{source:'127.0.0.1',sessionDigest:tokenDigest('session',owner.cookies.get('__Host-allura_session')!)},
    identity,csrf:owner.csrf,proof:writer.proof,consent:true};
  try{
    const enrollment={...options,machine};
    await enableAuto(setup,enrollment,auth);
  }finally{await setup.close();}
  expect((await owner.request('/auth/local/logout',{})).status).toBe(204);
  expect((await owner.request('/auth/local/session')).status).toBe(401);
  let pause:(()=>Promise<void>)|undefined;
  const reviews=reviewFixture(f,partition,accountId,writer);
  const observe:Lifecycle=async(grant,link)=>{
    const row=await reviews.read(grant,link,AbortSignal.timeout(2000));
    if(!row){throw new Error('stale');}
    if(pause){const wait=pause;pause=undefined;await wait();}
    return {...row,submitted:!!row.submission};
  };
  const identityKey={accountId,installationId:partition.installationId};
  const ledger=clientPartition(identityKey),admin=new SQL(url,{max:1});
  const credentials=await provision(admin,url,ledger,'resume_settings');
  const key=Buffer.from(credentials.key,'hex');
  const db=new SQL(access.writer,{max:1}),readDb=new SQL(access.reader,{max:1});
  const journal=new SQL(credentials.url,{max:3});
  const rows=()=>journal`SELECT seq,body,operation FROM resume.events ORDER BY seq`;
  try{
    stage='legacy';
    // provisionAuto left this role unused. Keep its new policy limited to
    // the one client partition and prove it cannot edit prior receipts.
    await admin`GRANT INSERT ON resume.events TO resume_settings`;
    expect((await journal`SELECT privilege_type FROM information_schema.table_privileges
      WHERE grantee=current_user AND table_schema='resume' AND table_name='events' ORDER BY privilege_type`)
      .map((row:{privilege_type:string})=>row.privilege_type)).toEqual(['INSERT','SELECT']);
    // Synthetic import of a known native registration. Do not infer an app
    // from a display label or require new issuer evidence for this device.
    const legacy=await machine.capabilities(other.proof,scope);
    const registration={registrationId:other.id,generation:1,revoked:false,expiresAt:Date.parse(String(legacy.expiresAt)),
      grants:[{...scope,action:'read'},{...scope,action:'search'},{...scope,action:'capture'}],
      binding:{kind:'legacy',issuer:'legacy',legacyId:other.id}};
    const body=JSON.stringify({registration,payload:'synthetic',receipt:{registrationId:other.id,
      generation:1,revoked:false,at:Date.now(),action:'legacy',receiptId:randomUUID()}});
    const operation=createHash('sha256').update('legacy').digest('hex');
    const mac=clientMac(key,ledger,1,'',operation,body);
    await admin`INSERT INTO resume.events(project,seq,operation,body,mac) VALUES(${ledger},1,${operation},${body},${mac})`;
    expect((await journal`SELECT row_security_active('resume.events') AS restricted`)[0].restricted).toBe(true);
    expect((await journal`SELECT count(*)::int AS n FROM resume.events WHERE project=${project}`)[0].n).toBe(0);
    let clock=Date.now(),granted=true;
    const codes=new WeakMap<Request,VerifiedClient>();
    const system={groupId:'allura-system',workspaceId:randomUUID()};
    const candidate=(id:string,applicationId:string,kind:'application'|'agent'):VerifiedClient=>({
      ...identityKey,registrationId:id,nativeGeneration:1,generation:1,at:clock,
      binding:{deviceId:'Studio',applicationId,instanceId:applicationId+'-desktop',kind,issuer:'synthetic'},
    });
    const codex=candidate(writer.id,'Codex','application'),agent=candidate(reader.id,'Helper','agent');
    const expired=candidate(expiring.id,'Retired','agent');
    const oneDay=candidate(daily.id,'Daily','application');
    let showDaily=false;
    // Pause only the return from the completed account transaction. A
    // competing revocation can then finish before HTTP delivery rechecks it.
    const delivery=new Proxy(journal,{get(target,key){
      if(key!=='begin'){return Reflect.get(target,key);}
      return async(work:SQL.TransactionContextCallback<unknown>)=>{
        let after:(()=>Promise<void>)|undefined;
        const result=await target.begin(async tx=>{
          const value=await work(tx);
          after=onDelivery;onDelivery=undefined;
          return value;
        });
        await after?.();
        return result;
      };
    }});
    const clients:ClientProvision={
      db:delivery,key,policy:{...identityKey,system,provisionedOwner:accountId},now:()=>clock,
      account:()=>({...identityKey,revision:accountRevision,system:[],
        projects:granted?[{...scope,action:'read'},{...scope,action:'capture'},{...scope,action:'search'}]:[]}),
      managedIds:[writer.id,reader.id,expiring.id,daily.id],
      candidates:target=>target.workspaceId===scope.workspaceId?[codex,agent,...(showDaily?[oneDay]:[])].map(item=>({...item,at:clock})):[],
      observe:request=>codes.get(request),
    };
    stage='startup';
    const packaged=await Bun.file('release.json').exists();
    const dashboard=packaged?'dashboard':join(f.dir,'assets');
    if(!packaged){await buildDashboard(dashboard);}
    const offers=new WeakMap<Request,unknown>(),peers=new WeakMap<Request,string>();
    let preserveCount=false;
    let projectRows:((rows:LocalMachineRow[])=>LocalMachineRow[])|undefined;
    let onDelivery:(()=>Promise<void>)|undefined;
    let delayWrite:(()=>Promise<void>)|undefined;
    const observed=new Proxy(native,{get(target,key){
      if(key==='capturePending'){
        return async(...args:Parameters<typeof native.capturePending>)=>{
          if(delayWrite){const delay=delayWrite;delayWrite=undefined;await delay();}
          return target.capturePending(...args);
        };
      }
      if(key==='machineRead'){
        return async(...args:Parameters<typeof native.machineRead>)=>{
          const result=await target.machineRead(...args);
          if(args[0]!=='machines'||!projectRows){return result;}
          const machines=projectRows(result.machines as LocalMachineRow[]);
          // A valid 053 response counts all occupied rows. Keep a separate
          // malformed control to verify refusal without changing production.
          if(result.capacity&&!preserveCount){
            const occupied=machines.filter(row=>'occupiesSlot' in row&&row.occupiesSlot).length;
            return {...result,machines,capacity:{...result.capacity as object,occupied}};
          }
          return {...result,machines};
        };
      }
      return Reflect.get(target,key);
    }});
    const captures=new Set<Promise<unknown>>();
    const start=()=>createResumeApplication({
      store:observed,config:f.config,peer:r=>peers.get(r)??'127.0.0.1',offer:r=>offers.get(r),
      dashboard,writer:db,reader:readDb,clients,options,observe,
      human(account){
        if(!granted||account.accountId!==accountId||account.principalId!==principal){return;}
        return {...partition,account:accountId,principal,owner:accountId,device:'home',kind:'human',
          rights:['read','capture'],accountRevision,coverage:'complete',policy};
      },
    },transaction=>{
      captures.add(transaction);
      const done=()=>captures.delete(transaction);
      void transaction.then(done,done);
    });
    let application=await start();
    const handler=(request:Request,offer?:unknown)=>{
      if(offer!==undefined){offers.set(request,offer);}
      return application(request);
    };
    const marked=(source:VerifiedClient,offer=true)=>privateClient((request,negotiation)=>{
      codes.set(request,{...source,at:clock});
      return handler(request,negotiation);
    },f.config.origin,scope,offer);
    const client=marked(codex);
    const ordinary=privateClient(handler,f.config.origin,scope,false);
    const later=new IdentityBrowserClient(handler,f.config.origin);
    function endpoint(browser:IdentityBrowserClient,path:string,fields:object={},headers:Record<string,string>={},signal:AbortSignal|null=null){
      const body=JSON.stringify({...(path===recoveryPath?{}:scope),requestId:randomUUID(),...fields});
      return browser.handler(new Request(f.config.origin+path,{method:'POST',body,signal,
        headers:{'content-type':'application/json','content-length':String(Buffer.byteLength(body)),
          origin:f.config.origin,'sec-fetch-site':'same-origin','x-allura-csrf':browser.csrf,
          cookie:[...browser.cookies].map(([name,value])=>name+'='+value).join('; '),...headers}}));
    }
    function register(sourceId:string,decision:string,why:string){
      const source:FirstPartySource={sourceId,decision,why,title:'Archive '+sourceId,version:1,
        content:decision+' '+why+' '.repeat(1510)+'Last bytes.',context:structuredClone(context),
        createdAt:Date.now(),state:'available',principal:writer.id,author:accountId,readers:[accountId],
        firstParty:true,classification:'routine'};
      records.set(sourceId,{source,binding:sourceBinding(source)});
      return {source,args:{content:source.content,source:'test',operation_key:randomUUID()}};
    }
    const query=new URLSearchParams({group_id:groupId,workspace_id:workspaceId});
    async function capability(device:typeof writer,issuer?:VerifiedClient){
      const request=new Request(f.config.origin+'/api/local-machine/capabilities?'+query,
        {headers:{Authorization:'Bearer '+device.secret}});
      if(issuer){codes.set(request,issuer);}
      return handler(request);
    }
    async function rpc(name:string,args:object,evidence:VerifiedClient){
      const packet=name==='coverage'?{method:'resources/read',params:{uri:APPROVED_COVERAGE}}:
        {method:'tools/call',params:{name,arguments:args}};
      const request=new Request(f.config.origin+'/mcp?'+query,{method:'POST',headers:{
        Authorization:'Bearer '+writer.secret,'Content-Type':'application/json',
        Accept:'application/json, text/event-stream',[CONSUMER_HEADER]:CAPTURE_CONTRACT},
        body:JSON.stringify({id:1,jsonrpc:'2.0',...packet})});
      codes.set(request,evidence);
      return handler(request);
    }
    stage='before-consent';
    expect((await capability(writer,codex)).status).toBe(403);
    expect((await capability(other)).status).toBe(200);
    expect((await capability(writer)).status).toBe(403);
    const unrelated=(list:LocalMachineRow[])=>list.map(row=>row.machineId===daily.id?
      {...row,status:'expired' as const,ceiling:[]}:row);
    let confirmations=0,checks=0,recoveryReads=0,conflictReads=0;
    const confirmed:string[]=[];
    const browserRequest=async(request:Request)=>{
      peers.set(request,'127.0.0.3');
      if(new URL(request.url).pathname===recoveryPath&&++recoveryReads===2){
        // Two matching native retirements, in the order of the signed import.
        await admin.begin(async tx=>{
          await tx`SELECT pg_advisory_xact_lock(hashtextextended(${ledger},0))`;
          for(const {id,expiresAt} of retired){
            const prior=(await tx`SELECT mac,seq FROM resume.events WHERE project=${ledger} ORDER BY seq DESC LIMIT 1`)[0];
            const seq=prior.seq+1,operation=createHash('sha256').update(id).digest('hex');
            const body=JSON.stringify({registration:{...registration,registrationId:id,expiresAt,grants:[],
              binding:{...registration.binding,legacyId:id}},payload:'synthetic',receipt:{registrationId:id,
              generation:1,revoked:false,at:Date.now(),action:'legacy',receiptId:randomUUID()}});
            const mac=clientMac(key,ledger,seq,prior.mac,operation,body);
            await tx`INSERT INTO resume.events(project,seq,operation,body,mac) VALUES(${ledger},${seq},${operation},${body},${mac})`;
          }
        });
      }
      if(new URL(request.url).pathname===appsPath){
        const body=await request.clone().json() as {operationKey?:string;choice?:unknown;approval?:unknown};
        if(body.approval){
          confirmations++;
          confirmed.push(body.operationKey!);
          if(confirmations===1){clock+=60_001;}
          // This request never reaches the ledger. The original operation
          // must remain uncertain until a post-cutoff serialized lookup.
          if(confirmations===3){return new Response(null,{status:503});}
          const result=await handler(request);
          if(confirmations===1){expect(result.status).toBe(409);return result;}
          expect(result.status).toBe(200);
          return new Response(null,{status:503});
        }
        if(body.operationKey&&!body.choice){
          checks++;
          expect(body.operationKey).toBe(confirmed[confirmations-1]!);
          if(checks===2){return new Response(null,{status:503});}
          if(checks===3){
            // Change a different device at delivery on the owner's explicit lookup.
            // An inventory conflict cannot settle the original operation.
            const before=await rows();
            projectRows=list=>++conflictReads>=4?unrelated(list):list;
            try{
              const conflict=await handler(request);
              expect(conflict.status).toBe(409);
              expect(await conflict.clone().text()).toBe('');
              expect(await rows()).toEqual(before);
              return conflict;
            }finally{projectRows=undefined;}
          }
          if(checks===6){clock+=60_000;}
          if(checks===7){clock++;}
          const checked=await handler(request);
          expect((await checked.clone().json() as AppSummary).outcome).toBe(checks===4?'saved':'unconfirmed');
          return checked;
        }
      }
      return handler(request);
    };
    // The short native registration must expire before the browser's timed
    // assertions. Test inventory changes at exact reads instead of racing it.
    if(nativeExpiry>=Date.now()){await Bun.sleep(nativeExpiry-Date.now()+50);}
    expect(Date.now()).toBeGreaterThan(nativeExpiry);
    stage='browser';
    expect(await browserProof(f.dir,browserRequest,{origin:f.config.origin,loginName,password,
      choice:groupId+'/'+workspaceId})).toBeGreaterThan(20);
    expect(confirmations).toBe(3);
    expect(new Set(confirmed).size).toBe(3);
    expect(checks).toBe(7);
    expect(conflictReads).toBe(4);
    expect(recoveryReads).toBe(7);
    expect(await rows()).toHaveLength(6);
    expect((await rows()).slice(-2).map((row:{body:string})=>JSON.parse(row.body).registration.registrationId))
      .toEqual([retired[1]!.id,retired[0]!.id]);
    expect(JSON.parse((await rows())[1].body).registration).toMatchObject({registrationId:writer.id,expiresAt:null});
    stage='day-31';
    clock+=31*86400000;
    application=await start();
    expect((await capability(writer,codex)).status).toBe(403);
    codex.at=clock;agent.at=clock;expired.at=clock;
    expect((await capability(writer,codex)).status).toBe(200);
    expect((await capability(writer)).status).toBe(403);
    expect((await capability(writer,agent)).status).toBe(403);
    expect((await capability(writer,{...codex,binding:{...codex.binding,issuer:'different'}})).status).toBe(403);
    expect((await capability(writer,{...codex,nativeGeneration:2})).status).toBe(403);
    expect((await capability(writer,{...codex,accountId:randomUUID()})).status).toBe(403);
    const note=register('produce','Refrigerate the vegetables.','Cold storage prevents spoilage.');
    const saved=await client(writer,'save_for_review',note.args);
    expect(saved.writes).toBe(1);
    expect(saved.response.status).toBe('verified');
    expect(saved.response.policy.state).toBe('approved');
    const id=saved.response.id;
    expect((await client(writer,'check_saved_item',{id})).response.native).toEqual(saved.response.native);
    const question={query:'Why should we keep vegetables in the refrigerator?'};
    const answer=await client(writer,'ask_allura',question);
    expect(answer.response.decision.receiptId).toBe(saved.response.policy.receiptId);
    expect((await f.owner`SELECT count(*)::int AS n FROM allura.capture_replay WHERE operation_key=${note.args.operation_key}`)[0].n).toBe(1);
    expect((await ordinary(writer,'check_saved_item',{id})).failure).toBe(403);
    const timed=await ordinary(other,'save_for_review',{content:'Store in a cool place.',source:'test',operation_key:randomUUID()});
    expect(timed.response.status).toBe('verified');
    expect((await ordinary(other,'check_saved_item',{id:timed.response.id})).response.id).toBe(timed.response.id);
    expect((await ordinary(other,'ask_allura',question)).response.status).toBe('no_approved_match');
    async function summary(path=appsPath,browser=later){
      const response=await endpoint(browser,path);
      expect(response.status).toBe(200);
      const value=await response.json() as AppSummary;
      for(const secret of [writer.id,reader.id,other.id,system.workspaceId,writer.secret,'synthetic']){
        expect(JSON.stringify(value).includes(secret)).toBe(false);
      }
      return value;
    }
    async function preview(action:AppChoice['action'],rights:AppChoice['rights']=[],name='Codex',path=appsPath){
      const row=(await summary(path)).rows.find(row=>row.client?.applicationId===name)!;
      const choice:AppChoice={handle:row.handle,action,rights,duration:action==='connect'?'until-revoked':'unchanged'};
      const payload={choice,operationKey:randomUUID()};
      const response=await endpoint(later,path,payload);
      expect(response.status).toBe(200);
      const {approval}=await response.json() as AppSummary;
      expect(approval).toBeDefined();
      return {...payload,approval};
    }
    const writerRow=async(browser=later)=> (await summary(appsPath,browser)).rows.find(row=>row.client?.applicationId==='Codex')!;
    stage='preview-freshness';
    // Give the new population its own signed-in service so it cannot consume
    // the existing owner scenario's request budget. Both use the same limits.
    const reviewer=new IdentityBrowserClient(await start(),f.config.origin);
    await login(reviewer);
    const original=await writerRow(reviewer),before=await rows();
    const rotation={requestId:randomUUID(),operationKey:randomUUID(),
      choice:{handle:original.handle,action:'rotate',rights:[],duration:'unchanged'}};
    const originalTime=clock;
    let reads=0;
    // A normal preview reads the list once, twice under the snapshot lock
    // and once before delivery. Expire Daily on that last read.
    async function probe(fields:object,status:number,count:number,signal:AbortSignal|null=null,path=appsPath){
      reads=0;
      const reply=await endpoint(reviewer,path,fields,{},signal);
      stage=`preview-${status}-${count}-got-${reply.status}-${reads}`;
      expect(reply.status).toBe(status);
      expect(reads).toBe(count);
      if(status!==200){expect(await reply.text()).toBe('');}
      expect(await rows()).toEqual(before);
      return reply;
    }
    try{
      const accountRow=(await summary(recoveryPath,reviewer)).rows.find(row=>row.client?.applicationId==='Codex')!;
      showDaily=true;
      const visible=(await summary(appsPath,reviewer)).rows;
      expect(visible.find(row=>row.client?.applicationId==='Daily')?.state).toBe('pending');
      projectRows=list=>{
        if(++reads===4){clock++;}
        return reads>=4?unrelated(list):list;
      };
      const fresh=await (await probe(rotation,200,8)).json() as AppSummary;
      expect(fresh.requestId).toBe(rotation.requestId);
      expect(fresh.observedAt).toBe(originalTime+1);
      expect(fresh.approval?.issued).toBe(originalTime+1);
      expect(fresh.approval?.confirmation).toMatch(/^[a-f0-9]{64}$/);
      expect(fresh.rows.filter(row=>row.handle===rotation.choice.handle)).toEqual([original]);
      expect(original.rights).toEqual(['read','capture','search']);
      expect(fresh.rows).toEqual(visible.filter(row=>row.client?.applicationId!=='Daily'));
      showDaily=false;
      projectRows=list=>++reads>=4?unrelated(list):list;
      const revokePreview={operationKey:randomUUID(),
        choice:{handle:accountRow.handle,action:'revoke',rights:[],duration:'unchanged'}};
      const accountPreview=await (await probe(revokePreview,200,8,null,recoveryPath)).json() as AppSummary;
      expect(accountPreview.approval?.confirmation).toMatch(/^[a-f0-9]{64}$/);
      expect(accountPreview.rows.filter(row=>row.handle===accountRow.handle)).toEqual([accountRow]);
      expect(accountPreview.rows.every(row=>!row.rights.length&&!row.allowed.length)).toBe(true);
      expect(accountPreview).toMatchObject({groupId:'',workspaceId:''});
      for(const id of [groupId,workspaceId,system.groupId,system.workspaceId]){
        expect(JSON.stringify(accountPreview).includes(id)).toBe(false);
      }
      // The exact approval, reconciliation and ordinary inventory are single attempts.
      await probe({...rotation,approval:fresh.approval},409,4);
      await probe({operationKey:rotation.operationKey},409,4);
      await probe({},409,4);
      for(const change of ['expiry','generation'] as const){
        projectRows=list=>++reads<2?list:list.map(row=>row.machineId!==writer.id?row:
          change==='expiry'?{...row,status:'expired',ceiling:[]}:{...row,generation:row.generation+1});
        await probe(rotation,409,5);
      }
      // Both snapshots encounter a change. No third read attempt.
      projectRows=list=>++reads%2===0?unrelated(list):list;
      await probe(rotation,409,4);
      projectRows=list=>{reads++;return list;};
      for(const [message,status] of [['stale',409],['denied',403],['unavailable',503]] as const){
        onDelivery=async()=>{throw new Error(message);};
        await probe(rotation,status,3);
      }
      projectRows=list=>{
        if(++reads===4){granted=false;}
        return reads>=4?unrelated(list):list;
      };
      await probe(rotation,403,5);
      granted=true;
      projectRows=list=>++reads>=4?unrelated(list):list;
      const cancel=new AbortController();
      onDelivery=async()=>{onDelivery=async()=>{cancel.abort();};};
      await probe(rotation,503,7,cancel.signal);
      expect(cancel.signal.aborted).toBe(true);
    }finally{
      projectRows=undefined;onDelivery=undefined;granted=true;clock=originalTime;showDaily=false;
    }
    expect((await reviewer.request('/auth/local/logout',{})).status).toBe(204);
    stage='owner';
    await login(later);
    expect((await endpoint(later,decisionPath)).status).toBe(200);
    stage='projection';
    expect((await writerRow()).searchUnverified).toBe(true);
    const originalInstance=agent.binding.instanceId;
    agent.binding.instanceId=codex.binding.instanceId;
    expect((await summary()).rows.some(row=>row.client?.applicationId==='Helper')).toBe(false);
    agent.binding.instanceId=originalInstance;
    showDaily=true;
    oneDay.binding.instanceId=agent.binding.instanceId;
    expect((await summary()).rows.some(row=>row.state==='pending')).toBe(false);
    showDaily=false;
    const capacity='systemLifetimeReady' in native&&native.systemLifetimeReady;
    if(capacity){
      stage='invalid-capacity';
      projectRows=list=>list.filter(row=>row.machineId!==writer.id);
      preserveCount=true;
      const invalid=await endpoint(later,appsPath);
      expect(invalid.status).toBe(503);
      expect(await invalid.text()).toBe('');
      preserveCount=false;
    }
    for(const status of ['missing','revoked','expired','lost-grant','additional'] as const){
      stage='project-'+status;
      projectRows=rows=>rows.flatMap(row=>{
        if(row.machineId!==writer.id){return [row];}
        if(status==='missing'){return [];}
        if(status==='revoked'||status==='expired'){return [{...row,status,ceiling:[]}];}
        return [{...row,workspaceId:randomScope,grants:status==='lost-grant'?[]:[
          {...scope,ceiling:['memory:read'],approvedSearch:false}]}];
      });
      const randomScope=randomUUID();
      const row=await writerRow();
      expect(row.rights).toContain('search');
      if(status==='additional'){
        expect(row.allowed).toEqual(['read']);
        const choice={handle:row.handle,action:'replace',duration:'unchanged',rights:['read','search']};
        expect((await endpoint(later,appsPath,{choice,operationKey:randomUUID()})).status).toBe(403);
      }else{expect(row).toMatchObject({state:'unavailable',nativeUntil:null,allowed:[]});}
    }
    projectRows=undefined;
    const enrollAgent=await preview('connect',['read'],'Helper');
    expect((await endpoint(later,appsPath,{...enrollAgent,operationKey:randomUUID()})).status).toBe(409);
    expect((await endpoint(later,appsPath,{...enrollAgent,choice:{...enrollAgent.choice,rights:['read','search']}})).status).toBe(409);
    expect((await endpoint(later,appsPath,enrollAgent,{'x-allura-csrf':'invalid'})).status).toBe(403);
    expect((await endpoint(later,appsPath,{...enrollAgent,...system})).status).toBe(403);
    expect((await endpoint(later,appsPath,{...enrollAgent,actor:'owner'})).status).toBe(400);
    expect((await endpoint(later,appsPath,enrollAgent)).status).toBe(200);
    expect((await endpoint(later,appsPath,enrollAgent)).status).toBe(409);
    expect((await capability(reader,agent)).status).toBe(200);
    const stale=await preview('rotate');
    expect((await later.request('/auth/local/logout',{})).status).toBe(204);
    expect((await endpoint(later,appsPath,stale)).status).toBe(403);
    await login(later);
    expect((await endpoint(later,appsPath,stale)).status).toBe(409);
    stage='controls';
    const restrict=await preview('replace',['read']);
    granted=false;
    expect((await endpoint(later,appsPath,restrict)).status).toBe(403);
    expect((await capability(writer,codex)).status).toBe(403);
    granted=true;
    const duplicate=await Promise.all([endpoint(later,appsPath,restrict),endpoint(later,appsPath,restrict)]);
    expect(duplicate.map(r=>r.status).sort()).toEqual([200,409]);
    expect((await capability(writer,codex)).status).toBe(403);
    codex.generation++;
    const restricted=await (await capability(writer,codex)).json() as {ceiling:string[];approvedSearch?:boolean};
    expect(restricted.ceiling).toEqual(['memory:read']);
    expect(restricted.approvedSearch).toBe(false);
    const forbidden=randomUUID();
    const request={content:'Must not be saved',metadata:{source:'test'},idempotency_key:forbidden};
    for(const [name,args] of [['memory_search',question],['memory_add',request],['coverage',{}]] as const){
      const response=await rpc(name,args,codex);
      const data=await response.json() as {error?:unknown;result?:{isError:boolean}};
      expect(!!data.error||!!data.result?.isError).toBe(true);
    }
    expect((await f.owner`SELECT count(*)::int AS n FROM allura.capture_replay WHERE operation_key=${forbidden}`)[0].n).toBe(0);
    expect((await marked(codex,false)(writer,'save_for_review',note.args)).writes).toBe(0);
    expect((await client(writer,'check_saved_item',{id})).response.id).toBe(id);
    async function apply(action:AppChoice['action'],rights:AppChoice['rights']=[]){
      const payload=await preview(action,rights);
      expect((await endpoint(later,appsPath,payload)).status).toBe(200);
      codex.generation++;
    }
    await apply('replace');
    expect((await summary()).occupied).toBe(3);
    expect((await capability(writer,codex)).status).toBe(403);
    await apply('replace',['read','capture','search']);
    expect((await capability(writer,codex)).status).toBe(200);
    const old=structuredClone(codex);
    await apply('rotate');
    expect((await capability(writer,old)).status).toBe(403);
    expect((await capability(writer,codex)).status).toBe(200);
    stage='late-read';
    const remove=await preview('replace');
    let removed=false;
    pause=async()=>{expect((await endpoint(later,appsPath,remove)).status).toBe(200);removed=true;};
    const late=await client(writer,'check_saved_item',{id});
    expect(removed).toBe(true);
    expect(late.response.id).toBeUndefined();
    expect(JSON.stringify(late.response).includes(note.source.decision)).toBe(false);
    codex.generation++;
    await apply('replace',['read','capture','search']);
    stage='delayed-native';
    expect(captures.size).toBe(0);
    const delayed=register('late-save','Keep receipts.','Allow reconciliation.');
    const reached=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    delayWrite=async()=>{reached.resolve();await release.promise;};
    const lateSave=client(writer,'save_for_review',delayed.args);
    try{
      await Promise.race([reached.promise,lateSave.then(()=>{throw new Error('missing native attempt');})]);
      const started=performance.now();
      const reply=await Promise.race([lateSave,Bun.sleep(3000).then(()=>{throw new Error('late reply');})]);
      expect(performance.now()-started).toBeLessThan(3000);
      expect(reply.writes).toBe(1);
      expect(reply.outcome).toBe('unknown');
      expect(reply.response.error).toBe('save_unverified');
      expect((await f.owner`SELECT 1 FROM allura.capture_replay WHERE operation_key=${delayed.args.operation_key}`).length).toBe(0);
      const available=await admin.begin(async tx=>
        (await tx`SELECT pg_try_advisory_xact_lock(hashtextextended(${ledger},0)) AS available`)[0].available);
      expect(available).toBe(false);
      expect(captures.size).toBe(1);
    }finally{release.resolve();}
    const settled=await Promise.allSettled(captures);
    expect(settled.map(result=>result.status)).toEqual(['rejected']);
    expect(captures.size).toBe(0);
    await summary();
    expect((await f.owner`SELECT 1 FROM allura.capture_replay WHERE operation_key=${delayed.args.operation_key}`).length).toBe(1);
    stage='capture-lock';
    const revoke=await preview('revoke',[],'Codex',recoveryPath);
    let pendingRevoke:Promise<Response>|undefined,lockObserved=false;
    pause=async()=>{
      pendingRevoke=endpoint(later,recoveryPath,revoke);
      const until=performance.now()+1500;
      while(performance.now()<until){
        const waits=await admin`SELECT 1 FROM pg_locks l JOIN pg_stat_activity s ON s.pid=l.pid
          WHERE l.locktype='advisory' AND NOT l.granted AND s.usename='resume_settings'
          AND cardinality(pg_blocking_pids(l.pid))>0`;
        if(waits.length){
          lockObserved=true;
          onDelivery=async()=>{await pendingRevoke;};
          return;
        }
        await Bun.sleep(10);
      }
    };
    const racing=register('second','Store cartons flat.','Protect the contents.');
    const raced=await client(writer,'save_for_review',racing.args);
    expect(raced.writes).toBe(1);
    expect(raced.response.error).toBe('save_unverified');
    expect(raced.outcome).toBe('unknown');
    expect(lockObserved).toBe(true);
    expect((await pendingRevoke)?.status).toBe(200);
    expect((await f.owner`SELECT count(*)::int AS n FROM allura.capture_replay WHERE operation_key=${racing.args.operation_key}`)[0].n).toBe(1);
    expect((await capability(reader,agent)).status).toBe(200);
    expect((await summary(recoveryPath)).occupied).toBe(2);
    const recoverAgent=await preview('revoke',[],'Helper',recoveryPath);
    stage='slot-recovery';
    granted=false;
    expect((await endpoint(later,appsPath)).status).toBe(403);
    const recovery=await summary(recoveryPath);
    expect(recovery.occupied).toBe(2);
    expect(JSON.stringify(recovery).includes(workspaceId)).toBe(false);
    expect(recovery.rows.every(row=>!row.rights.length&&!row.allowed.length)).toBe(true);
    stage='preview-after-revoke';
    const concurrent=new IdentityBrowserClient(await start(),f.config.origin);
    await login(concurrent);
    const target=(await summary(recoveryPath,concurrent)).rows.find(r=>r.client?.applicationId==='Helper')!;
    const pending={operationKey:randomUUID(),choice:{handle:target.handle,action:'revoke',rights:[],duration:'unchanged'}};
    const total=(await rows()).length;
    let revocation=-1;
    onDelivery=async()=>{revocation=(await endpoint(later,recoveryPath,recoverAgent)).status;};
    const returned=await endpoint(concurrent,recoveryPath,pending);
    expect(revocation).toBe(200);
    expect(returned.status).toBe(409);
    expect(await returned.text()).toBe('');
    expect((await rows()).length).toBe(total+1);
    const remaining=await summary(recoveryPath,concurrent);
    expect(remaining.occupied).toBe(1);
    expect(remaining.rows.some(r=>r.client?.applicationId==='Helper')).toBe(false);
    expect((await concurrent.request('/auth/local/logout',{})).status).toBe(204);
    expect((await summary(recoveryPath)).occupied).toBe(1);
    granted=true;
    stage='day-expiry';
    application=await start();
    showDaily=true;
    // The feed still carries a retired ID alongside its genuine replacement.
    // A known registration can never compete with a new instance.
    codex.generation=1;
    oneDay.binding.instanceId=codex.binding.instanceId;
    const selectedDay=(await summary()).rows.find(row=>row.client?.applicationId==='Daily')!;
    const day={operationKey:randomUUID(),choice:{handle:selectedDay.handle,action:'connect',rights:['read'],duration:'day'}};
    const proposed=await endpoint(later,appsPath,day);
    expect(proposed.status).toBe(200);
    const {approval}=await proposed.json() as AppSummary;
    expect(approval!.issued).toBe(clock);
    clock+=1000;
    expect((await endpoint(later,appsPath,{...day,approval})).status).toBe(200);
    const last=JSON.parse((await rows()).at(-1).body).registration;
    expect(last.expiresAt).toBe(approval!.issued+86400000);
    clock=last.expiresAt-1;
    expect((await capability(daily,{...oneDay,at:clock})).status).toBe(200);
    clock++;
    expect((await capability(daily,{...oneDay,at:clock})).status).toBe(403);
    expect((await machine.capabilities(daily.proof,scope)).machineId).toBe(daily.id);
    expect((await summary()).rows.find(row=>row.client?.applicationId==='Daily')).toMatchObject({state:'expired',allowed:[]});
    codex.at=clock;agent.at=clock;expired.at=clock;
    clients.managedIds=[reader.id,expiring.id,daily.id];
    application=await start();
    expect((await capability(writer)).status).toBe(403);
    expect((await capability(writer,codex)).status).toBe(403);
    expect((await capability(reader,agent)).status).toBe(403);
    expect((await capability(other)).status).toBe(200);
    expect((await capability(expiring,expired)).status).toBe(401);
    stage='legacy-recovery';
    const legacyRow=async()=> (await summary(recoveryPath)).rows.find(row=>!row.client)!;
    expect((await legacyRow()).canRetire).toBe(false);
    const retireChoice=async()=>({operationKey:randomUUID(),choice:{handle:(await legacyRow()).handle,
      action:'revoke',rights:[],duration:'unchanged'}});
    expect((await endpoint(later,recoveryPath,await retireChoice())).status).toBe(403);
    expect((await later.request('/auth/local/machines/revoke',{machineId:other.id,operationKey:randomUUID()})).status).toBe(200);
    for(const mode of ['missing','ambiguous','different'] as const){
      projectRows=rows=>rows.flatMap(row=>row.machineId!==other.id?[row]:mode==='missing'?[]:
        mode==='ambiguous'?[row,row]:[{...row,generation:row.generation+1}]);
      if(capacity&&mode==='ambiguous'){
        const duplicate=await endpoint(later,recoveryPath);
        expect(duplicate.status).toBe(503);
        expect(await duplicate.text()).toBe('');
      }else{expect((await legacyRow()).canRetire).toBe(false);}
    }
    projectRows=undefined;
    expect((await legacyRow()).canRetire).toBe(true);
    const retirement=await retireChoice();
    const prepare=await endpoint(later,recoveryPath,retirement);
    expect(prepare.status).toBe(200);
    const confirm={...retirement,approval:(await prepare.json() as AppSummary).approval};
    projectRows=rows=>rows.filter(row=>row.machineId!==other.id);
    expect((await endpoint(later,recoveryPath,confirm)).status).toBe(409);
    projectRows=undefined;
    expect((await endpoint(later,recoveryPath,confirm)).status).toBe(200);
    expect((await summary(recoveryPath)).occupied).toBe(1);
    expect((await later.request('/auth/local/logout',{})).status).toBe(204);
  }finally{await Promise.all([admin,journal,readDb,db].map(connection=>connection.close()));}
}
test('052 connected app consent and unattended client',async()=>{
  const url=await ownedInput();
  process.env.ALLURA_DISPOSABLE_DB='owned-test-container';
  process.env.ALLURA_DISPOSABLE_DB_URL=url;
  try{
    const fixture=await localIdentityFixture(undefined,false,true,true);
    try{
      const native=await upgradeFixture(fixture);
      try{await exercise(url,fixture,native);}finally{await native.close();}
    }finally{await fixture.close();}
  }catch(error){
    const line=error instanceof Error?error.stack?.match(/resume-bind-worker\.test\.ts:(\d+):/)?.[1]:undefined;
    console.error('safe-stage: '+stage+(line?'-'+line:''));
    throw new Error('Connection check failed');
  }
},120_000);

async function browserProof(directory:string,handler:(r:Request)=>Promise<Response>,
  account:{origin:string;loginName:string;password:string;choice:string}){
  const cert=join(directory,'browser.pem'),key=join(directory,'browser-key.pem');
  const tls=Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,
    '-out',cert,'-days','1','-subj','/CN=allura.home.arpa','-addext','subjectAltName=DNS:allura.home.arpa'],{stdout:'pipe',stderr:'pipe'});
  if(tls.exitCode!==0){throw new Error('TLS unavailable');}
  const publicKey=new X509Certificate(await Bun.file(cert).text()).publicKey;
  const spki=createHash('sha256').update(publicKey.export({type:'spki',format:'der'})).digest('base64');
  const server=Bun.serve({hostname:'127.0.0.1',port:0,tls:{cert:Bun.file(cert),key:Bun.file(key)},fetch:handler,
    maxRequestBodySize:8192,idleTimeout:10,error:()=>new Response(null,{status:503})});
  try{
    return await runBrowserScenario({...account,port:server.port,spki},{},async({page,expect,data,path})=>{
      const button=(name:string)=>page.getByRole('button',{name,exact:true});
      try{
        await page.clock.install({time:new Date(Date.now()+500)});
        // Initial account restoration clears the form and replaces both
        // fields when the anonymous reset check finishes. Wait for it.
        const urls=['/auth/local/session','/auth/local/enrollment','/auth/local/context?purpose=reset']
          .map(path=>data.origin+path);
        // Read a clone while the browser has the stream. Preserve the exact
        // fetch promise, request arguments and response used by the app.
        type Probe={startupProof:Promise<string>[];fetch:(url:string,init?:RequestInit)=>Promise<Response>};
        await page.addInitScript((targets:string[])=>{
          const client=globalThis as unknown as Probe;
          const original=client.fetch;
          const pending=new Set(targets);
          client.startupProof=[];
          client.fetch=(...args)=>{
            const result=original.apply(globalThis,args);
            const [url,init]=args;
            if(init?.method==='GET'&&pending.delete(url)){
              client.startupProof[targets.indexOf(url)]=result.then(async reply=>{
                if(reply.status!==401||reply.url!==url){return 'response';}
                const body=await reply.clone().json() as {contract?:unknown;outcome?:unknown}|null;
                if(body?.contract!=='allura-local-identity-v1'){return 'contract';}
                return body?.outcome==='unauthorized'?'verified':'outcome';
              }).catch(()=>'json');
              if(!pending.size){client.fetch=original;}
            }
            return result;
          };
        },urls);
        const startup=urls.map(url=>page.waitForResponse(r=>r.url()===url&&r.request().method()==='GET'));
        expect((await page.goto(data.origin+'/dashboard'))?.status()).toBe(200);
        const replies=await Promise.all(startup);
        const proofs=await page.evaluate(()=>Promise.all((globalThis as unknown as Probe).startupProof));
        for(const [index,reply] of replies.entries()){
          if(reply.status()!==401){console.error('safe-stage: startup-'+reply.status());}
          expect(reply.status()).toBe(401);
          const proof=proofs[index];
          if(proof!=='verified'){
            const failure=['response','contract','outcome','json'].includes(proof??'')?proof:'missing';
            console.error('safe-stage: startup-'+failure+'-'+index);
          }
          expect(proof).toBe('verified');
        }
        await expect(button('Sign in')).toBeEnabled();
        await page.getByLabel('Login name',{exact:true}).fill(data.loginName);
        await page.getByLabel('Passphrase',{exact:true}).fill(data.password);
        expect(await page.getByLabel('Login name',{exact:true}).inputValue()===data.loginName).toBe(true);
        expect(await page.getByLabel('Passphrase',{exact:true}).inputValue()===data.password).toBe(true);
        const login=page.waitForResponse(r=>new URL(r.url()).pathname==='/auth/local/login',{timeout:5000});
        const form=page.waitForResponse(data.origin+'/auth/local/context?purpose=login',{timeout:5000});
        await button('Sign in').click();
        expect((await form).status()).toBe(200);
        expect((await login).status()).toBe(200);
        const picker=page.getByRole('combobox',{name:'Workspace',exact:true});
        await expect(picker).toBeEnabled();
        await expect(picker.locator('option:not([disabled])')).toHaveCount(2);
        const choices=await picker.locator('option:not([disabled])').evaluateAll(options=>options.map(o=>(o as {value:string}).value));
        await picker.selectOption(data.choice);
        await expect(picker).toHaveValue(data.choice);
        await button('Connections').click();
        const apps=page.getByRole('region',{name:'Connected apps',exact:true});
        await expect(apps).toContainText('1 of 25 app slots used');
        await expect(apps).toContainText('Legacy device · identity unresolved');
        const requests=apps.getByRole('region',{name:'Connection requests'});
        await expect(requests.locator('article')).toHaveCount(2);
        await expect(requests).not.toContainText(/Slot [0-9]/);
        await expect(apps.getByRole('region',{name:'Occupied slots'})).not.toContainText(/Slot [0-9]/);
        const codex=apps.locator('article').filter({hasText:'Codex application'}),review=codex.getByRole('button',{name:'Review connection'});
        await expect(codex).toContainText('Codex-desktop on Studio');
        await expect(codex).toContainText('Separate native expiry');
        await expect(review).toBeDisabled();
        for(const width of [1440,820,390]){
          await page.setViewportSize({width,height:900});
          await expect(codex).toBeVisible();
          if(/\/_bmad\/render\/resume-[^/]+$/.test(path.resolve('..'))){
            await page.keyboard.press('Control+Home');
            await expect(codex).toBeInViewport();
            await page.screenshot({path:path.resolve('..','requests-'+width+'.png')});
          }
          expect(await page.locator('html').evaluate(el=>(el as {scrollWidth:number}).scrollWidth)).toBeLessThanOrEqual(width);
        }
        await expect(requests.locator('details[open]')).toHaveCount(0);
        await codex.locator('summary').press('Enter');
        for(const option of ['Check saved items','Save for review','Search approved memories']){
          await codex.getByRole('checkbox',{name:option}).press('Space');
        }
        await codex.getByLabel('Consent duration').selectOption('until-revoked');
        await review.press('Enter');
        await expect(button('Cancel')).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(review).toBeFocused();
        await expect(codex.getByRole('checkbox',{name:'Save for review'})).toBeChecked();
        await review.press('Enter');
        await button('Confirm change').press('Enter');
        await expect(apps).toContainText('This change was not saved.');
        await expect(requests.locator('details[open]')).toHaveCount(0);
        await codex.locator('summary').press('Enter');
        await expect(review).toBeDisabled();
        for(const option of ['Check saved items','Save for review','Search approved memories']){
          await codex.getByRole('checkbox',{name:option}).press('Space');
        }
        await codex.getByLabel('Consent duration').selectOption('until-revoked');
        await review.press('Enter');
        await button('Confirm change').press('Enter');
        await expect(button('Check original change')).toBeVisible();
        const conflict=page.waitForResponse(data.origin+'/auth/local/workspace/apps');
        await button('Check original change').click();
        expect((await conflict).status()).toBe(409);
        await expect(apps).toContainText('The change is unconfirmed.');
        await expect(button('Check original change')).toBeEnabled();
        await expect(button('Confirm change')).toHaveCount(0);
        await page.setViewportSize({width:1440,height:900});
        await button('Allura Home').click();
        await button('Connections').click();
        await expect(apps).toContainText('Change verified. 2 of 25');
        await expect(codex).toContainText('Consent until revoked');
        await expect(codex.getByRole('button',{name:'Revoke app'})).toHaveCount(0);
        await codex.locator('summary').click();
        for(const action of ['Disconnect workspace','Rotate registration','Revoke app']){
          const start=codex.getByRole('button',{name:action,exact:true});
          await start.press('Enter');
          await expect(button('Cancel')).toBeFocused();
          await page.keyboard.press('Escape');
          await expect(start).toBeFocused();
          await expect(codex.getByRole('checkbox',{checked:true})).toHaveCount(3);
        }
        await codex.getByRole('button',{name:'Rotate registration'}).click();
        await button('Confirm change').click();
        await expect(apps).toContainText('You can view current permissions.');
        await expect(codex).toContainText('Stored permissions');
        await codex.locator('summary').press('Enter');
        await expect(codex.getByRole('button',{name:'Rotate registration'})).toBeDisabled();
        await button('Allura Home').click();
        await button('Connections').click();
        await expect(apps).toContainText('You can view current permissions.');
        await expect(codex).toContainText('Consent until revoked');
        await codex.locator('summary').press('Enter');
        await expect(codex.getByRole('button',{name:'Rotate registration'})).toBeDisabled();
        await button('Check original change').click();
        await expect(apps).toContainText('This change was not saved.');
        await codex.locator('summary').press('Enter');
        await expect(codex.getByRole('button',{name:'Rotate registration'})).toBeEnabled();
        await button('Refresh apps').click();
        await expect(apps.getByRole('status')).toBeFocused();
        for(const owner of ['Cancel','Confirm change','Sign out']){
          await codex.locator('summary').press('Enter');
          await codex.getByRole('button',{name:'Rotate registration'}).press('Enter');
          await expect(button('Cancel')).toBeFocused();
          if(owner==='Confirm change'){await page.keyboard.press('Tab');}
          if(owner==='Sign out'){await button('Sign out').focus();}
          await expect(button(owner)).toBeFocused();
          await page.clock.fastForward(60_001);
          await expect(apps).toContainText('This list is out of date.');
          await expect(apps.getByRole('region',{name:'Confirm app access'})).toHaveCount(0);
          await expect(apps.getByRole('status')).toBeVisible();
          await expect(owner==='Sign out'?button(owner):apps.getByRole('status')).toBeFocused();
          await page.clock.setSystemTime(new Date(Date.now()+500));
          await button('Refresh apps').click();
          await expect(apps.getByRole('status')).toBeFocused();
        }
        await button('Sign out').focus();
        await page.clock.fastForward(60_001);
        await expect(apps).toContainText('This list is out of date.');
        await expect(button('Sign out')).toBeFocused();
        await page.clock.setSystemTime(new Date(Date.now()+500));
        // Simulate a response which was valid when sent and crossed the
        // native expiry before the browser received it.
        await page.evaluate(()=>{
          const target=globalThis as unknown as {fetch:(url:string,init?:RequestInit)=>Promise<Response>};
          const original=target.fetch;
          target.fetch=async(...args)=>{
            const response=await original.apply(globalThis,args);
            if(!response.url.endsWith('/workspace/apps')){return response;}
            target.fetch=original;
            const value=await response.json() as AppSummary;
            value.rows[0]!.nativeUntil=value.verifiedAt;
            return Response.json(value);
          };
        });
        const crossed=page.waitForResponse(data.origin+'/auth/local/workspace/apps');
        await button('Refresh apps').click();
        await crossed;
        await expect(apps).toContainText('This list is out of date.');
        await expect(codex).toHaveCount(0);
        type Late={fetch:(url:string,init?:RequestInit)=>Promise<Response>;release?:()=>void};
        await page.evaluate(()=>{
          const target=globalThis as unknown as Late,original=target.fetch;
          target.fetch=async(...args)=>{
            const response=await original.apply(globalThis,args);
            if(response.url.endsWith('/workspace/apps')){
              const clone=new Response(await response.arrayBuffer(),{status:response.status});
              await new Promise<void>(resolve=>{target.release=resolve;});
              return clone;
            }
            return response;
          };
        });
        await button('Refresh apps').click();
        await page.waitForFunction(()=>!!(globalThis as unknown as Late).release);
        await picker.selectOption(choices.find(value=>value!==data.choice)!);
        await expect(apps).toHaveCount(0);
        await page.evaluate(()=>(globalThis as unknown as Late).release!());
        await expect(page.getByText(/Codex-desktop/)).toHaveCount(0);
        await page.setViewportSize({width:1440,height:900});
        await button('Settings').click();
        await expect(page.locator('.ux-slot-recovery .ux-client-access')).toHaveCount(0);
        await page.getByText('Recover app slots',{exact:true}).first().click();
        await expect(page.getByRole('region',{name:'Recover app slots'})).toContainText('2 of 25');
        const recovery=page.getByRole('region',{name:'Recover app slots'});
        await button('Refresh apps').click();
        await expect(recovery).toContainText('4 of 25');
        const second=button('Retire inactive slot 4');
        await second.press('Enter');
        const preview=recovery.getByRole('region',{name:'Confirm app access'});
        await expect(preview).toContainText('Slot 4');
        await expect(preview).toContainText('Recorded expiry');
        await page.keyboard.press('Escape');
        await expect(second).toBeFocused();
        for(const slot of [4,3]){
          await button('Retire inactive slot '+slot).press('Enter');
          await expect(preview).toContainText('Slot '+slot);
          await button('Confirm change').click();
          await expect(recovery).toContainText('Change verified. '+(slot-1)+' of 25');
        }
        await button('Sign out').click();
        await button('Sign in').waitFor();
        await expect(page.getByText(/Codex-desktop/)).toHaveCount(0);
      }finally{await page.goto('about:blank');}
    });
  }finally{await server.stop(true);}
}
