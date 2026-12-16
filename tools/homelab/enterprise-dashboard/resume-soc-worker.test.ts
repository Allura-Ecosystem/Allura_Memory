import {reviewFixture,verifyRevisedReceipt} from './resume-review-fixture.ts';
// Private synthetic fixture. The authority can inspect native evidence.
// Application connections retain the pilot role and journal RLS.
import {SQL} from 'bun';
import {test,expect} from 'bun:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {LocalIdentityService} from '../src/local-identity.ts';
import {tokenDigest} from '../src/local-identity-contract.ts';
import {approvedLocalEmbedder} from '../src/embedding.ts';
import {LocalMachineService,SEARCH_METHODS} from '../src/local-machine.ts';
import {createLocalIdentityHandler} from '../src/local-identity-api.ts';
import {readLocalSession} from '../src/local-account-view.ts';
import {normalizeCapture,captureDigest} from '../src/capture.ts';
import {IdentityBrowserClient,localIdentityFixture} from './local-account-browser-fixture.ts';
import {ownedInput} from './resume-owned.ts';
import {upgradeFixture} from './resume-upgrade.ts';
import {provisionAuto} from './resume-journal-fixture.ts';
import {sourceBinding,type FirstPartySource,type Folder,type Repository} from './resume-assessment.ts';
import type {Grant} from './resume.ts';
import {enableAuto,enableIndependentReview} from './resume-auto.ts';
import {decisionMachine,type Lifecycle,type ReviewEvidence,type Reviews} from './resume-client.ts';
import {unattendedDecisions} from './resume-native.ts';
import {privateClient} from './resume-client-fixture.ts';
import {buildDashboard} from '../scripts/build-dashboard.ts';
import {createResumeApplication} from './resume-app.ts';
import {decisionPath} from './resume-session.ts';
import type {ResumeResult} from './resume-contract.ts';
import {browserProof} from './resume-app-fixture.ts';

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
  const policy:Grant['policy']={revision:1,requested:'SOC 2',enabled:true,rule:null};
  const context:Folder={...partition,folder:'archives',system:'test',category:'routine',policyRevision:1,
    audienceRevision:1,consentRevision:1,readers:[accountId],enabled:true,consent:true};
  const records=new Map<string,{source:FirstPartySource;binding:string}>();
  const principal=(await native.snapshot(loginName))!.principalId;
  const access=await provisionAuto(url,project);
  let audits=0,accountRevision=session.accountRevision;
  const repository:Repository={
    resolve(device,target){
      if(target.groupId!==groupId||target.workspaceId!==workspaceId||![writer.id,reader.id,other.id].includes(device)){return;}
      return {...partition,principal:device,device,kind:'agent',owner:accountId,account:accountId,accountRevision,
        coverage:'complete',policy,rights:device===reader.id?['read']:['read','capture']};
    },
    folder:()=>context,
    record:(_,ref)=>ref.version===1?records.get(ref.sourceId):undefined,
    audit:()=>{audits++;throw new Error('No scoring');},
  };
  const options={partition,device:writer.id,repository,key:access.key,mode:'SOC 2' as const,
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
    await expect(enableAuto(setup,enrollment,auth)).rejects.toThrow();
    await expect(enableIndependentReview(setup,enrollment,{...auth,consent:false})).rejects.toThrow();
    expect((await setup`SELECT kind FROM resume.auto`).length).toBe(0);
    await enableIndependentReview(setup,enrollment,auth);
    expect((await setup`SELECT kind FROM resume.auto ORDER BY kind`).map((r:{kind:string})=>r.kind)).toEqual(['activation','enrollment']);
    policy.requested='Auto';policy.rule={above:0.7};
    const automatic={partition,repository,key:access.key,device:writer.id,machine,locate:options.locate};
    await expect(enableAuto(setup,automatic,auth)).rejects.toThrow();
    policy.requested='SOC 2';policy.rule=null;
  }finally{await setup.close();}
  expect((await owner.request('/auth/local/logout',{})).status).toBe(204);
  expect((await owner.request('/auth/local/session')).status).toBe(401);
  let change:((row:ReviewEvidence)=>void)|undefined;
  let afterHits:(()=>void)|undefined;
  let afterRead:(()=>void|Promise<void>)|undefined;
  type Hits=Awaited<ReturnType<Reviews['hits']>>;
  let changeHits:((rows:Hits)=>void)|undefined;
  const reviews=reviewFixture(f,partition,accountId,writer,{
    change:row=>change?.(row),changeHits:rows=>changeHits?.(rows),afterRead:()=>afterRead?.(),afterHits:()=>afterHits?.(),
  });
  const observe:Lifecycle=async(grant,link)=>{
    const row=await reviews.read(grant,link,AbortSignal.timeout(2000));
    if(!row){throw new Error('stale');}
    return {...row,submitted:!!row.submission};
  };
  const db=new SQL(access.writer,{max:1}),readDb=new SQL(access.reader,{max:1});
  try{
    stage='startup';
    const packaged=await Bun.file('release.json').exists();
    const dashboard=packaged?'dashboard':join(f.dir,'assets');
    if(!packaged){await buildDashboard(dashboard);}
    const offers=new WeakMap<Request,unknown>(),peers=new WeakMap<Request,string>();
    const application=await createResumeApplication({
      store:native,config:f.config,peer:r=>peers.get(r)??'127.0.0.1',offer:r=>offers.get(r),
      dashboard,writer:db,reader:readDb,options,observe,reviews,
      human(account){
        if(account.accountId!==accountId||account.principalId!==principal){return;}
        return {...partition,account:accountId,principal,owner:accountId,device:'home',kind:'human',
          rights:['read'],accountRevision,coverage:'complete',policy};
      },
    });
    const handler=(request:Request,offer?:unknown)=>{
      if(offer!==undefined){offers.set(request,offer);}
      return application(request);
    };
    const client=privateClient(handler,f.config.origin,scope);
    const ordinary=privateClient(handler,f.config.origin,scope,false);
    const legacy=decisionMachine(native,f.config,db,options,observe,()=>false,reviews);
    const decisions=decisionMachine(native,f.config,db,options,observe,()=>true,reviews);
    const details={owner:'Produce team',change:'Moved vegetables from the shelf to the refrigerator.',
      blocker:'Waiting for the new storage bins.',next:'Label the bins before the next delivery.'};
    const decision='Refrigerate the vegetables.',why='Cold storage prevents spoilage.';
    const content=[decision,why,...Object.values(details)].join(' ')+' '.repeat(1510)+'Last bytes.';
    const source:FirstPartySource={...details,decision,why,content,title:'Produce notes',sourceId:'produce',version:1,
      author:accountId,principal:writer.id,readers:[accountId],state:'available',firstParty:true,
      classification:'routine',createdAt:Date.now(),context:structuredClone(context)};
    records.set(source.sourceId,{source,binding:sourceBinding(source)});
    const query={query:'Why should we keep vegetables in the refrigerator?'};
    const ask=()=>client(reader,'ask_allura',query).then(r=>r.response);
    const args={content,source:'test',operation_key:randomUUID()};
    stage='empty';
    const empty=await ask();
    expect(empty.requested).toBe('SOC 2');
    expect(empty.effective).toBe('SOC 2');
    expect(empty.decision).toBeNull();
    stage='pending';
    const {response:saved,writes}=await client(writer,'save_for_review',args);
    expect(writes).toBe(1);
    expect(saved.status).toBe('verified');
    expect(saved.state).toBe('pending');
    expect(saved.policy.actor).toBe('agent');
    expect(saved.policy.state).toBe('held');
    expect(saved.policy.reason).toBe('independent review');
    expect(saved.approval).toBeUndefined();
    expect(saved.native.digest===captureDigest(scope,writer.id,normalizeCapture({
      content,idempotency_key:args.operation_key,metadata:{source:args.source}}))).toBe(true);
    expect((await client(writer,'save_for_review',args)).response).toEqual(saved);
    const check={id:saved.id};
    const privateRead=()=>client(writer,'check_saved_item',check).then(r=>r.response);
    expect((await privateRead()).policy).toEqual(saved.policy);
    expect((await client(reader,'check_saved_item',check)).response.error).toBe('action_rejected');
    expect((await db`SELECT seq FROM resume.events`).length).toBe(1);
    const noAnswer=await ask();
    expect(noAnswer.status).toBe('no_approved_match');
    expect(noAnswer.decision).toBeNull();
    const home=(browser:IdentityBrowserClient,fields:object={},headers:Record<string,string>={})=>{
      const body=JSON.stringify({...scope,requestId:randomUUID(),...fields});
      return browser.handler(new Request(f.config.origin+decisionPath,{method:'POST',body,
        headers:{'content-type':'application/json','content-length':String(Buffer.byteLength(body)),
          origin:f.config.origin,'sec-fetch-site':'same-origin','x-allura-csrf':browser.csrf,
          cookie:[...browser.cookies].map(([name,value])=>name+'='+value).join('; '),...headers}}));
    };
    stage='review-login';
    const later=new IdentityBrowserClient(handler,f.config.origin);
    await login(later);
    const read=async(fields:object={})=>{
      const response=await home(later,fields);
      expect(response.status).toBe(200);
      return await response.json() as ResumeResult;
    };
    async function absent(){
      const result=await read();
      expect(result.requested).toBe('SOC 2');
      expect(result.effective).toBe('SOC 2');
      expect(result.item).toBeNull();
      expect((await read({overview:true})).overview).toEqual({items:[],links:[]});
    }
    await absent();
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
    expect((await ask()).decision).toBeNull();
    expect((await privateRead()).policy).toEqual(saved.policy);
    await absent();
    stage='approval';
    // The native approval changes no journal tail. A query which ranked
    // the earlier empty snapshot must not return complete absence.
    let approved:Awaited<ReturnType<typeof reviewer.request>>|undefined;
    afterRead=async()=>{
      afterRead=undefined;
      approved=await reviewer.request(route('decide'),approve);
    };
    await expect(decisions.approvedSearch(reader.proof,scope,query.query,5)).rejects.toThrow('stale');
    const reviewed=approved!;

    expect(reviewed.status).toBe(200);
    expect(reviewed.body.outcome).toBe('approved');
    expect(reviewed.body.reviewer_id).toBe((await native.snapshot(credentials.loginName))!.principalId);
    expect(reviewed.body.evidence_ids).toEqual([saved.native.eventId]);
    const receiptId=reviewed.body.receipt_id as string;
    expect(new Set([receiptId,submission.body.receiptId,saved.policy.receiptId,saved.native.receiptId]).size).toBe(4);
    // An unrelated native approval shares the literal query. It must
    // survive filtering if the governed source later becomes unreadable.
    const ordinaryArgs={content:'Vegetables arrive each Friday.',operation_key:args.operation_key,source:'test'};
    const regular=await ordinary(other,'save_for_review',ordinaryArgs);
    expect(regular.response.state).toBe('pending');
    const plain={proposalId:regular.response.id,version:1};
    expect((await later.request(route('submit'),plain)).status).toBe(200);
    const inspected=await reviewer.request(route('inspect'),plain);
    expect(inspected.status).toBe(200);
    const second=await reviewer.request(route('decide'),{...approve,...plain,eventId:inspected.body.eventId,operationKey:randomUUID()});
    expect(second.status).toBe(200);
    expect((await reviewer.request('/auth/local/logout',{})).status).toBe(204);
    expect((await later.request('/auth/local/logout',{})).status).toBe(204);
    stage='fresh-reader';
    const answer=await ask();
    expect(answer.status).toBe('approved_matches');
    expect(answer.requested).toBe('SOC 2');
    expect(answer.effective).toBe('SOC 2');
    expect(answer.native).toBeNull();
    expect(answer.decision).toEqual({...details,decision,why,title:source.title,sourceId:source.sourceId,version:1,
      actor:'human',receiptId,policyRevision:1,decidedAt:new Date(reviewed.body.accepted_at as string).toISOString(),state:'approved'});
    expect(JSON.stringify(answer).includes(saved.id)).toBe(false);
    const own=await client(writer,'ask_allura',query);
    expect(own.response.decision).toEqual(answer.decision);
    expect(own.response.native).toEqual(saved.native);
    const checked=await privateRead();
    expect(checked.native).toEqual(saved.native);
    expect(checked.historical_policy).toEqual(saved.policy);
    expect(checked.policy).toBeNull();
    expect(checked.approval).toEqual(answer.decision);
    expect(checked.state).toBe('approved');
    // A fresh process has no receipt file if the first reply was lost.
    const before=await db`SELECT kind,body FROM resume.auto ORDER BY kind,operation`;
    const replay=await client(writer,'save_for_review',args);
    expect(replay.response.id).toBe(saved.id);
    expect(replay.response.state).toBe('approved');
    expect(replay.response.approval).toEqual(answer.decision);
    expect(replay.response.native).toEqual(saved.native);
    expect(replay.response.historical_policy).toEqual(saved.policy);
    expect(await db`SELECT kind,body FROM resume.auto ORDER BY kind,operation`).toEqual(before);
    expect((await ordinary(writer,'check_saved_item',check)).response.state).toBe('approved');
    expect((await client(reader,'check_saved_item',check)).response.error).toBe('action_rejected');
    expect((await db`SELECT seq FROM resume.events`).length).toBe(1);
    stage='browser';
    const browserRequest=async(request:Request)=>{
      peers.set(request,'127.0.0.3');
      const response=await handler(request);
      if(response.status>=400&&response.status!==401){console.error('safe-stage: soc-http-'+response.status);}
      return response;
    };
    // This new browser has no inherited session, invitation or reset state.
    for(const path of ['/auth/local/session','/auth/local/enrollment','/auth/local/context?purpose=reset']){
      const probe=await browserRequest(new Request(f.config.origin+path,{headers:{'Sec-Fetch-Site':'same-origin'}}));
      expect(probe.status).toBe(401);
      await probe.arrayBuffer();
    }
    expect(await browserProof(f.dir,browserRequest,{origin:f.config.origin,loginName,password,choice:groupId+'/'+workspaceId},
      {...answer.decision,content},async()=>{source.state='withdrawn';return true;})).toBeGreaterThan(30);
    expect(source.state).toBe('withdrawn');
    source.state='available';
    stage='home';
    await login(later);
    expect((await read()).item).toEqual(answer.decision);
    expect((await read({overview:true})).overview?.items).toEqual([answer.decision]);
    const exact={evidence:{sourceId:source.sourceId,version:1,receiptId}};
    expect((await read(exact)).item?.content===content).toBe(true);
    expect((await home(later,{evidence:{...exact.evidence,receiptId:saved.policy.receiptId}})).status).toBe(409);
    const search=async()=>{
      const raw=await decisions.approvedSearch(reader.proof,scope,'vegetables',5);
      const meta=(raw as Record<symbol,unknown>)[SEARCH_METHODS] as {
        methods:string[];decisions:{coverage:string;item:unknown}};
      const items=raw.items as {id:string}[];
      expect(meta.methods.length).toBe(items.length);
      expect(items.some(i=>i.id===second.body.semantic_version_id)).toBe(true);
      return {items,meta};
    };
    expect((await search()).items.some(i=>i.id===reviewed.body.semantic_version_id)).toBe(true);
    stage='negative-contract';
    // 042 supports only approve. Exercise the two other decision-v1
    // contracts in isolated read adapters, never as native writes.
    for(const state of ['rejected','needs_evidence']){
      change=r=>{
        r.state=state;
        r.eligible=null;
        Object.assign(r.decision!,{outcome:state,decision:state==='rejected'?'reject':'request_evidence',
          semantic_version_id:null,knowledge_id:null});
      };
      const fixture=Object.create(native) as typeof native;
      fixture.pendingRead=async(...args)=>{
        const data=await native.pendingRead(...args);
        return {...data,pending:{...data.pending as object,state}};
      };
      const negative=decisionMachine(fixture,f.config,db,options,observe,()=>true,reviews);
      const result=await negative.pendingRead(writer.proof,scope,saved.id);
      const meta=(result as Record<symbol,unknown>)[SEARCH_METHODS] as {decisions:{policy:object;approval?:object}};
      expect((result.pending as {state:string}).state).toBe(state);
      expect(meta.decisions.policy).toEqual(saved.policy);
      expect(meta.decisions.approval).toBeUndefined();
      const summary=await read();
      expect(summary.coverage).toBe('complete');
      expect(summary.item).toBeNull();
      expect((await search()).items).toHaveLength(1);
      change=undefined;
    }
    stage='lineage';
    for(const mutate of [
      (rows:Hits,i:number)=>{rows[i]!.proposalId='malformed';},
      (rows:Hits,i:number)=>{rows[i]!.writer='malformed';},
      (rows:Hits,i:number)=>{rows.push({...rows[i]!});},
      (rows:Hits,i:number)=>{rows[i]!.proposalId=randomUUID();},
      (rows:Hits,i:number)=>{rows[i]!.knowledgeId=randomUUID();},
      (rows:Hits,i:number)=>{rows[i]!.eventId=randomUUID();},
      (rows:Hits,i:number)=>{rows[i]!.excerpt+='!';},
      (rows:Hits,i:number)=>{rows[i]!.digest='0'.repeat(64);},
      (rows:Hits,i:number)=>{rows[i]!.acceptedAt='2020-01-01T00:00:00.000Z';},
      (rows:Hits,i:number)=>{rows.splice(i,1);},
    ]){
      changeHits=rows=>mutate(rows,rows.findIndex(row=>row.id===reviewed.body.semantic_version_id));
      const result=await search();
      expect(result.items).toHaveLength(1);
      expect(result.meta.decisions.coverage).toBe('partial');
    }
    changeHits=undefined;
    stage='model-unavailable';
    const unreadable=join(f.dir,'unreadable-model');
    await writeFile(unreadable,'synthetic',{mode:0o000,flag:'wx'});
    await expect(Bun.file(unreadable).arrayBuffer()).rejects.toMatchObject({code:'EACCES'});
    for(const [negotiated,file] of [[true,null],[false,join(f.dir,'absent-model')],[true,unreadable],[false,unreadable]] as const){
      const offline={...approvedLocalEmbedder(),async embed(){
        if(file){await Bun.file(file).arrayBuffer();}
        throw new Error('embedding_unavailable');
      }};
      const literal=decisionMachine(native,f.config,db,options,observe,()=>negotiated,reviews,offline);
      const result=await literal.approvedSearch(reader.proof,scope,'vegetables',5);
      expect(result.items).toHaveLength(2);
      const meta=(result as Record<symbol,unknown>)[SEARCH_METHODS] as {degraded:boolean;decisions?:{coverage:string;item:unknown}};
      expect(meta.degraded).toBe(true);
      if(negotiated){
        expect(meta.decisions?.coverage).toBe('partial');
        expect(meta.decisions?.item).toBeNull();
      }
      context.consent=false;
      await expect(literal.approvedSearch(reader.proof,scope,'vegetables',5)).rejects.toThrow();
      context.consent=true;
    }
    const unrelated=decisionMachine(native,f.config,db,options,observe,()=>true,reviews,{
      ...approvedLocalEmbedder(),async embed(){throw Object.assign(new Error('denied'),{code:'EACCES'});},
    });
    await expect(unrelated.approvedSearch(reader.proof,scope,'vegetables',5)).rejects.toThrow('denied');
    stage='unverified';
    const altered:((row:ReviewEvidence)=>void)[]=[
      r=>{r.account=randomUUID();},r=>{r.groupId='other';},r=>{r.currentVersion++;},r=>{r.writer=randomUUID();},
      r=>{r.content=content.slice(0,-1)+'!';},r=>{r.operationKey=randomUUID();},r=>{r.native.digest='0'.repeat(64);},
      r=>{r.submission=null;},r=>{r.submission!.submitter=randomUUID();},r=>{r.eligible=null;},
      r=>{r.verdict!.reviewerAccount=accountId;},r=>{r.verdict!.kind='device';},r=>{r.decision=null;},
      r=>{r.decision!.receipt_id=randomUUID();},r=>{r.decision!.evidence_ids=[randomUUID()];},
    ];
    for(const mutation of altered){
      change=mutation;
      expect((await home(later,exact)).status).toBe(409);
    }
    change=undefined;
    stage='race';
    let count=0;
    afterRead=()=>{if(++count===1){change=r=>{r.eligible=null;};}};
    expect((await home(later,exact)).status).toBe(409);
    expect(count).toBe(2);
    afterRead=undefined;change=undefined;
    stage='hit-race';
    for(const [device,caller,words] of [[reader,client,'vegetables'],[other,ordinary,'vegetables'],
      [reader,client,'Captured evidence:']] as const){
      let changed=false;
      afterHits=()=>{source.state='withdrawn';changed=true;};
      const raced=await caller(device,'ask_allura',{query:words});
      afterHits=undefined;
      expect(changed).toBe(true);
      expect(raced.response.items).toHaveLength(1);
      expect(raced.response.items[0].id).toBe(second.body.semantic_version_id);
      expect(raced.response.decision??null).toBeNull();
      expect(JSON.stringify(raced).includes(decision)).toBe(false);
      source.state='available';
    }
    stage='withdrawal';
    source.state='withdrawn';
    const hidden=await search();
    expect(hidden.meta.decisions.coverage).toBe('partial');
    expect(hidden.meta.decisions.item).toBeNull();
    expect(hidden.items).toHaveLength(1);
    const filtered=await client(reader,'ask_allura',{query:'vegetables',include_history:true});
    expect(filtered.response.items).toEqual(hidden.items);
    expect(filtered.response.history).toBe('unavailable');
    expect(filtered.response.decision_coverage).toBe('partial');
    expect(JSON.stringify(filtered).includes(decision)).toBe(false);
    expect((await ordinary(other,'ask_allura',{query:'vegetables'})).response.items).toEqual(hidden.items);
    expect((await privateRead()).error).toBe('action_rejected');
    expect((await ordinary(writer,'check_saved_item',check)).response.error).toBe('action_rejected');
    await absent();
    expect((await home(later,exact)).status).toBe(409);
    source.state='available';
    source.readers=[];
    expect((await home(later,exact)).status).toBe(409);
    expect((await search()).items).toHaveLength(1);
    source.readers=[accountId];
    stage='same-device';
    expect((await reviewer.context('login')).status).toBe(200);
    expect((await reviewer.request('/auth/local/login',credentials)).status).toBe(200);
    const ordinaryKey=randomUUID();
    const same=await legacy.capturePending(writer.proof,scope,{content:'Friday deliveries.',metadata:{source:'test'},idempotency_key:ordinaryKey});
    const ordinaryReview={proposalId:(same.pending as {id:string}).id,version:1};
    expect((await later.request(route('submit'),ordinaryReview)).status).toBe(200);
    const observed=await reviewer.request(route('inspect'),ordinaryReview);
    expect(observed.status).toBe(200);
    const third=await reviewer.request(route('decide'),{...approve,...ordinaryReview,eventId:observed.body.eventId,operationKey:randomUUID()});
    expect(third.status).toBe(200);
    expect((await legacy.pendingRead(writer.proof,scope,ordinaryReview.proposalId)).pending).toMatchObject({state:'approved'});
    stage='ordinary-key-conflict';
    const conflict={...source,sourceId:'collision',content:'Different governed payload.'};
    records.set(conflict.sourceId,{source:conflict,binding:sourceBinding(conflict)});
    const collision={content:conflict.content,metadata:{source:'test'},idempotency_key:ordinaryKey};
    for(let i=0;i<2;i++){
      await expect(decisions.capturePending(writer.proof,scope,collision)).rejects.toThrow('native key conflict');
    }
    const ledger=async(key:string)=>db`SELECT kind,body::jsonb AS body FROM resume.auto WHERE operation=${key} ORDER BY kind`;
    const conflictRows=await ledger(ordinaryKey);
    expect(conflictRows.map((row:{kind:string})=>row.kind)).toEqual(['admission','attempt','hold']);
    const original=JSON.parse(String(same.captureReceipt));
    expect(conflictRows[0].body.digest).not.toBe(original.digest);
    expect(conflictRows[0].body.issuedAt).toBeGreaterThan(Date.parse(original.accepted_at));
    expect(conflictRows[1].body.at).toBeGreaterThan(conflictRows[0].body.issuedAt);
    expect(conflictRows[2].body.reason).toBe('native key conflict');
    for(const path of [legacy,decisions]){
      const current=await path.pendingRead(writer.proof,scope,ordinaryReview.proposalId);
      expect(current.pending).toMatchObject({state:'approved'});
      expect(current.captureReceipt===same.captureReceipt).toBe(true);
      const result=await path.approvedSearch(reader.proof,scope,'Friday',5);
      expect((result.items as {id:string}[]).some(hit=>hit.id===third.body.semantic_version_id)).toBe(true);
    }
    // A time equal to the admission is ambiguous. A matching digest
    // cannot establish a different payload even if the date looks older.
    for(const patch of [{acceptedAt:new Date(conflictRows[0].body.issuedAt).toISOString()},{digest:conflictRows[0].body.digest}]){
      changeHits=rows=>Object.assign(rows.find(r=>r.id===third.body.semantic_version_id)!,patch);
      const result=await decisions.approvedSearch(reader.proof,scope,'Friday',5);
      expect((result.items as {id:string}[]).some(hit=>hit.id===third.body.semantic_version_id)).toBe(false);
    }
    changeHits=undefined;
    stage='interrupted-admission';
    const interrupted={...source,sourceId:'incomplete',content:'Friday storage exception.',decision:'Separate storage.'};
    records.set(interrupted.sourceId,{source:interrupted,binding:sourceBinding(interrupted)});
    const losing=Object.create(machine) as LocalMachineService;
    let interruptedId='';
    losing.capturePending=async(...args)=>{
      const result=await machine.capturePending(...args);
      interruptedId=(result.pending as {id:string}).id;
      throw new Error('reply lost');
    };
    const interruptedService=unattendedDecisions(db,{...options,machine:losing});
    const lost={content:interrupted.content,metadata:{source:'test'},idempotency_key:randomUUID()};
    await expect(interruptedService.save(writer.proof,scope,lost)).rejects.toThrow('reply lost');
    expect(interruptedId.length).toBe(36);
    const orphan={proposalId:interruptedId,version:1};
    expect((await later.request(route('submit'),orphan)).status).toBe(200);
    const full=await reviewer.request(route('inspect'),orphan);
    expect(full.status).toBe(200);
    const fourth=await reviewer.request(route('decide'),{...approve,...orphan,eventId:full.body.eventId,operationKey:randomUUID()});
    expect(fourth.status).toBe(200);
    await expect(legacy.pendingRead(writer.proof,scope,interruptedId)).rejects.toThrow();
    const reason='native approval preceded journal hold';
    for(let i=0;i<2;i++){
      await expect(decisions.capturePending(writer.proof,scope,lost)).rejects.toThrow(reason);
      const held=await ledger(lost.idempotency_key);
      expect(held.map((row:{kind:string})=>row.kind)).toEqual(['admission','attempt','hold']);
      expect(held[2].body.reason).toBe(reason);
      expect((await db`SELECT seq FROM resume.events`).length).toBe(1);
      expect((await machine.pendingRead(writer.proof,scope,interruptedId)).pending).toMatchObject({state:'approved'});
    }
    await expect(decisions.pendingRead(writer.proof,scope,interruptedId)).rejects.toThrow();
    stage='delayed-replay';
    const race={...source,sourceId:'race',content:'Sort the stock.',decision:'Sort the stock.'};
    records.set(race.sourceId,{source:race,binding:sourceBinding(race)});
    const retry={content:race.content,metadata:{source:'test'},idempotency_key:randomUUID()};
    await expect(interruptedService.save(writer.proof,scope,retry)).rejects.toThrow('reply lost');
    const racing={proposalId:interruptedId,version:1};
    // Pause the retry after its real registration transaction commits an
    // absence check. Another caller finishes the save and review in the gap.
    let completed=false,approvalId='';
    const delayedDb=new Proxy(db,{get(target,key){
      if(key!=='begin'||completed){return Reflect.get(target,key);}
      return async(work:SQL.TransactionContextCallback<unknown>)=>{
        const result=await target.begin(work);
        expect((await ledger(retry.idempotency_key)).map((r:{kind:string})=>r.kind)).toEqual(['admission','attempt']);
        const winner=await decisions.capturePending(writer.proof,scope,retry);
        expect(winner.pending).toMatchObject({id:racing.proposalId,state:'pending'});
        expect((await later.request(route('submit'),racing)).status).toBe(200);
        const seen=await reviewer.request(route('inspect'),racing);
        expect(seen.status).toBe(200);
        const approved=await reviewer.request(route('decide'),{...approve,...racing,eventId:seen.body.eventId,operationKey:randomUUID()});
        expect(approved.status).toBe(200);
        approvalId=String(approved.body.receipt_id);
        completed=true;
        return result;
      };
    }});
    const delayed=decisionMachine(native,f.config,delayedDb,options,observe,()=>true,reviews);
    await expect(delayed.capturePending(writer.proof,scope,retry)).rejects.toThrow('stale');
    expect(completed).toBe(true);
    const finished=await ledger(retry.idempotency_key);
    expect(finished.map((r:{kind:string})=>r.kind)).toEqual(['admission','attempt','confirmation']);
    const recovered=await decisions.capturePending(writer.proof,scope,retry);
    expect(recovered.pending).toMatchObject({id:racing.proposalId,state:'approved'});
    expect(recovered.captureReceipt===finished[2].body.captureReceipt).toBe(true);
    const metadata=(recovered as Record<symbol,unknown>)[SEARCH_METHODS] as {decisions:{approval:{receiptId:string}}};
    expect(metadata.decisions.approval.receiptId).toBe(approvalId);
    expect(await ledger(retry.idempotency_key)).toEqual(finished);
    expect((await db`SELECT seq FROM resume.events`).length).toBe(2);
    expect((await reviewer.request('/auth/local/logout',{})).status).toBe(204);
    source.state='withdrawn';
    for(const path of [legacy,decisions]){
      const hits=await path.approvedSearch(reader.proof,scope,'Friday',5);
      const ids=(hits.items as {id:string}[]).map(r=>r.id);
      expect(ids).toContain(String(second.body.semantic_version_id));
      expect(ids).toContain(String(third.body.semantic_version_id));
      expect(ids).not.toContain(String(reviewed.body.semantic_version_id));
      expect(ids).not.toContain(String(fourth.body.semantic_version_id));
    }
    source.state='available';
    stage='consent';
    context.consentRevision++;
    expect((await home(later,exact)).status).toBe(403);
    await expect(decisions.approvedSearch(reader.proof,scope,'vegetables',5)).rejects.toThrow();
    context.consentRevision--;
    accountRevision++;
    expect((await home(later,exact)).status).toBe(403);
    accountRevision--;
    policy.revision++;
    expect((await home(later,exact)).status).toBe(403);
    policy.revision--;
    policy.requested='Auto';policy.rule={above:0.7};
    expect((await home(later,exact)).status).toBe(403);
    policy.requested='SOC 2';policy.rule=null;
    expect((await read(exact)).item?.receiptId).toBe(receiptId);
    stage='revised-receipt';
    const edited={...source,sourceId:'later',content:source.content+' Additional note.'};
    records.set(edited.sourceId,{source:edited,binding:sourceBinding(edited)});
    const earlier=await decisions.capturePending(writer.proof,scope,{
      content:edited.content,metadata:{source:'test'},idempotency_key:randomUUID()});
    const {id:editedId}=earlier.pending as {id:string};
    const inspectEdited=await verifyRevisedReceipt({f,scope,writer,reader,service:decisions,
      id:editedId,producer:principal,state:'held'});
    const mismatches:((row:ReviewEvidence)=>void)[]=[
      row=>{row.revision=null;},row=>{row.revision!.version++;},
      row=>{row.revision!.requester=principal;},row=>{row.revision!.proposalId=randomUUID();},
      row=>{row.currentVersion=1;},row=>{row.state='approved';},row=>{row.operationKey=randomUUID();},
      row=>{row.content+=' Changed after the visible excerpt.';},
    ];
    for(const mismatch of mismatches){
      change=row=>{if(row.native.proposalId===editedId){mismatch(row);}};
      await expect(inspectEdited()).rejects.toThrow();
    }
    change=undefined;
    expect((await inspectEdited()).pending).toMatchObject({currentVersion:2});
    expect((await read({overview:true})).overview?.items.some(item=>item.sourceId===edited.sourceId)).toBe(false);
    expect((await read(exact)).item?.receiptId).toBe(receiptId);
    edited.state='withdrawn';
    await expect(inspectEdited()).rejects.toThrow();
    expect((await db`SELECT seq FROM resume.events`).length).toBe(3);
    stage='revocation';
    expect((await later.request('/auth/local/machines/revoke',{machineId:reader.id,operationKey:randomUUID()})).status).toBe(200);
    expect((await client(reader,'ask_allura',query)).failure).toBe(401);
    expect((await later.request('/auth/local/logout',{})).status).toBe(204);
    expect(audits).toBe(0);
  }finally{await readDb.close();await db.close();}
}

test('052 independently submitted and approved version on Home and enrolled clients',async()=>{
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
    const line=error instanceof Error?error.stack?.match(/resume-soc-worker\.test\.ts:(\d+):/)?.[1]:undefined;
    console.error('safe-stage: '+stage+(line?'-'+line:''));
    throw new Error('Independent review failed');
  }
},120_000);
