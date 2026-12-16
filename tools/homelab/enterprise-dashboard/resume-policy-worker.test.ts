// Private synthetic fixture. The authority can inspect native evidence.
// Application connections retain the pilot role and journal RLS.
import {SQL} from 'bun';
import {test,expect} from 'bun:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createHash,X509Certificate} from 'node:crypto';
import {runBrowserScenario} from './resume-browser-runtime.ts';
import {reviewFixture,verifyRevisedReceipt} from './resume-review-fixture.ts';
import {policyPath,policies} from './resume-policy.ts';
import {LocalIdentityService} from '../src/local-identity.ts';
import {tokenDigest} from '../src/local-identity-contract.ts';
import {LocalMachineService,SEARCH_METHODS} from '../src/local-machine.ts';
import {createLocalIdentityHandler} from '../src/local-identity-api.ts';
import {readLocalSession} from '../src/local-account-view.ts';
import {IdentityBrowserClient,localIdentityFixture} from './local-account-browser-fixture.ts';
import {ownedInput} from './resume-owned.ts';
import {upgradeFixture} from './resume-upgrade.ts';
import {provisionAuto} from './resume-journal-fixture.ts';
import {sourceBinding,type FirstPartySource,type Folder,type Repository} from './resume-assessment.ts';
import type {Grant} from './resume.ts';
import {enableAuto} from './resume-auto.ts';
import {decisionMachine,type Lifecycle} from './resume-client.ts';
import {unattendedDecisions} from './resume-native.ts';
import {privateClient} from './resume-client-fixture.ts';
import {buildDashboard} from '../scripts/build-dashboard.ts';
import {createResumeApplication,type ProjectProvision} from './resume-app.ts';
import {decisionPath} from './resume-session.ts';
import type {ResumeResult,PolicySummary} from './resume-contract.ts';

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
  async function enroll(label:string,write:boolean,search=true){
    const result=await owner.request('/auth/local/machines/enroll',{...scope,label,...(search?{approvedSearch:true}:{}),
      ceiling:write?['memory:capture','memory:read']:['memory:read'],consent:true,
      expiresAt:new Date(Date.now()+3600000).toISOString(),operationKey:randomUUID()});
    expect(result.status).toBe(201);
    return {id:String(result.body.machineId),secret:String(result.body.machineSecret),proof:machine.proof(String(result.body.machineSecret))};
  }
  const writer=await enroll('Writing device',true),reader=await enroll('Reading device',false);
  const other=await enroll('Ordinary device',true);
  const {accountId}=await identity.desktopOwner({source:'127.0.0.1',
    sessionDigest:tokenDigest('session',owner.cookies.get('__Host-allura_session')!)},owner.csrf,undefined);
  const policy:Grant['policy']={revision:1,requested:'Auto',enabled:true,rule:{above:0.72}};
  const context:Folder={...partition,folder:'archives',system:'test',category:'routine',policyRevision:1,
    audienceRevision:1,consentRevision:1,readers:[accountId],enabled:true,consent:true};
  const records=new Map<string,{source:FirstPartySource;binding:string}>();
  const principal=(await native.snapshot(loginName))!.principalId;
  const access=await provisionAuto(url,project,true);
  let scoring=true,granted=true,samples=20;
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
  const auth={context:{source:'127.0.0.1',sessionDigest:tokenDigest('session',owner.cookies.get('__Host-allura_session')!)},
    identity,csrf:owner.csrf,proof:writer.proof,consent:true};
  // The same authorized owner and device may participate in more than one
  // project. No enrollment derives access from the device's primary scope.
  stage='additional-grant';
  const extra=session.scopes.find(s=>s.workspaceId!==workspaceId&&s.capabilities.includes('memory:capture'))!;
  const target={groupId:extra.groupId,workspaceId:extra.workspaceId};
  const additional={...target,installationId:partition.installationId};
  const secondProject=JSON.stringify([additional.installationId,additional.groupId,additional.workspaceId]);
  const extraAccess=await provisionAuto(url,secondProject,true,true);
  const extraContext={...context,...additional,folder:'second-archive'};
  const item:FirstPartySource={sourceId:'vegetables',version:1,context:extraContext,title:'Second vegetable shipment',
    decision:'Use green crates for peppers.',why:'Keep shipments separate.',
    content:'Use green crates for peppers. Keep shipments separate.',state:'available',createdAt:Date.now(),
    principal:writer.id,author:accountId,readers:[accountId],firstParty:true,classification:'routine'};
  let live=true;
  const extraRepository:Repository={
    resolve(device,selection){
      if(device!==writer.id||selection.groupId!==target.groupId||selection.workspaceId!==target.workspaceId){return;}
      return {...additional,principal:device,device,kind:'agent',owner:accountId,account:accountId,accountRevision,
        coverage:'complete',policy,rights:['read','capture']};
    },
    folder:()=>extraContext,
    record:(_,ref)=>live&&ref.sourceId===item.sourceId&&ref.version===1?{source:item,binding:sourceBinding(item)}:undefined,
    audit(folder,before){
      const original=repository.audit(folder,before);
      return original&&{...original,context:extraContext};
    },
  };
  const extraOptions={partition:additional,device:writer.id,repository:extraRepository,key:extraAccess.key,
    locate:(_grant:Grant,system:string,content:string)=>live&&system===extraContext.system&&content===item.content?
      {sourceId:item.sourceId,version:1}:undefined};
  const setupTwo=new SQL(extraAccess.setup,{max:1});
  const verifyEnrollment=()=>enableAuto(setupTwo,{...extraOptions,machine},auth);
  try{
    await expect(verifyEnrollment()).rejects.toThrow();
    expect(await setupTwo`SELECT * FROM resume.auto`).toHaveLength(0);
    expect((await owner.request('/auth/local/machines/workspace/grant',{...target,machineId:writer.id,
      expectedGeneration:1,ceiling:['memory:read'],consent:true,operationKey:randomUUID()})).status).toBe(200);
    expect((await machine.capabilities(writer.proof,target)).ceiling).toEqual(['memory:read']);
    await expect(verifyEnrollment()).rejects.toThrow();
    expect(await setupTwo`SELECT * FROM resume.auto`).toHaveLength(0);
    expect((await owner.request('/auth/local/machines/workspace/revoke',{...target,machineId:writer.id,
      expectedGeneration:2,operationKey:randomUUID()})).status).toBe(200);
    expect((await owner.request('/auth/local/machines/workspace/grant',{...target,machineId:writer.id,
      expectedGeneration:3,approvedSearch:true,ceiling:['memory:capture','memory:read'],consent:true,operationKey:randomUUID()})).status).toBe(200);
    const caps=await machine.capabilities(writer.proof,target);
    expect(caps).toMatchObject({...target,machineId:writer.id});
    expect(caps.ceiling).toContain('memory:capture');
    stage='additional-enrollment';
    await verifyEnrollment();
    expect(await setupTwo`SELECT * FROM resume.auto`).toHaveLength(2);
  }finally{await setupTwo.close();}
  const setup=new SQL(access.setup,{max:1});
  try{
    const enrollment={...options,machine};
    await enableAuto(setup,enrollment,auth);
  }finally{await setup.close();}
  expect((await owner.request('/auth/local/logout',{})).status).toBe(204);
  expect((await owner.request('/auth/local/session')).status).toBe(401);
  let unavailable=false,disagree='';
  const reviews=reviewFixture(f,partition,accountId,writer,{
    afterRead(){if(unavailable){throw new Error('Review service unavailable');}},
  });
  const observe:Lifecycle=async(grant,link)=>{
    const row=await reviews.read(grant,link,AbortSignal.timeout(2000));
    if(!row){throw new Error('stale');}
    return {...row,submitted:link.proposalId===disagree||!!row.submission};
  };
  const db=new SQL(access.writer,{max:1}),readDb=new SQL(access.reader,{max:1});
  const settings=new SQL(access.policyUrl,{max:1});
  let fault:'consent'|'interruption'|undefined;
  // Observe the actual restricted INSERT result, then invalidate consent
  // before recheck or stop the handler strictly after the decision commits.
  const interrupted=new Proxy(settings,{get(target,key){
    if(key!=='begin'){return Reflect.get(target,key);}
    return async(work:SQL.TransactionContextCallback<unknown>)=>{
      let inserted=false;
      const result=await target.begin(tx=>work(new Proxy(tx,{apply(query,self,args){
        const pending=Reflect.apply(query,self,args);
        if(!String(args[0]?.[0]).includes('INSERT INTO resume.auto')){return pending;}
        return Promise.resolve(pending).then(rows=>{
          if(rows[0]?.kind==='policy'){
            inserted=true;
            if(fault==='consent'){context.consent=false;}
          }
          return rows;
        });
      }})));
      if(inserted&&fault==='interruption'){throw new Error('Stopped before activation');}
      return result;
    };
  }});
  try{
    stage='startup';
    const packaged=await Bun.file('release.json').exists();
    const dashboard=packaged?'dashboard':join(f.dir,'assets');
    if(!packaged){await buildDashboard(dashboard);}
    const offers=new WeakMap<Request,unknown>(),peers=new WeakMap<Request,string>();
    const start=(additionalProjects:readonly ProjectProvision[]=[])=>createResumeApplication({
      additionalProjects,
      store:native,config:f.config,peer:r=>peers.get(r)??'127.0.0.1',offer:r=>offers.get(r),
      dashboard,writer:db,reader:readDb,settings:fault?interrupted:settings,options,observe,reviews,
      human(account){
        if(!granted||account.accountId!==accountId||account.principalId!==principal){return;}
        return {...partition,account:accountId,principal,owner:accountId,device:'home',kind:'human',
          rights:['read','capture'],accountRevision,coverage:'complete',policy};
      },
    });
    let application=await start();
    const handler=(request:Request,offer?:unknown)=>{
      if(offer!==undefined){offers.set(request,offer);}
      return application(request);
    };
    const client=privateClient(handler,f.config.origin,scope);
    const ordinary=privateClient(handler,f.config.origin,scope,false);
    const later=new IdentityBrowserClient(handler,f.config.origin);
    function endpoint(browser:IdentityBrowserClient,path:string,fields:object={},headers:Record<string,string>={}){
      const body=JSON.stringify({...scope,requestId:randomUUID(),...fields});
      return browser.handler(new Request(f.config.origin+path,{method:'POST',body,
        headers:{'content-type':'application/json','content-length':String(Buffer.byteLength(body)),
          origin:f.config.origin,'sec-fetch-site':'same-origin','x-allura-csrf':browser.csrf,
          cookie:[...browser.cookies].map(([name,value])=>name+'='+value).join('; '),...headers}}));
    }
    async function read(fields:object={}){
      const response=await endpoint(later,decisionPath,fields);
      expect(response.status).toBe(200);
      return await response.json() as ResumeResult;
    }
    async function summary(){
      const response=await endpoint(later,policyPath);
      expect(response.status).toBe(200);
      const result=await response.json() as PolicySummary;
      expect(JSON.stringify(result).includes(writer.id)).toBe(false);
      expect(JSON.stringify(result).includes('proposal')).toBe(false);
      return result;
    }
    function register(sourceId:string,decision:string,why:string){
      const source:FirstPartySource={sourceId,decision,why,title:'Archive '+sourceId,version:1,
        content:decision+' '+why+' '.repeat(1510)+'Last bytes.',context:structuredClone(context),
        createdAt:Date.now(),state:'available',principal:writer.id,author:accountId,readers:[accountId],
        firstParty:true,classification:'routine'};
      records.set(sourceId,{source,binding:sourceBinding(source)});
      return {source,args:{content:source.content,source:'test',operation_key:randomUUID()}};
    }
    async function save(input:ReturnType<typeof register>,revision:number,state:string){
      const {response,writes}=await client(writer,'save_for_review',input.args);
      expect(writes).toBe(1);
      expect(response.status).toBe('verified');
      expect(response.policy.state).toBe(state);
      expect(response.policy.policyRevision).toBe(revision);
      return response;
    }
    const ask=(query:string)=>client(reader,'ask_allura',{query}).then(r=>r.response);
    stage='auto';
    const firstAuto=register('vegetables','Refrigerate the vegetables.','Cold storage prevents spoilage.');
    const firstSave=await save(firstAuto,1,'approved');
    const firstQuestion='Why should we keep vegetables in the refrigerator?';
    const firstAnswer=await ask(firstQuestion);
    expect(firstAnswer.decision.receiptId).toBe(firstSave.policy.receiptId);
    expect(firstAnswer.native).toBeNull();
    const before=register('before','Water the garden.','Dry soil.');
    scoring=false;
    for(let i=0;i<2;i++){await save(register('hold'+i,'Keep the files '+i+'.','Retention.'),1,'held');}
    scoring=true;
    const snapshots=policies(settings,{...options,machine});
    const initial=await snapshots.snapshot();
    const old=unattendedDecisions(db,{...options,machine,snapshot:initial});
    const log=()=>db`SELECT kind,operation,body::jsonb AS value FROM resume.auto WHERE kind IN ('policy','policy-start')
      ORDER BY operation,kind`;
    const baseline=await db`SELECT * FROM resume.auto WHERE kind IN ('enrollment','activation') ORDER BY kind`;
    expect(baseline.length).toBe(2);
    await login(later);
    expect((await read()).item).toEqual(firstAnswer.decision);
    const initialSummary=await summary();
    expect(initialSummary.groups).toEqual([{count:2,reason:'unscored'}]);
    expect(initialSummary.effective).toBe('Auto');
    expect(initialSummary.summary).toBe('complete');
    stage='score-recheck';
    samples=2;
    const low=register('low-at-capture','Store the cartons flat.','Protect the contents.');
    const lowSave=await old.save(writer.proof,scope,{content:low.source.content,metadata:{source:'test'},
      idempotency_key:low.args.operation_key});
    expect(lowSave.decision).toMatchObject({state:'held',reason:'below threshold',policyRevision:1});
    const originalHolds=[...initialSummary.groups,{reason:'below threshold' as const,count:1}];
    const originalEvents=await db`SELECT seq,operation,body,mac FROM resume.events ORDER BY seq`;
    for(const reason of ['current score unavailable','current score below threshold'] as const){
      scoring=reason==='current score below threshold';
      expect((await read()).item).toBeNull();
      const hidden=await summary();
      expect(hidden.summary).toBe('complete');
      expect(hidden.groups).toEqual([{reason,count:1},...originalHolds]);
      const checked=await client(writer,'check_saved_item',{id:firstSave.id});
      expect(checked.response.historical_policy).toEqual(firstSave.policy);
      expect(checked.response.policy).toBeNull();
    }
    scoring=true;
    samples=20;
    expect((await read()).item).toEqual(firstAnswer.decision);
    expect((await read({overview:true})).overview?.items).toEqual([firstAnswer.decision]);
    expect((await summary()).groups).toEqual(originalHolds);
    expect((await old.inspect(writer.proof,scope,low.args.operation_key)).receipt).toEqual(lowSave.decision);
    expect(await db`SELECT seq,operation,body,mac FROM resume.events ORDER BY seq`).toEqual(originalEvents);
    const alternate=session.scopes.find(s=>s.workspaceId!==workspaceId&&s.capabilities.includes('memory:read'))!;
    expect((await endpoint(later,policyPath,{groupId:alternate.groupId,workspaceId:alternate.workspaceId})).status).toBe(404);
    stage='provider-coverage';
    disagree=firstSave.id;
    const incomplete=await summary();
    expect(incomplete.summary).toBe('partial');
    expect(incomplete.groups).toEqual([]);
    expect((await read()).item).toBeNull();
    expect((await read({overview:true})).overview?.items).toEqual([]);
    expect((await endpoint(later,decisionPath,{evidence:{sourceId:'vegetables',version:1,receiptId:firstSave.policy.receiptId}})).status).toBe(409);
    const missing=await ask(firstQuestion);
    expect(missing.decision).toBeNull();
    expect(missing.decision_coverage).toBe('partial');
    disagree='';
    unavailable=true;
    const unavailableSummary=await summary();
    expect(unavailableSummary.summary).toBe('unavailable');
    expect(unavailableSummary.groups).toEqual([]);
    expect(unavailableSummary.effective).toBe('Auto');
    unavailable=false;
    stage='owner-rechecks';
    const change={revision:1,mode:'SOC 2',confirmation:initialSummary.confirmation};
    for(const fields of [{change:{...change,revision:2}},{change:{...change,confirmation:'0'.repeat(64)}}]){
      expect((await endpoint(later,policyPath,fields)).status).toBe(409);
    }
    expect((await endpoint(later,policyPath,{change,workspaceId:randomUUID()})).status).toBe(403);
    expect((await endpoint(later,policyPath,{change},{authorization:'Bearer invalid'})).status).toBe(403);
    expect((await endpoint(later,policyPath,{change},{'x-allura-csrf':'invalid'})).status).toBe(403);
    expect((await endpoint(later,policyPath,{change,actor:'human'})).status).toBe(400);
    context.consent=false;
    expect((await endpoint(later,policyPath,{change})).status).toBe(403);
    context.consent=true;
    granted=false;
    expect((await endpoint(later,policyPath,{change})).status).toBe(403);
    granted=true;
    fault='consent';
    application=await start();
    expect((await endpoint(later,policyPath,{change})).status).toBe(403);
    expect(context.consent).toBe(false);
    context.consent=true;
    fault=undefined;
    application=await start();
    expect(await log()).toHaveLength(0);
    expect((await later.request('/auth/local/logout',{})).status).toBe(204);
    await login(later);
    expect((await endpoint(later,policyPath,{change})).status).toBe(409);
    expect((await summary()).revision).toBe(1);
    expect((await later.request('/auth/local/logout',{})).status).toBe(204);
    // Simulate racing browser deliveries for the same confirmation and
    // drop the reply for the second switch. The app must only read back.
    let confirmations=0;
    const browserRequest=async(request:Request)=>{
      if(new URL(request.url).pathname===policyPath){
        const body=await request.clone().json() as {change?:{mode:string}};
        if(body.change){
          confirmations++;
          const duplicate=new Request(request.url,{method:'POST',headers:request.headers,body:await request.clone().arrayBuffer()});
          peers.set(duplicate,'127.0.0.3');
          peers.set(request,'127.0.0.3');
          // Prove that even a review outage cannot block turning Auto off.
          unavailable=confirmations===1;
          const results=await Promise.all([handler(request),handler(duplicate)]);
          unavailable=false;
          expect(results.map(r=>r.status).sort()).toEqual([200,409]);
          return body.change.mode==='Auto'?new Response(null,{status:503}):results.find(r=>r.ok)!;
        }
      }
      peers.set(request,'127.0.0.3');
      return handler(request);
    };
    const signIn={origin:f.config.origin,loginName,password,choice:groupId+'/'+workspaceId};
    stage='settings-soc';
    // Run a real save through admission, pause after its transaction and
    // change policy before the attempt. The original reservation survives.
    const race=register('racing','Rotate the stock.','Keep items fresh.');
    const fixedRace=register('fixed-racing','Reorder inventory.','Avoid shortages.');
    let fixedPaused=false;
    const fixedDb=new Proxy(db,{get(target,key){
      if(key!=='begin'||fixedPaused){return Reflect.get(target,key);}
      return async(work:SQL.TransactionContextCallback<unknown>)=>{
        const result=await target.begin(work);
        fixedPaused=true;
        expect(await switchMode(f.dir,browserRequest,signIn,'SOC 2',firstAuto.source.decision)).toBeGreaterThan(10);
        return result;
      };
    }});
    const fixed=unattendedDecisions(fixedDb,{...options,machine});
    let paused=false;
    const pausedDb=new Proxy(db,{get(target,key){
      if(key!=='begin'||paused){return Reflect.get(target,key);}
      return async(work:SQL.TransactionContextCallback<unknown>)=>{
        const result=await target.begin(work);
        paused=true;
        await expect(fixed.save(writer.proof,scope,{content:fixedRace.source.content,metadata:{source:'test'},
          idempotency_key:fixedRace.args.operation_key})).rejects.toThrow('stale');
        return result;
      };
    }});
    const racing=unattendedDecisions(pausedDb,{...options,machine,snapshot:initial});
    await expect(racing.save(writer.proof,scope,{content:race.source.content,metadata:{source:'test'},
      idempotency_key:race.args.operation_key})).rejects.toThrow('stale');
    expect(paused&&fixedPaused).toBe(true);
    const fixedTrace=await db`SELECT kind FROM resume.auto WHERE operation=${fixedRace.args.operation_key}`;
    expect(fixedTrace.length).toBe(1);
    expect(fixedTrace[0].kind).toBe('admission');
    expect(confirmations).toBe(1);
    const trace=await db`SELECT kind FROM resume.auto WHERE operation=${race.args.operation_key}`;
    expect(trace.length).toBe(1);
    expect(trace[0].kind).toBe('admission');
    expect((await client(writer,'save_for_review',race.args)).response.status).not.toBe('verified');
    application=await start();
    const activated=await snapshots.snapshot();
    expect(activated.cutoff).toBeGreaterThan(initial.cutoff);
    expect(activated.policy.requested).toBe('SOC 2');
    expect(activated.policy.rule).toBeNull();
    expect(await log()).toHaveLength(2);
    expect((await client(writer,'save_for_review',before.args)).response.status).not.toBe('verified');
    const after=register('after','Wash the fruit.','Clean produce.');
    await expect(old.save(writer.proof,scope,{content:after.source.content,metadata:{source:'test'},
      idempotency_key:after.args.operation_key})).rejects.toThrow('stale');
    expect(await db`SELECT kind FROM resume.auto WHERE operation=${after.args.operation_key}`).toHaveLength(0);
    const historical=await client(writer,'check_saved_item',{id:firstSave.id});
    expect(historical.response.policy).toBeNull();
    expect(historical.response.historical_policy).toEqual(firstSave.policy);
    expect((await ask(firstQuestion)).decision).toBeNull();
    stage='soc';
    const second=register('rail','Take the train to London.','Rail travel avoids traffic congestion.');
    const saved=await save(second,2,'held');
    const question='Why should we travel to London by train?';
    expect((await ask(question)).decision).toBeNull();
    await login(later);
    expect((await summary()).groups).toContainEqual({count:1,reason:'awaiting submission'});
    expect((await read({overview:true})).overview?.items).toHaveLength(0);
    expect((await endpoint(later,decisionPath,{evidence:{sourceId:'vegetables',version:1,receiptId:firstSave.policy.receiptId}})).status).toBe(409);
    expect((await endpoint(later,policyPath,{change})).status).toBe(409);
    const content=second.source.content;
    const params=new URLSearchParams({group_id:groupId,workspace_id:workspaceId});
    const route=(name:string)=>'/auth/local/workspace/review/'+name+'?'+params;
    const review={proposalId:saved.id,version:1};
    const approve={...review,eventId:saved.native.eventId,operationKey:randomUUID(),
      decision:'approve',rationale:'Read all produce storage evidence, including the final bytes.'};
    const reviewer=new IdentityBrowserClient(request=>{
      peers.set(request,'127.0.0.2');
      return application(request);
    },f.config.origin);
    const invite=await later.request('/auth/local/invitations',{...scope,recipientLabel:'Peer reviewer',
      capabilities:['memory:read','review:approve','review:read'],expectedGrantRevision:0,operationKey:randomUUID()});
    expect(invite.status).toBe(201);
    const invitationProof=invite.body.invitationProof;
    expect((await reviewer.context('invitation')).status).toBe(200);
    const preview=await reviewer.request('/auth/local/invitations/preview',{invitationProof});
    expect(preview.status).toBe(200);
    const credentials={loginName:'reviewer',passphrase:'Synthetic peer '+randomBytes(24).toString('hex')+'!'};
    expect((await reviewer.request('/auth/local/invitations/consent',{invitationProof,...credentials,
      reviewedInvitationId:preview.body.invitationId,reviewedProposalRevision:preview.body.proposalRevision,
      reviewedProposalDigest:preview.body.proposalDigest,reviewedProposalFormat:preview.body.proposalFormat,
      choice:'accept',displayName:'Peer reviewer'})).status).toBe(202);
    const invitation=await later.request('/auth/local/invitations/'+invite.body.invitationId);
    expect((await later.request('/auth/local/invitations/confirm',{invitationId:invite.body.invitationId,
      expectedRevision:invitation.body.revision,operationKey:randomUUID()})).status).toBe(200);
    expect((await reviewer.context('login')).status).toBe(200);
    expect((await reviewer.request('/auth/local/login',credentials)).status).toBe(200);
    const account=await reviewer.request('/auth/local/session');
    const recovery=await reviewer.request('/auth/local/recovery-kit/issue',{
      expectedAccountRevision:account.body.accountRevision,operationKey:randomUUID()});
    expect(recovery.status).toBe(201);
    expect((await reviewer.request('/auth/local/recovery-kit/acknowledge',{
      kitId:recovery.body.kitId,expectedRevision:recovery.body.revision})).status).toBe(200);
    stage='submission';
    expect((await reviewer.request(route('inspect'),review)).status).toBe(404);
    expect((await reviewer.request(route('decide'),approve)).status).toBe(404);
    expect((await later.request(route('submit'),{...review,version:2})).status).toBe(404);
    const submission=await later.request(route('submit'),review);
    expect(submission.status).toBe(200);
    expect(submission.body.outcome).toBe('submitted');
    expect((await later.request(route('inspect'),review)).status).toBe(404);
    expect((await later.request(route('decide'),approve)).status).toBe(404);
    expect((await reviewer.request(route('inspect'),{...review,version:2})).status).toBe(404);
    const evidence=await reviewer.request(route('inspect'),review);
    expect(evidence.status).toBe(200);
    expect(evidence.body.content===content&&content.length>1490).toBe(true);
    expect(evidence.body.eventId).toBe(saved.native.eventId);
    expect((await reviewer.request(route('decide'),{...approve,eventId:randomUUID()})).status).toBe(400);
    expect((await reviewer.request(route('decide'),{...approve,version:2})).status).toBe(404);
    expect((await endpoint(reviewer,policyPath)).status).toBe(403);
    expect((await summary()).groups).toContainEqual({count:1,reason:'independent review'});
    expect((await ask(question)).decision).toBeNull();
    const approved=await reviewer.request(route('decide'),approve);
    expect(approved.status).toBe(200);
    const receiptId=approved.body.receipt_id as string;
    expect((await summary()).groups).toEqual([{count:1,reason:'historical automation'},...originalHolds]);
    expect((await reviewer.request('/auth/local/logout',{})).status).toBe(204);
    expect((await later.request('/auth/local/logout',{})).status).toBe(204);
    stage='soc-read';
    application=await start();
    const answer=await ask(question);
    expect(answer.decision.actor).toBe('human');
    expect(answer.decision.receiptId).toBe(receiptId);
    expect(answer.decision.policyRevision).toBe(2);
    expect(answer.requested).toBe('SOC 2');
    const untouched=register('hold-soc','Archive the invoices.','Yearly records.');
    const stillHeld=await save(untouched,2,'held');
    const oldInput=register('old','Save a new invoice.','Records.');
    stage='settings-auto';
    expect(await switchMode(f.dir,browserRequest,signIn,'Auto',second.source.decision)).toBeGreaterThan(10);
    application=await start();
    expect(confirmations).toBe(2);
    const restored=await snapshots.snapshot();
    expect(restored.cutoff).toBeGreaterThan(activated.cutoff);
    expect(restored.policy).toEqual({...policy,revision:3});
    const decisions=await log();
    expect(decisions).toHaveLength(4);
    expect(decisions.filter((r:{kind:string})=>r.kind==='policy').map((r:{value:{requested:string}})=>r.value.requested))
      .toEqual(['SOC 2','Auto']);
    expect(await db`SELECT * FROM resume.auto WHERE kind IN ('enrollment','activation') ORDER BY kind`).toEqual(baseline);
    expect((await client(writer,'save_for_review',oldInput.args)).response.status).not.toBe('verified');
    expect((await client(writer,'check_saved_item',{id:stillHeld.id})).response.historical_policy).toEqual(stillHeld.policy);
    stage='historical';
    const preserved=await ask(question);
    expect(preserved.effective).toBe('Auto');
    expect(preserved.decision).toEqual(answer.decision);
    expect((await client(writer,'check_saved_item',{id:saved.id})).response.approval).toEqual(answer.decision);
    expect((await ask(firstQuestion)).decision).toBeNull();
    stage='fresh-auto';
    const third=register('coffee','Grind coffee beans before brewing.','Freshly ground coffee has better flavor.');
    const next=await save(third,3,'approved');
    const latest=await ask('Why should coffee beans be ground just before brewing?');
    expect(latest.decision.receiptId).toBe(next.policy.receiptId);
    expect(latest.decision.actor).toBe('policy');
    expect(latest.effective).toBe('Auto');
    await login(later);
    expect((await read()).item).toEqual(latest.decision);
    expect((await read({overview:true})).overview?.items).toEqual([latest.decision,answer.decision]);
    const exact={evidence:{sourceId:'rail',version:1,receiptId}};
    expect((await read(exact)).item?.content===content).toBe(true);
    expect((await summary()).groups).toContainEqual({reason:'awaiting submission',count:1});
    untouched.source.state='withdrawn';
    const suppressed=await summary();
    expect(suppressed.summary).toBe('partial');
    expect(suppressed.groups).toEqual([]);
    stage='withdrawn';
    second.source.state='withdrawn';
    expect((await read({overview:true})).overview?.items).toEqual([latest.decision]);
    expect((await endpoint(later,decisionPath,exact)).status).toBe(409);
    for(const caller of [client,ordinary]){
      const hidden=await caller(other,'ask_allura',{query:'London'});
      expect(hidden.response.items).toHaveLength(0);
      expect((await caller(writer,'check_saved_item',{id:saved.id})).response.error).toBe('action_rejected');
    }
    stage='revised-auto';
    const scoped=decisionMachine(native,f.config,db,options,observe,()=>true,reviews,undefined,snapshots.snapshot);
    const prior=await verifyRevisedReceipt({f,scope,writer,reader,service:scoped,
      id:next.id,producer:principal,state:'approved'});
    expect((await read({overview:true})).overview?.items).toHaveLength(0);
    expect((await endpoint(later,decisionPath,{evidence:{sourceId:third.source.sourceId,
      version:1,receiptId:next.policy.receiptId}})).status).toBe(409);
    const revisedSearch=await scoped.approvedSearch(reader.proof,scope,'fresh coffee',5);
    const observed=(revisedSearch as Record<symbol,unknown>)[SEARCH_METHODS] as {decisions:{item:unknown}};
    expect(observed.decisions.item).toBeNull();
    disagree=next.id;
    await expect(prior()).rejects.toThrow();
    disagree='';
    expect((await prior()).pending).toMatchObject({currentVersion:2});
    stage='interrupted-activation';
    const current=await summary();
    fault='interruption';
    application=await start();
    const pending=await endpoint(later,policyPath,{change:{mode:'SOC 2',revision:3,confirmation:current.confirmation}});
    expect(pending.status).toBe(503);
    fault=undefined;
    application=await start();
    const held=await summary();
    expect(held.effective).toBe('Held');
    expect(held.requested).toBe('SOC 2');
    expect(held.revision).toBe(4);
    expect(held.summary).toBe('held');
    expect(held.groups).toHaveLength(0);
    const pendingLedger=await log();
    expect(pendingLedger.length).toBe(5);
    expect(pendingLedger[4].kind).toBe('policy');
    expect((await endpoint(later,decisionPath)).status).toBe(409);
    expect((await client(reader,'ask_allura',{query:firstQuestion})).response.error).toBeDefined();
    const heldInput=register('during-gap','Audit the supplies.','Quarter-end.');
    expect((await client(writer,'save_for_review',heldInput.args)).response.error).toBeDefined();
    const privateItem=await later.request('/auth/local/pending/'+next.id+'?'+params);
    expect(privateItem.status).toBe(200);
    expect(privateItem.body.pending).toMatchObject({id:next.id,state:'pending'});
    expect((await later.request('/auth/local/logout',{})).status).toBe(204);
    stage='held-recovery';
    expect(await switchMode(f.dir,browserRequest,signIn,'SOC 2','',true)).toBeGreaterThan(10);
    application=await start();
    const active=await snapshots.snapshot();
    expect(active.policy.revision).toBe(4);
    expect(active.cutoff).toBeGreaterThan(heldInput.source.createdAt);
    const journal=await log();
    expect(journal.length).toBe(6);
    expect(journal[4]).toEqual(pendingLedger[4]);
    expect(journal[5].kind).toBe('policy-start');
    expect((await client(writer,'save_for_review',heldInput.args)).response.error).toBeDefined();
    await save(register('after-gap','Review the stock.','Quarter-end count.'),4,'held');
    await login(later);
    stage='additional-startup';
    const writeTwo=new SQL(extraAccess.writer,{max:1}),readTwo=new SQL(extraAccess.reader,{max:1});
    const settingsTwo=new SQL(extraAccess.policyUrl,{max:1});
    try{
      const reviewTwo=reviewFixture(f,additional,accountId,writer);
      let ownerAccess=true;
      const projectTwo:ProjectProvision={
        writer:writeTwo,reader:readTwo,settings:settingsTwo,options:extraOptions,reviews:reviewTwo,
        async observe(grant,link){
          const row=await reviewTwo.read(grant,link,AbortSignal.timeout(2000));
          if(!row){throw new Error('stale');}
          return {...row,submitted:!!row.submission};
        },
        human(account){
          if(!ownerAccess||account.accountId!==accountId||account.principalId!==principal){return;}
          return {...additional,account:accountId,principal,owner:accountId,device:'home',kind:'human',
            rights:['read','capture'],accountRevision,coverage:'complete',policy};
        },
      };
      const invalid=[
        {...projectTwo,writer:db},{...projectTwo,reader:settings},{...projectTwo,settings:readDb},
        {...projectTwo,options:{...extraOptions,partition}},
        {...projectTwo,options:{...extraOptions,partition:{...additional,installationId:randomUUID()}}},
        {...projectTwo,options:{...extraOptions,partition:{...additional,groupId:''}}},
        {...projectTwo,options:{...extraOptions,repository:{...extraRepository,audit:undefined}}},
        {...projectTwo,options:{...extraOptions,snapshot:initial}},
      ];
      for(const bad of invalid){await expect(start([bad as ProjectProvision])).rejects.toThrow();}
      await expect(start([projectTwo,projectTwo])).rejects.toThrow();
      const selected=[projectTwo];
      application=await start(selected);
      selected.length=0;
      const secondClient=privateClient(handler,f.config.origin,target);
      const secondSummary=async()=>{
        const response=await endpoint(later,policyPath,target);
        expect(response.status).toBe(200);
        return await response.json() as PolicySummary;
      };
      stage='additional-policy';
      const main=await summary(),otherPolicy=await secondSummary();
      expect(main).toMatchObject({...scope,effective:'SOC 2',revision:4});
      expect(otherPolicy).toMatchObject({...target,effective:'Auto',revision:1,folder:extraContext.folder});
      const beforeTwo=await read(target);
      expect(beforeTwo.item).toBeNull();
      expect((await endpoint(later,policyPath,{...target,change:{
        revision:1,mode:'SOC 2',confirmation:main.confirmation}})).status).toBe(409);
      expect((await secondSummary()).revision).toBe(1);
      const primaryRows=await db`SELECT project,seq,mac FROM resume.events ORDER BY seq`;
      expect(primaryRows.length).toBeGreaterThan(0);
      expect(await readTwo`SELECT project FROM resume.events`).toHaveLength(0);
      stage='additional-save';
      item.createdAt=Date.now();
      // Same device, source id and operation key. The source and decision belong to this project alone.
      const input={...firstAuto.args,content:item.content};
      const secondSave=await secondClient(writer,'save_for_review',input);
      expect(secondSave.writes).toBe(1);
      const savedTwo=secondSave.response;
      expect(savedTwo).toMatchObject({status:'verified',policy:{state:'approved',policyRevision:1}});
      expect(savedTwo.id).not.toBe(firstSave.id);
      expect(savedTwo.policy.receiptId).not.toBe(firstSave.policy.receiptId);
      expect((await secondClient(writer,'check_saved_item',{id:savedTwo.id})).response.original_excerpt).toBe(item.content);
      expect((await client(writer,'check_saved_item',{id:savedTwo.id})).response.status).not.toBe('verified');
      expect((await secondClient(writer,'check_saved_item',{id:firstSave.id})).response.status).not.toBe('verified');
      const found=await secondClient(writer,'ask_allura',{query:'Which crates are used to ship peppers?'});
      expect(found.response.decision).toMatchObject({receiptId:savedTwo.policy.receiptId,decision:item.decision});
      expect((await read(target)).item).toEqual(found.response.decision);
      expect(JSON.stringify(await read({overview:true}))).not.toContain(savedTwo.policy.receiptId);
      expect(await db`SELECT project,seq,mac FROM resume.events ORDER BY seq`).toEqual(primaryRows);
      const rows=await readTwo`SELECT DISTINCT project FROM resume.events`;
      expect(rows).toHaveLength(1);
      expect(rows[0].project).toBe(secondProject);
      stage='additional-restart';
      application=await start([projectTwo]);
      expect((await secondClient(writer,'save_for_review',input)).response.id).toBe(savedTwo.id);
      expect((await read(target)).item).toEqual(found.response.decision);
      expect((await secondSummary()).effective).toBe('Auto');
      expect((await summary()).effective).toBe('SOC 2');
      ownerAccess=false;
      expect((await endpoint(later,decisionPath,target)).status).toBe(403);
      expect((await endpoint(later,policyPath,target)).status).toBe(403);
      expect((await summary()).revision).toBe(4);
      ownerAccess=true;
      stage='additional-withdrawal';
      live=false;
      expect((await read(target)).item).toBeNull();
      const hidden=await secondClient(writer,'ask_allura',{query:'Which crates are used to ship peppers?'});
      expect(hidden.response.decision).toBeNull();
      expect(hidden.response.decision_coverage).toBe('partial');
      expect(JSON.stringify(hidden.response)).not.toContain(item.decision);
      stage='additional-change';
      const last=await secondSummary();
      const change=await endpoint(later,policyPath,{...target,change:{
        revision:last.revision,mode:'SOC 2',confirmation:last.confirmation}});
      expect(change.status).toBe(200);
      application=await start([projectTwo]);
      expect(await secondSummary()).toMatchObject({...target,revision:2,effective:'SOC 2'});
      expect((await read(target)).item).toBeNull();
      expect((await summary()).revision).toBe(4);
      expect(await log()).toEqual(journal);
    }finally{
      await settingsTwo.close();
      await readTwo.close();
      await writeTwo.close();
    }
    application=await start();
    stage='primary-revocations';
    expect((await later.request('/auth/local/machines/revoke',{machineId:reader.id,operationKey:randomUUID()})).status).toBe(200);
    expect((await client(reader,'ask_allura',{query:question})).failure).toBe(401);
    expect((await later.request('/auth/local/machines/revoke',{machineId:writer.id,operationKey:randomUUID()})).status).toBe(200);
    expect((await endpoint(later,policyPath)).status).toBe(403);
    expect((await later.request('/auth/local/logout',{})).status).toBe(204);
    expect((await endpoint(later,policyPath)).status).toBe(403);
  }finally{await settings.close();await readDb.close();await db.close();}
}
test('052 owner policy and prospective unattended saves',async()=>{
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
    const line=error instanceof Error?error.stack?.match(/resume-policy-worker\.test\.ts:(\d+):/)?.[1]:undefined;
    console.error('safe-stage: '+stage+(line?'-'+line:''));
    throw new Error('Policy check failed');
  }
},120_000);

async function switchMode(directory:string,handler:(r:Request)=>Promise<Response>,
  account:{origin:string;loginName:string;password:string;choice:string},mode:string,decision:string,recover=false){
  const cert=join(directory,'browser.pem'),key=join(directory,'browser-key.pem');
  const tls=Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,
    '-out',cert,'-days','1','-subj','/CN=allura.home.arpa','-addext','subjectAltName=DNS:allura.home.arpa'],{stdout:'pipe',stderr:'pipe'});
  if(tls.exitCode!==0){throw new Error('TLS unavailable');}
  const publicKey=new X509Certificate(await Bun.file(cert).text()).publicKey;
  const spki=createHash('sha256').update(publicKey.export({type:'spki',format:'der'})).digest('base64');
  const server=Bun.serve({hostname:'127.0.0.1',port:0,tls:{cert:Bun.file(cert),key:Bun.file(key)},fetch:handler,
    maxRequestBodySize:8192,idleTimeout:10,error:()=>new Response(null,{status:503})});
  try{
    return await runBrowserScenario({...account,port:server.port,spki,mode,decision,recover},{},async({page,expect,data})=>{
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
        if(!data.recover){await expect(page.locator('.ux-resume h2')).toHaveText(data.decision);}
        else{await expect(page.locator('.ux-resume')).toContainText('Check this workspace again.');}
        await button('Settings').click();
        await expect(button('Policies and roles')).toBeVisible();
        await button('Memory policy').click();
        const panel=page.getByRole('region',{name:'Memory policy',exact:true});
        const prior=data.recover?'Held':data.mode==='Auto'?'SOC 2':'Auto';
        await expect(panel).toContainText('Effective '+prior);
        await expect(panel).toContainText('Source folder · archives');
        if(data.recover){await expect(panel).toContainText('Finish activation to check exceptions.');}
        else{await expect(panel).toContainText('2 · No score at capture');}
        for(const width of [1440,820,390]){
          await page.setViewportSize({width,height:900});
          await expect(panel).toBeVisible();
          expect(await page.locator('html').evaluate(el=>(el as {scrollWidth:number}).scrollWidth)).toBeLessThanOrEqual(width);
        }
        const selected=panel.getByRole('radio',{checked:true});
        if(!data.recover){
          await selected.focus();
          await page.keyboard.press('ArrowRight');
        }else{await expect(selected).toBeDisabled();}
        await expect(panel.getByRole('radio',{name:new RegExp('^'+data.mode)})).toBeChecked();
        await button('Review change').press('Enter');
        await expect(button('Cancel')).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(button('Review change')).toBeFocused();
        await expect(panel).toContainText('Effective '+prior);
        await button('Review change').press('Enter');
        await button('Confirm '+data.mode).press('Enter');
        await expect(panel).toContainText(data.mode==='Auto'?'Current settings checked. No change was retried.':'Memory policy saved.');
        await expect(panel).toContainText('Effective '+data.mode);
        await expect(panel.getByRole('status')).toBeFocused();
        if(data.mode==='SOC 2'&&!data.recover){
          await expect(panel).toContainText('Bahari is unavailable.');
          await expect(panel.getByText(/No verified exceptions/)).toHaveCount(0);
          await button('Check current policy').press('Enter');
          await expect(panel).toContainText('1 · Earlier automatic approval');
          await expect(panel.getByRole('status')).toBeFocused();
        }
        const other=choices.find(value=>value!==data.choice)!;
        // The actual reply has completed. Defer only its delivery to
        // React until the workspace boundary has been destroyed.
        type Late={fetch:(url:string,init?:RequestInit)=>Promise<Response>;releasePolicy?:()=>void};
        await page.evaluate(()=>{
          const target=globalThis as unknown as Late;
          const original=target.fetch;
          target.fetch=async(...args)=>{
            const response=await original.apply(globalThis,args);
            if(response.url.endsWith('/memory-policy')){
              const clone=new Response(await response.arrayBuffer(),{status:response.status});
              await new Promise<void>(resolve=>{target.releasePolicy=resolve;});
              return clone;
            }
            return response;
          };
        });
        await button('Check current policy').click();
        await page.waitForFunction(()=>!!(globalThis as unknown as Late).releasePolicy);
        await picker.selectOption(other);
        await expect(panel).toHaveCount(0);
        await page.evaluate(()=>(globalThis as unknown as Late).releasePolicy!());
        await expect(page.getByText(/No score at capture/)).toHaveCount(0);
        await button('Sign out').click();
        await button('Sign in').waitFor();
        await expect(page.getByText(/No score at capture/)).toHaveCount(0);
      }finally{await page.goto('about:blank');}
    });
  }finally{await server.stop(true);}
}
