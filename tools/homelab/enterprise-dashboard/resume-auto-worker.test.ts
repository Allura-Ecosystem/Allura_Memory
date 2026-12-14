// Disposable identities only. Never accept a caller-selected database or relay worker errors.
import {SQL,type TransactionSQL} from 'bun';
import {test,expect} from 'bun:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {LocalIdentityService} from '../src/local-identity.ts';
import {LocalIdentityError,tokenDigest} from '../src/local-identity-contract.ts';
import {LocalMachineService,SEARCH_METHODS} from '../src/local-machine.ts';
import {createLocalIdentityHandler} from '../src/local-identity-api.ts';
import {readLocalSession} from '../src/local-account-view.ts';
import {normalizeCapture,captureDigest} from '../src/capture.ts';
import {approvedLocalEmbedder} from '../src/embedding.ts';
import {IdentityBrowserClient,localIdentityFixture} from './local-account-browser-fixture.ts';
import {ownedInput} from './resume-owned.ts';
import {upgradeFixture} from './resume-upgrade.ts';
import {provisionAuto} from './resume-journal-fixture.ts';
import {sourceBinding,type FirstPartySource,type Folder,type Repository} from './resume-assessment.ts';
import type {Grant} from './resume.ts';
import {enableAuto} from './resume-auto.ts';
import {decisionMachine,type Lifecycle} from './resume-client.ts';
import {privateClient} from './resume-client-fixture.ts';
import {join} from 'node:path';
import {buildDashboard} from '../scripts/build-dashboard.ts';
import {createResumeApplication} from './resume-app.ts';
import {decisionPath} from './resume-session.ts';
import type {ResumeResult,ResumeFields} from './resume-contract.ts';
import {browserProof} from './resume-app-fixture.ts';
import {unattendedDecisions} from './resume-native.ts';

let stage='startup';
async function denied(work:Promise<unknown>,reason='denied'){
  const outcome=await work.then(()=>undefined,error=>error instanceof LocalIdentityError?error.outcome:
    error instanceof Error?error.message:undefined);
  if(outcome!==reason){
    const code=['denied','unauthorized','invalid','stale','unknown','journal unavailable','conflict','unavailable'].indexOf(outcome??'');
    stage=stage+'-unexpected-'+(code+1);
  }
  expect(outcome===reason).toBe(true);
}

async function waitForBlockedInsert(tx:TransactionSQL){
  const deadline=performance.now()+1500;
  while(!(await tx`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted
    AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`).length){
    if(performance.now()>deadline){throw new Error('missed lock');}
    await Bun.sleep(5);
  }
}

async function exercise(url:string,f:Awaited<ReturnType<typeof localIdentityFixture>>,native:Awaited<ReturnType<typeof upgradeFixture>>){
  stage='bootstrap';
  expect(native.workspaceGrantsReady&&native.semanticReady&&native.captureReady).toBe(true);
  let captures=0,deviceReads=0,humanCalls=0;
  let onRead:(()=>void)|undefined,onCommit:((value:Record<string,unknown>)=>void)|undefined;
  class Machine extends LocalMachineService{
    override async capturePending(...args:Parameters<LocalMachineService['capturePending']>){
      captures++;
      const added=await super.capturePending(...args);
      await onCommit?.(added);
      return added;
    }
    override async pendingRead(...args:Parameters<LocalMachineService['pendingRead']>){
      if('credentialDigest' in args[0]){deviceReads++;onRead?.();}
      else{humanCalls++;}
      return super.pendingRead(...args);
    }
    override list(...args:Parameters<LocalMachineService['list']>){
      humanCalls++;
      return super.list(...args);
    }
  }
  class Identity extends LocalIdentityService{
    override session(...args:Parameters<LocalIdentityService['session']>){
      humanCalls++;
      return super.session(...args);
    }
  }
  const machine=new Machine(native,f.config),identity=new Identity(native);
  const api=createLocalIdentityHandler(identity,f.config,()=>'127.0.0.1',Date.now,machine);
  const password='Synthetic owner '+randomBytes(24).toString('hex')+'!',loginName='autoowner';
  const login=async(client:IdentityBrowserClient)=>{
    expect((await client.context('login')).status).toBe(200);
    expect((await client.request('/auth/local/login',{loginName,passphrase:password})).status).toBe(200);
  };
  const owner=new IdentityBrowserClient(api,f.config.origin);
  expect((await owner.context('bootstrap')).status).toBe(200);
  expect((await owner.request('/auth/local/bootstrap',{setupProof:f.setupProof,loginName,
    displayName:'Auto owner',passphrase:password})).status).toBe(201);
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
  const other=await enroll('Other device',true),noSearch=await enroll('No search',false,false);
  const second=session.scopes.find(row=>row.workspaceId!==workspaceId&&row.capabilities.includes('memory:capture'))!;
  const secondScope={groupId:second.groupId,workspaceId:second.workspaceId};
  expect((await owner.request('/auth/local/machines/workspace/grant',{...secondScope,machineId:other.id,
    expectedGeneration:1,approvedSearch:true,ceiling:['memory:capture','memory:read'],consent:true,operationKey:randomUUID()})).status).toBe(200);
  const {accountId}=await identity.desktopOwner({source:'127.0.0.1',
    sessionDigest:tokenDigest('session',owner.cookies.get('__Host-allura_session')!)},owner.csrf,undefined);
  const policy:Grant['policy']={revision:1,requested:'Auto',enabled:true,rule:{above:0.70}};
  const context:Folder={...partition,folder:'archives',system:'test',category:'routine',policyRevision:1,
    audienceRevision:1,consentRevision:1,readers:[accountId],enabled:true,consent:true};
  const records=new Map<string,{source:FirstPartySource;binding:string}>();
  let accountRevision=session.accountRevision,auditExpiry=4_000_000_000_000;
  function options(){
    const repository:Repository={
      resolve(device,target){
        if(target.workspaceId!==workspaceId||target.groupId!==groupId||
          ![writer.id,reader.id,other.id,noSearch.id].includes(device)){return;}
        return {...partition,principal:device,device,kind:'agent',owner:accountId,account:accountId,accountRevision,
          coverage:'complete',policy,rights:[reader.id,noSearch.id].includes(device)?['read']:['read','capture']};
      },
      folder:()=>context,
      record:(_,ref)=>ref.version===1?records.get(ref.sourceId):undefined,
      audit:()=>({context,status:'complete',startedAt:100,completedAt:1_500_000_000_000,expiresAt:auditExpiry,
        outcomes:Array.from({length:10},(_,i)=>({id:'review-'+i,sourceId:'sample-'+i,author:'writer',
          authorPrincipal:'writer-principal',reviewer:'peer',reviewerPrincipal:'peer-principal',reviewerKind:'human' as const,
          authorized:true,at:1_400_000_000_000,result:'approved' as const}))}),
    };
    // Synthetic trusted provider, indexed by full original bytes. No operation keys.
    return {partition,device:writer.id,repository,key:access.key,machine,
      locate:(_grant:Grant,source:string,content:string)=>{
        const matches=[...records.values()].filter(row=>row.source.context.system===source&&row.source.content===content);
        return matches.length===1?{sourceId:matches[0]!.source.sourceId,version:1}:undefined;
      }};
  }
  stage='setup';
  const access=await provisionAuto(url,project);
  const setup=new SQL(access.setup,{max:1});
  let enrollmentTime=0,whileBlocked=0,activationTime=0;
  const ownerStatus={source:'127.0.0.1',sessionDigest:tokenDigest('session',owner.cookies.get('__Host-allura_session')!)};
  try{
    const auth={context:ownerStatus,
      identity,csrf:owner.csrf,proof:writer.proof,consent:true};
    await denied(enableAuto(setup,options(),{...auth,consent:false}));
    await denied(enableAuto(setup,options(),{...auth,csrf:''}));
    await denied(enableAuto(setup,options(),{...auth,proof:other.proof}));
    await denied(enableAuto(setup,{...options(),partition:{...partition,workspaceId:randomUUID()}},auth));
    await denied(enableAuto(setup,{...options(),partition:{...partition,installationId:randomUUID()}},auth));
    accountRevision++;
    await denied(enableAuto(setup,options(),auth));
    accountRevision--;
    context.enabled=false;
    await denied(enableAuto(setup,options(),auth));
    context.enabled=true;
    expect((await setup`SELECT * FROM resume.auto`).length).toBe(0);
    stage='enrollment-order';
    const blocking=new SQL(access.writer,{max:2});
    const limited=new SQL(access.reader,{max:1});
    try{
      let enabling:Promise<void>|undefined;
      await blocking.begin(async activation=>{
        await activation`SELECT pg_advisory_xact_lock(455018,3)`;
        await blocking.begin(async enrollment=>{
          await enrollment`SELECT pg_advisory_xact_lock(455018,2)`;
          enabling=enableAuto(setup,options(),auth);
          await waitForBlockedInsert(enrollment);
          expect((await enrollment`SELECT kind FROM resume.auto`).length).toBe(0);
          await Bun.sleep(5);
          whileBlocked=Date.now();
        });
        await waitForBlockedInsert(activation);
        expect((await limited`SELECT kind FROM resume.auto`).map((row:{kind:string})=>row.kind)).toEqual(['enrollment']);
        await denied(unattendedDecisions(limited,options()).read(reader.proof,{...scope,requestId:randomUUID()}));
      });
      await enabling;
    }finally{await blocking.close();await limited.close();}
    const rows=await setup`SELECT body FROM resume.auto WHERE kind='enrollment'`;
    expect(rows.length).toBe(1);
    enrollmentTime=JSON.parse(rows[0].body).issuedAt;
    expect(/cookie|password|proof|csrf|credential|token|session|secret/i.test(rows[0].body)).toBe(false);
    const activation=await setup`SELECT body FROM resume.auto WHERE kind='activation'`;
    expect(activation.length).toBe(1);
    activationTime=JSON.parse(activation[0].body).at;
    expect(whileBlocked).toBeGreaterThan(enrollmentTime);
    expect(activationTime).toBeGreaterThanOrEqual(whileBlocked);
  }finally{await setup.close();}

  stage='signed-out';
  expect((await identity.session(ownerStatus)).state).toBe('ready');
  expect((await owner.request('/auth/local/logout',{})).status).toBe(204);
  await denied(identity.session(ownerStatus),'unauthorized');
  expect(owner.cookies.has('__Host-allura_session')).toBe(false);
  expect((await owner.request('/auth/local/session')).status).toBe(401);
  // 037 rejects a missing sessionDigest as invalid before session lookup.
  const signedOut=await owner.request('/auth/local/machines');
  expect(signedOut.status).toBe(400);
  expect(signedOut.body.outcome).toBe('invalid');
  expect(signedOut.body.machines).toBeUndefined();
  const humanBaseline=humanCalls;
  const db=new SQL(access.writer,{max:1});
  const count=async(kind:string)=>Number((await db`SELECT count(*) AS n FROM resume.auto WHERE kind=${kind}`)[0].n);
  const decisions=async()=>Number((await db`SELECT count(*) AS n FROM resume.events`)[0].n);
  const entry=async(kind:string,key:string)=>{
    const rows=await db`SELECT body FROM resume.auto WHERE kind=${kind} AND operation=${key}`;
    expect(rows.length).toBe(1);
    return JSON.parse(rows[0].body);
  };
  const create=(sourceId:string,decision:string,why:string,tail='',createdAt=Date.now(),
    details:Partial<Pick<ResumeFields,'owner'|'next'|'change'|'blocker'>>={})=>{
    const content=[decision,why,...Object.values(details)].join(' ')+tail;
    const source:FirstPartySource={sourceId,version:1,context:structuredClone(context),principal:writer.id,author:accountId,
      readers:[accountId],title:sourceId,decision,why,...details,content,state:'available',firstParty:true,
      createdAt,classification:'routine'};
    records.set(sourceId,{source,binding:sourceBinding(source)});
    return {source,input:{idempotency_key:randomUUID(),content,metadata:{source:'test'}}};
  };
  const service=unattendedDecisions(db,options());
  const save=(row:ReturnType<typeof create>)=>service.save(writer.proof,scope,row.input);
  try{
    expect(captures).toBe(0);
    expect(await decisions()).toBe(0);
    expect(await count('admission')).toBe(0);
    expect(records.size).toBe(0);
    const archive=create('archives','Store paper records upstairs.','The basement floods.',' '.repeat(1490)+'End of original.');
    const gate=create('gate','Close the gate at sunset.','Keep the animals inside.');
    stage='preflight';
    for(const at of [enrollmentTime-1,enrollmentTime,whileBlocked,activationTime]){
      const previous=create('previous-'+at,'Older entry.',String(at),'',at);
      expect(previous.source.createdAt).toBe(at);
      await denied(save(previous));
    }
    await denied(service.save(other.proof,scope,archive.input));
    await denied(service.save(writer.proof,{...scope,groupId:'allura-other'},archive.input));
    await denied(service.save(writer.proof,scope,{...archive.input,metadata:{source:'other'}}));
    await denied(service.save(writer.proof,scope,{...archive.input,content:'Unregistered'}));
    await denied(service.save(writer.proof,scope,{...archive.input,threshold:1}));
    expect(await count('admission')).toBe(0);
    expect(captures).toBe(0);
    stage='first-call';
    const a=await save(archive),b=await save(gate);
    expect(captures).toBe(2);
    expect(await count('admission')).toBe(2);
    expect(await count('confirmation')).toBe(2);
    expect(await decisions()).toBe(2);
    expect(new Set([a.native.receiptId,b.native.receiptId,a.decision.receiptId,b.decision.receiptId]).size).toBe(4);
    const evidence=[];
    for(const [item,saved] of [[archive,a],[gate,b]] as const){
      const digest=captureDigest(scope,writer.id,normalizeCapture(item.input));
      const pending=await machine.pendingRead(writer.proof,scope,saved.native.proposalId);
      const receipt=JSON.parse(String(pending.captureReceipt));
      expect(receipt.principal_id).toBe(writer.id);
      expect(saved.native.digest===digest&&receipt.digest===digest).toBe(true);
      expect(receipt.receipt_id).toBe(saved.native.receiptId);
      expect(receipt.event_id).toBe(saved.native.eventId);
      expect(receipt.accepted_at).toBe(saved.native.acceptedAt);
      expect(pending.pending).toEqual({id:saved.native.proposalId,version:1,currentVersion:1,state:'pending'});
      expect(saved.decision.actor.kind).toBe('policy');
      expect(saved.decision.state).toBe('approved');
      const record=await service.inspect(writer.proof,scope,item.input.idempotency_key);
      expect(record.audit.native).toEqual(saved.native);
      expect(record.audit.device).toBe(writer.id);
      expect(record.audit.author).toBe(writer.id);
      expect(record.audit.account).toBe(accountId);
      expect(record.audit.sourceId).toBe(item.source.sourceId);
      expect(record.receipt).toEqual(saved.decision);
      evidence.push({id:saved.native.proposalId,pending});
    }
    stage='fresh-reader';
    const readDb=new SQL(access.reader,{max:1});
    const request={...scope,requestId:randomUUID()},question='Why move the paper records to a higher floor?';
    const model=approvedLocalEmbedder();
    const exact={...request,evidence:{sourceId:archive.source.sourceId,version:1,receiptId:a.decision.receiptId}};
    try{
      expect((await readDb`SELECT row_security_active('resume.events') AND row_security_active('resume.auto')
        AND NOT has_table_privilege(current_user,'resume.events','INSERT')
        AND NOT has_table_privilege(current_user,'resume.auto','INSERT') AS restricted`)[0].restricted).toBe(true);
      expect((await readDb`SELECT kind FROM resume.auto ORDER BY kind`).map((row:{kind:string})=>row.kind)).toEqual(['activation','enrollment']);
      const fresh=unattendedDecisions(readDb,{...options(),machine:new LocalMachineService(native,f.config)});
      const item=(await fresh.ask(reader.proof,request,question,model)).item;
      expect(item?.receiptId).toBe(a.decision.receiptId);
      expect(item?.why===archive.source.why&&item.decision===archive.source.decision&&item.actor==='policy').toBe(true);
      expect(item?.decidedAt).toBe(a.decision.at);
      expect(item?.content).toBeUndefined();
      expect((await fresh.read(reader.proof,exact)).item?.content===archive.input.content).toBe(true);
      expect((await machine.approvedSearch(reader.proof,scope,'records',5)).items).toEqual([]);
      await denied(fresh.read(noSearch.proof,exact));
      await denied(fresh.read(reader.proof,{...exact,evidence:{...exact.evidence,receiptId:a.native.receiptId}}),'stale');
      await denied(fresh.read(reader.proof,{...exact,workspaceId:randomUUID()}));
      stage='replay';
      create('same-gate',gate.source.decision,gate.source.why);
      expect(await save(gate)).toEqual(b);
      expect(await save(archive)).toEqual(a);
      await denied(service.save(writer.proof,scope,{...archive.input,trace_type:'run'}),'conflict');
      await denied(service.save(writer.proof,scope,{...archive.input,content:archive.input.content+'!'}),'conflict');
      await denied(service.save(writer.proof,scope,{...gate.input,idempotency_key:archive.input.idempotency_key}),'conflict');
      await denied(service.save(writer.proof,scope,{...archive.input,idempotency_key:randomUUID()}),'source already reserved');
      expect(captures).toBe(2);
      expect(await decisions()).toBe(2);
      stage='prior-pending';
      const old=create('old','Existing capture.','Never release it.');
      const prior=await machine.capturePending(writer.proof,scope,old.input);
      await denied(save(old),'pre-existing or ambiguous native receipt');
      await denied(save(old),'pre-existing or ambiguous native receipt');
      expect(await count('hold')).toBe(1);
      expect(await decisions()).toBe(2);
      expect((await machine.pendingRead(writer.proof,scope,String((prior.pending as {id:string}).id))).captureReceipt===prior.captureReceipt).toBe(true);
      stage='interrupted';
      const lost=create('lost','Record inventory.','Prevent shortages.');
      const baseline=captures,reads=deviceReads;
      onRead=()=>{throw new Error('unavailable');};
      await denied(save(lost),'journal unavailable');
      onRead=undefined;
      expect(deviceReads).toBe(reads+1);
      expect(captures).toBe(baseline+1);
      expect(await decisions()).toBe(2);
      expect(await count('admission')).toBe(4);
      const recovered=await unattendedDecisions(db,options()).save(writer.proof,scope,lost.input);
      expect(recovered.decision.state).toBe('approved');
      expect(captures).toBe(baseline+1);
      expect(await decisions()).toBe(3);
      expect(await count('admission')).toBe(4);
      stage='concurrent';
      const simultaneous=create('concurrent','Use a checklist.','Avoid omissions.');
      const parallel=new SQL(access.writer,{max:1});
      try{
        const [left,right]=await Promise.all([save(simultaneous),
          unattendedDecisions(parallel,options()).save(writer.proof,scope,simultaneous.input)]);
        expect(left).toEqual(right);
      }finally{await parallel.close();}
      expect(captures).toBe(baseline+2);
      expect(await decisions()).toBe(4);
      expect(await count('admission')).toBe(5);
      stage='authority';
      const changed=create('changed','Keep the room dry.','Prevent rust.');
      for(const modify of [
        ()=>{policy.revision++;},()=>{policy.enabled=false;},()=>{context.consent=false;},
        ()=>{context.audienceRevision++;},()=>{context.consentRevision++;},()=>{accountRevision++;},
        ()=>{context.system='different';},()=>{context.enabled=false;},
      ]){
        modify();
        await denied(save(changed));
        await denied(fresh.read(reader.proof,exact));
        policy.revision=1;policy.enabled=true;context.consent=true;context.audienceRevision=1;
        context.consentRevision=1;accountRevision=session.accountRevision;context.system='test';context.enabled=true;
      }
      changed.source.state='withdrawn';
      await denied(save(changed));
      changed.source.state='available';
      archive.source.state='withdrawn';
      await denied(fresh.read(reader.proof,exact),'stale');
      archive.source.state='available';
      expect(await count('admission')).toBe(5);
      stage='publication';
      onRead=()=>{context.consent=false;};
      await denied(save(changed));
      onRead=undefined;
      expect(context.consent).toBe(false);
      expect(await decisions()).toBe(4);
      context.consent=true;
      context.consentRevision++;
      await denied(save(changed));
      context.consentRevision--;
      stage='commit-lost';
      const uncertain=create('uncertain','Log deliveries.','Track arrivals.');
      const key=uncertain.input.idempotency_key;
      const lostResponses:Record<string,unknown>[]=[];
      onCommit=value=>{lostResponses.push(value);throw new LocalIdentityError('unknown');};
      await denied(save(uncertain),'unknown');
      onCommit=undefined;
      expect(lostResponses).toHaveLength(1);
      const original=lostResponses[0]!,receipt=JSON.parse(String(original.captureReceipt));
      const admission=await entry('admission',key),attempt=await entry('attempt',key);
      expect(attempt.at).toBeGreaterThan(admission.issuedAt);
      expect(Date.parse(receipt.accepted_at)).toBeGreaterThan(attempt.at);
      expect((await db`SELECT operation FROM resume.auto WHERE operation=${key} AND kind='confirmation'`).length).toBe(0);
      expect(await decisions()).toBe(4);
      create('duplicate',uncertain.source.decision,uncertain.source.why);
      const retry=await unattendedDecisions(db,options()).save(writer.proof,scope,uncertain.input);
      expect(retry.native.proposalId).toBe((original.pending as {id:string}).id);
      expect(retry.native.receiptId).toBe(receipt.receipt_id);
      expect(retry.native.eventId).toBe(receipt.event_id);
      expect(retry.decision.state).toBe('approved');
      expect((await service.inspect(writer.proof,scope,key)).audit.sourceId).toBe(uncertain.source.sourceId);
      expect(await entry('admission',key)).toEqual(admission);
      expect(await entry('attempt',key)).toEqual(attempt);
      expect(await save(uncertain)).toEqual(retry);
      expect(await decisions()).toBe(5);

      stage='registration-races';
      const blocker=new SQL(access.writer,{max:1});
      try{
        for(const ordering of [false,true]){
          const row=create(ordering?'ordering':'ambiguous','Check the keys.',ordering?'After the insert.':'Before lookup.');
          const op=row.input.idempotency_key;
          let attempt:Promise<void>|undefined;
          let nativeTime=0;
          const before=captures;
          await blocker.begin(async tx=>{
            if(ordering){await tx`SELECT pg_advisory_xact_lock(455018,1)`;}
            else{
              const lock=JSON.stringify(['auto-v1',project,writer.id]);
              await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lock},0))`;
            }
            attempt=denied(save(row),ordering?'pre-existing or ambiguous native receipt':'denied');
            await waitForBlockedInsert(tx);
            if(ordering){
              expect((await tx`SELECT 1 FROM resume.auto WHERE operation=${op}`).length).toBe(0);
              const intervening=await machine.capturePending(writer.proof,scope,row.input);
              nativeTime=Date.parse(JSON.parse(String(intervening.captureReceipt)).accepted_at);
            }else{create('second-copy',row.source.decision,row.source.why);}
          });
          await attempt;
          if(ordering){
            expect(nativeTime).toBeGreaterThan((await entry('admission',op)).issuedAt);
            expect(nativeTime).toBeLessThanOrEqual((await entry('attempt',op)).at);
            expect((await entry('hold',op)).reason).toBe('pre-existing or ambiguous native receipt');
            await denied(save(row),'pre-existing or ambiguous native receipt');
          }else{
            expect(captures).toBe(before);
            expect((await db`SELECT 1 FROM resume.auto WHERE operation=${op}`).length).toBe(0);
          }
          expect(await decisions()).toBe(5);
        }
      }finally{await blocker.close();}

      stage='completed-refresh';
      const rowsBefore=await db`SELECT kind,mac FROM resume.auto ORDER BY kind,operation`;
      const initialExpiry=auditExpiry,initialCaptures=captures;
      auditExpiry=Date.now()-1;
      await denied(save(archive),'stale');
      await denied(fresh.read(reader.proof,exact),'stale');
      auditExpiry=initialExpiry-1;
      expect((await fresh.read(reader.proof,exact)).item?.receiptId).toBe(a.decision.receiptId);
      expect(await unattendedDecisions(db,options()).save(writer.proof,scope,archive.input)).toEqual(a);
      expect(await save(archive)).toEqual(a);
      expect(await db`SELECT kind,mac FROM resume.auto ORDER BY kind,operation`).toEqual(rowsBefore);
      expect(await decisions()).toBe(5);
      expect(captures).toBe(initialCaptures);
      auditExpiry=initialExpiry;
      stage='calibration';
      const recalibrated=create('changed-audit','Seal shipping cartons.','Stop leaks.');
      onRead=()=>{throw new Error('unavailable');};
      await denied(save(recalibrated),'journal unavailable');
      onRead=undefined;
      const registered=await entry('admission',recalibrated.input.idempotency_key);
      auditExpiry--;
      await denied(save(recalibrated),'assessment changed');
      auditExpiry++;
      await denied(save(recalibrated),'assessment changed');
      expect((await entry('hold',recalibrated.input.idempotency_key)).reason).toBe('assessment changed');
      expect(await entry('admission',recalibrated.input.idempotency_key)).toEqual(registered);
      await denied(service.save(writer.proof,scope,{...recalibrated.input,idempotency_key:randomUUID()}),'source already reserved');
      expect(await decisions()).toBe(5);

      stage='native-conflict';
      const collision=create('collision','Order extra labels.','Stock is low.');
      const conflict=await machine.capturePending(writer.proof,scope,{...collision.input,content:'Different native content.'});
      await denied(save(collision),'native key conflict');
      const heldCount=captures;
      await denied(save(collision),'native key conflict');
      expect((await entry('hold',collision.input.idempotency_key)).reason).toBe('native key conflict');
      await denied(service.save(writer.proof,scope,{...collision.input,idempotency_key:randomUUID()}),'source already reserved');
      expect(captures).toBe(heldCount);
      expect((await machine.pendingRead(writer.proof,scope,(conflict.pending as {id:string}).id)).captureReceipt===conflict.captureReceipt).toBe(true);
      expect(await decisions()).toBe(5);
      stage='native-deadline';
      for(const late of ['resolved','rejected']){
        const stalled=create('stall-'+late,'Count containers.',late);
        const op=stalled.input.idempotency_key;
        const observed:Record<string,unknown>[]=[];
        let finish:()=>void=()=>{};
        const blocked=new Promise<void>(resolve=>{finish=resolve;});
        onCommit=async result=>{
          observed.push(result);
          await blocked;
          if(late==='rejected'){throw new LocalIdentityError('unknown');}
        };
        const baseline=await decisions(),before=captures;
        const start=performance.now();
        const safety=setTimeout(finish,3200);
        try{
          await denied(save(stalled),'native outcome unknown');
          expect(performance.now()-start).toBeLessThan(3100);
          expect(observed.length).toBe(1);
        }finally{clearTimeout(safety);onCommit=undefined;finish();}
        await Bun.sleep(10);
        expect(captures).toBe(before+1);
        expect(await decisions()).toBe(baseline);
        expect((await db`SELECT kind FROM resume.auto WHERE operation=${op} ORDER BY kind`).map((row:{kind:string})=>row.kind))
          .toEqual(['admission','attempt']);
        const replay=await unattendedDecisions(db,options()).save(writer.proof,scope,stalled.input);
        expect(replay.native.proposalId).toBe((observed[0]!.pending as {id:string}).id);
        expect(replay.native.receiptId).toBe(JSON.parse(String(observed[0]!.captureReceipt)).receipt_id);
        expect(replay.decision.state).toBe('approved');
        expect(await decisions()).toBe(baseline+1);
      }
      expect(humanCalls).toBe(humanBaseline);
      stage='client-save';
      const beforeClient=await decisions();
      expect(beforeClient).toBe(7);
      // The synthetic authority supplies only the exact lifecycle and
      // digest inputs for an authenticated journal link. No new app grants.
      const observe:Lifecycle=async(grant,link)=>{
        if(grant.installationId!==partition.installationId||grant.groupId!==groupId||
          grant.workspaceId!==workspaceId||grant.account!==accountId){throw new Error('denied');}
        const rows=await f.owner`SELECT s.state,s.current_version AS "currentVersion",
          EXISTS(SELECT 1 FROM allura.local_review_submissions sub WHERE
            (sub.group_id,sub.workspace_id,sub.proposal_id,sub.version)=
            (a.group_id,a.workspace_id,a.proposal_id,a.initial_version)) AS submitted,
          e.payload->>'trace_type' AS trace_type,e.payload->'metadata' AS metadata,e.payload->'threshold' AS threshold
          FROM allura.capture_pending_associations a
          JOIN allura.proposal_state s ON (s.group_id,s.workspace_id,s.id,s.requester_id)=
            (a.group_id,a.workspace_id,a.proposal_id,a.device_principal_id)
          JOIN allura.events e ON (e.group_id,e.workspace_id,e.id,e.actor_id)=
            (a.group_id,a.workspace_id,a.event_id,a.device_principal_id)
          JOIN allura.capture_receipts r ON (r.group_id,r.workspace_id,r.id,r.event_id,r.principal_id)=
            (a.group_id,a.workspace_id,a.receipt_id,a.event_id,a.device_principal_id)
          WHERE a.group_id=${groupId} AND a.workspace_id=${workspaceId}::uuid
            AND a.installation_id=${partition.installationId}::uuid AND a.owner_account_id=${accountId}::uuid
            AND a.device_principal_id=${writer.id}::uuid AND a.proposal_id=${link.proposalId}::uuid
            AND a.receipt_id=${link.receiptId}::uuid AND a.event_id=${link.eventId}::uuid
            AND r.digest=${link.digest} AND r.created_at=${link.acceptedAt}::timestamptz`;
        if(rows.length!==1){throw new Error('stale');}
        return rows[0];
      };
      const decisions052=decisionMachine(native,f.config,db,options(),observe,()=>true);
      const packaged=await Bun.file('release.json').exists();
      const dashboard=packaged?'dashboard':join(f.dir,'assets');
      if(!packaged){await buildDashboard(dashboard);}
      const principal=(await native.snapshot(loginName))!.principalId;
      const offers=new WeakMap<Request,unknown>(),incoming=new WeakMap<Request,string>();
      let offline=false,delay=0,activeReads=0,peak=0,observations=0,linkReads=0;
      let afterObservation:(()=>Promise<void>)|undefined;
      class Sources implements Repository{
        private readonly base=options().repository;
        resolve(...args:Parameters<Repository['resolve']>){return this.base.resolve(...args);}
        record(...args:Parameters<Repository['record']>){return this.base.record(...args);}
        folder(...args:Parameters<Repository['folder']>){return this.base.folder(...args);}
        audit(...args:Parameters<Repository['audit']>){return this.base.audit(...args);}
        links(grant:Grant){linkReads++;return this.base.links?.(grant)??[];}
      }
      const application=await createResumeApplication({
        store:native,config:f.config,peer:r=>incoming.get(r)??null,offer:r=>offers.get(r),
        dashboard,writer:db,reader:readDb,options:{...options(),repository:new Sources()},
        async observe(grant,link){
          if(offline){throw new Error('offline');}
          if(grant.kind!=='human'){return observe(grant,link);}
          activeReads++;
          peak=Math.max(peak,activeReads);
          observations++;
          try{
            if(delay){await Bun.sleep(delay);}
            const row=await observe(grant,link);
            const hook=afterObservation;
            afterObservation=undefined;
            await hook?.();
            return row;
          }finally{activeReads--;}
        },
        human(account){
          if(account.accountId!==accountId||account.principalId!==principal){return;}
          return {...partition,account:accountId,principal,owner:accountId,device:'home',kind:'human',
            rights:['read'],accountRevision,coverage:'complete',policy};
        },
      });
      const handler=(request:Request,offer?:unknown)=>{
        incoming.set(request,'127.0.0.1');
        if(offer!==undefined){offers.set(request,offer);}
        return application(request);
      };
      const home=(browser:IdentityBrowserClient,fields:object={},headers:Record<string,string>={})=>{
        const body=JSON.stringify({...scope,requestId:randomUUID(),...fields});
        return browser.handler(new Request(f.config.origin+decisionPath,{method:'POST',body,
          headers:{'content-type':'application/json','content-length':String(Buffer.byteLength(body)),
            origin:f.config.origin,'sec-fetch-site':'same-origin','x-allura-csrf':browser.csrf,
            cookie:[...browser.cookies].map(([name,value])=>name+'='+value).join('; '),...headers}}));
      };
      async function refusedHome(result:Promise<Response>,status:number){
        const response=await result;
        expect(response.status).toBe(status);
        expect((await response.text()).length).toBe(0);
      }
      const client=privateClient(handler,f.config.origin,scope);
      stage='ordinary-projects';
      for(const target of [scope,secondScope]){
        const ordinary=privateClient(handler,f.config.origin,target,false);
        const note={content:'Check the loading dock.',source:'test',operation_key:randomUUID()};
        const saved=await ordinary(other,'save_for_review',note);
        expect(saved.response.status).toBe('verified');
        expect(saved.response.state).toBe('pending');
        expect(saved.response.policy).toBeUndefined();
        const result=await ordinary(other,'check_saved_item',{id:saved.response.id});
        expect(result.response.id).toBe(saved.response.id);
        expect(result.response.original_excerpt).toBe(note.content);
        expect(result.response.policy).toBeUndefined();
        const search=await ordinary(other,'ask_allura',{query:'Where is the loading dock?'});
        expect(search.response.status).toBe('no_approved_match');
        expect(search.response.decision).toBeUndefined();
      }
      const unsupported=privateClient(handler,f.config.origin,secondScope,true);
      const refusedOffer=await unsupported(other,'save_for_review',{
        content:'Keep the original contract.',source:'test',operation_key:randomUUID()});
      expect(refusedOffer.response.error).toBe('decision_contract_unavailable');
      expect(refusedOffer.writes).toBe(0);
      expect(await decisions()).toBe(beforeClient);
      stage='client-save';
      const details={owner:'Produce team',change:'Moved vegetables from the shelf to the refrigerator.',
        blocker:'Waiting for the new storage bins.',next:'Label the bins before the next delivery.'};
      const sample=create('produce','Refrigerate the vegetables.','Cold storage prevents spoilage.',
        ' '.repeat(1510)+'Last bytes.',Date.now(),details);
      const args={content:sample.input.content,source:'test',operation_key:sample.input.idempotency_key};
      const {response:saved,writes}=await client(writer,'save_for_review',args);
      if(saved.error){
        const known=['decision_contract_unavailable','verification_failed','identity_mismatch','connection_failed',
          'action_rejected','save_unverified','readback_unverified','lookup_failed'].indexOf(saved.error);
        stage='client-save-'+(known+1)+'-'+writes;
      }
      expect(saved.status).toBe('verified');
      expect(writes).toBe(1);
      expect(saved.state).toBe('pending');
      expect(saved.policy.state).toBe('approved');
      expect(saved.policy.actor).toBe('policy');
      expect(saved.policy.sourceId).toBe(sample.source.sourceId);
      expect(saved.policy.version).toBe(1);
      expect(saved.native.proposalId).toBe(saved.id);
      expect(saved.native.digest===captureDigest(scope,writer.id,normalizeCapture(sample.input))).toBe(true);
      const proof=await service.inspect(writer.proof,scope,args.operation_key);
      expect(proof.audit.native).toEqual(saved.native);
      expect(proof.receipt.receiptId).toBe(saved.policy.receiptId);
      expect(proof.receipt.at).toBe(saved.policy.decidedAt);
      stage='client-ask';
      const ask={query:'Why should we keep vegetables in the refrigerator?'};
      const {response:answer}=await client(writer,'ask_allura',ask);
      expect(answer.status).toBe('approved_matches');
      expect(answer.items).toEqual([]);
      expect(answer.native).toEqual(saved.native);
      expect(answer.decision.receiptId).toBe(saved.policy.receiptId);
      expect(answer.decision.sourceId).toBe(sample.source.sourceId);
      expect(answer.decision.version).toBe(1);
      expect(answer.decision.decidedAt).toBe(proof.receipt.at);
      expect(answer.decision.decision===sample.source.decision&&answer.decision.why===sample.source.why).toBe(true);
      expect(answer.decision).toMatchObject(details);
      expect(answer.requested).toBe('Auto');
      expect(answer.effective).toBe('Auto');
      expect(answer.coverage).toBe('complete');
      expect(answer.history).toBe('off');
      stage='client-reader';
      const readOnly=await client(reader,'ask_allura',ask);
      expect(readOnly.response.decision).toEqual(answer.decision);
      expect(readOnly.response.native).toBeNull();
      expect(JSON.stringify(readOnly).includes(saved.id)).toBe(false);
      expect(readOnly.writes).toBe(0);
      stage='client-check';
      const check={id:saved.id};
      const checked=await client(writer,'check_saved_item',check);
      expect(checked.writes).toBe(0);
      expect(checked.response.policy).toEqual(saved.policy);
      expect(checked.response.native).toEqual(saved.native);
      expect(checked.response.state).toBe('pending');
      expect(checked.response.original_excerpt===args.content.slice(0,1490)).toBe(true);
      const legacy=await client(writer,'check_saved_item',{id:(conflict.pending as {id:string}).id});
      expect(legacy.response.state).toBe('pending');
      expect(legacy.response.policy).toBeNull();
      stage='client-reconcile';
      expect((await client(writer,'save_for_review',args)).response).toEqual(saved);
      const mismatch=await client(writer,'save_for_review',{...args,content:args.content+'!'});
      expect(mismatch.response.error).toBe('save_unverified');
      expect(mismatch.writes).toBe(1);
      expect(await decisions()).toBe(beforeClient+1);
      const refused=(result:typeof checked,outcome:string,http=0)=>{
        expect(result.outcome).toBe(outcome);
        expect(result.failure).toBe(http);
        expect(result.response.error).toBe(http?'connection_failed':'action_rejected');
        expect(Object.keys(result.response).sort()).toEqual(['error','project']);
        expect(result.writes).toBe(0);
      };
      stage='client-denials';
      refused(await client(other,'check_saved_item',check),'not_found');
      refused(await client(reader,'check_saved_item',check),'not_found');
      refused(await client(noSearch,'ask_allura',ask),'forbidden');
      // 052 intentionally masks non-native exceptions. Check the precise
      // service refusal and restoration too, without resetting handler quotas.
      const checkCurrent=()=>decisions052.pendingRead(writer.proof,scope,saved.id);
      const checkRestoredReceipt=async()=>{
        const result=await checkCurrent();
        expect((result.pending as {id:string}).id).toBe(saved.id);
        expect(JSON.parse(String(result.captureReceipt)).receipt_id).toBe(saved.native.receiptId);
      };
      context.consent=false;
      refused(await client(writer,'check_saved_item',check),'unknown');
      refused(await client(writer,'ask_allura',ask),'unknown');
      await denied(checkCurrent(),'denied');
      await denied(decisions052.approvedSearch(writer.proof,scope,ask.query,5),'denied');
      context.consent=true;
      await checkRestoredReceipt();
      sample.source.state='withdrawn';
      refused(await client(writer,'check_saved_item',check),'unknown');
      await denied(checkCurrent(),'denied');
      sample.source.state='available';
      await checkRestoredReceipt();
      expect(humanCalls).toBe(humanBaseline);
      stage='signed-in-browser';
      // A Bun fetch callback also receives the server. A browser must
      // never present that second argument as an MCP transport offer.
      const browserRequest=async(request:Request)=>{
        const response=await handler(request);
        if(response.status>=400&&response.status!==401){console.error('safe-stage: browser-http-'+response.status);}
        return response;
      };
      expect(await browserProof(f.dir,browserRequest,{origin:f.config.origin,loginName,password,choice:groupId+'/'+workspaceId},
        {...answer.decision,content:args.content})).toBeGreaterThan(12);
      stage='client-trace';
      const linked=create('produce-log',ask.query,'Consult the inventory log.');
      const traced={...linked.input,trace_type:'run',metadata:{source:'test',tags:['inventory']}};
      const captured=await decisions052.capturePending(writer.proof,scope,traced);
      const linkedId=(captured.pending as {id:string}).id;
      const linkedRecord=await service.inspect(writer.proof,scope,traced.idempotency_key);
      expect(linkedRecord.audit.native?.digest).toBe(captureDigest(scope,writer.id,normalizeCapture(traced)));
      expect(linkedRecord.audit.native?.proposalId).toBe(linkedId);
      expect((await client(reader,'ask_allura',ask)).response.decision.receiptId).toBe(linkedRecord.receipt.receiptId);
      expect(await decisions()).toBe(beforeClient+2);
      stage='client-cancel';
      const cancelled=create('cancelled','Cancelled capture.','No native write.');
      const abort=new AbortController();
      const active=options();
      const interrupted=decisionMachine(native,f.config,db,{...active,locate(...args){
        abort.abort(new Error('cancelled'));
        return active.locate(...args);
      }},observe,()=>true);
      await denied(interrupted.capturePending(writer.proof,scope,cancelled.input,abort.signal),'cancelled');
      expect((await db`SELECT 1 FROM resume.auto WHERE operation=${cancelled.input.idempotency_key}`).length).toBe(0);
      expect(await decisions()).toBe(beforeClient+2);
      const recoveryKey=randomUUID();
      const resumed=await decisions052.capturePending(writer.proof,scope,{...cancelled.input,idempotency_key:recoveryKey});
      expect((resumed.pending as {state:string}).state).toBe('pending');
      expect((await entry('admission',recoveryKey)).sourceId).toBe(cancelled.source.sourceId);
      expect(await decisions()).toBe(beforeClient+3);
      stage='later-owner';
      const later=new IdentityBrowserClient(handler,f.config.origin);
      await login(later);
      const query=new URLSearchParams({group_id:groupId,workspace_id:workspaceId});
      for(const item of evidence){
        const result=await later.request('/auth/local/pending/'+item.id+'?'+query);
        expect(result.status).toBe(200);
        expect(result.body).toEqual(item.pending);
      }
      stage='home-current';
      const detail={evidence:{sourceId:'produce',version:1,receiptId:saved.policy.receiptId}};
      const linkedDetail={evidence:{sourceId:'produce-log',version:1,receiptId:linkedRecord.receipt.receiptId}};
      async function overview(){
        const response=await home(later,{overview:true});
        expect(response.status).toBe(200);
        return ((await response.json()) as ResumeResult).overview!.items.map(row=>row.receiptId);
      }
      expect(await overview()).toContain(linkedRecord.receipt.receiptId);
      expect(linkReads).toBeGreaterThan(0);
      async function pausedHome(fields:object){
        let observed!:()=>void,resume!:()=>void;
        const started=new Promise<void>(resolve=>{observed=resolve;});
        const waiting=new Promise<void>(resolve=>{resume=resolve;});
        afterObservation=()=>{observed();return waiting;};
        const response=home(later,fields);
        await Promise.race([started,response.then(()=>{throw new Error('missed observation');})]);
        return {response,resume};
      }
      expect((await home(later,linkedDetail)).status).toBe(200);
      await refusedHome(home(later,{workspaceId:randomUUID()}),403);
      await refusedHome(home(later,{groupId:'allura-other'}),403);
      await refusedHome(home(later,{}, {origin:'https://example.invalid'}),403);
      await refusedHome(home(later,{}, {'x-allura-csrf':'invalid'}),403);
      await refusedHome(home(later,{evidence:{...detail.evidence,receiptId:saved.native.receiptId}}),409);
      offline=true;
      await refusedHome(home(later,detail),503);
      refused(await client(reader,'ask_allura',ask),'unknown');
      offline=false;
      expect((await home(later,detail)).status).toBe(200);
      stage='client-invite';
      // The independent reviewer uses a second device throughout. The
      // owner keeps the original peer and the full native request limit.
      const reviewer=new IdentityBrowserClient(request=>{
        incoming.set(request,'127.0.0.2');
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
      stage='home-concurrent';
      const [valid,forbidden]=await Promise.all([home(later,detail),home(reviewer,detail)]);
      expect(valid.status).toBe(200);
      await refusedHome(Promise.resolve(forbidden),403);
      stage='client-review';
      const review='/auth/local/workspace/review/';
      const reviewed={proposalId:linkedId,version:1};
      const pending=await pausedHome(linkedDetail);
      expect((await later.request(review+'submit?'+query,reviewed)).status).toBe(200);
      const approve={...reviewed,eventId:linkedRecord.audit.eventId,operationKey:randomUUID(),
        decision:'approve',rationale:'Independent synthetic review'};
      expect((await later.request(review+'decide?'+query,approve)).status).toBe(404);
      const submitted=await machine.pendingRead(writer.proof,scope,linkedId);
      expect((submitted.pending as {state:string}).state).toBe('pending');
      await denied(decisions052.pendingRead(writer.proof,scope,linkedId),'stale');
      await refusedHome(home(later,linkedDetail),409);
      expect(await overview()).not.toContain(linkedRecord.receipt.receiptId);
      const interim=await decisions052.approvedSearch(reader.proof,scope,ask.query,5);
      const metadata=(interim as Record<symbol,unknown>)[SEARCH_METHODS] as {decisions:{item:{receiptId:string}}};
      expect(metadata.decisions.item.receiptId).toBe(saved.policy.receiptId);
      const approved=await reviewer.request(review+'decide?'+query,approve);
      pending.resume();
      expect(approved.status).toBe(200);
      await refusedHome(pending.response,409);
      expect((await reviewer.request('/auth/local/logout',{})).status).toBe(204);
      stage='client-mixed';
      const validAudit=auditExpiry;
      auditExpiry=Date.now()-1;
      await denied(checkCurrent(),'stale');
      const reviewedCheck=await client(writer,'check_saved_item',{id:linkedId});
      expect(reviewedCheck.response.state).toBe('approved');
      expect(reviewedCheck.response.historical_policy.receiptId).toBe(linkedRecord.receipt.receiptId);
      expect(reviewedCheck.response.policy).toBeNull();
      linked.source.state='withdrawn';
      await denied(decisions052.pendingRead(writer.proof,scope,linkedId),'denied');
      linked.source.state='available';
      auditExpiry=validAudit;
      for(const device of [writer,reader]){
        const {response:mixed}=await client(device,'ask_allura',ask);
        expect(mixed.status).toBe('approved_matches');
        expect(mixed.items.length).toBe(1);
        expect(mixed.items[0].id).toBe(approved.body.semantic_version_id);
        expect(mixed.decision).toEqual(answer.decision);
        expect(mixed.native).toEqual(device===writer?saved.native:null);
        expect(mixed.coverage).toBe('complete');
      }
      stage='home-changes';
      const afterReview=await overview();
      expect(afterReview).not.toContain(linkedRecord.receipt.receiptId);
      expect(afterReview).toContain(saved.policy.receiptId);
      await refusedHome(home(later,linkedDetail),409);
      sample.source.state='withdrawn';
      const afterWithdrawal=await overview();
      expect(afterWithdrawal).not.toContain(saved.policy.receiptId);
      expect(afterWithdrawal).toContain(a.decision.receiptId);
      await refusedHome(home(later,detail),409);
      const without=await client(reader,'ask_allura',ask);
      expect(without.response.items[0].id).toBe(approved.body.semantic_version_id);
      expect(JSON.stringify(without.response).includes(saved.policy.receiptId)).toBe(false);
      expect(JSON.stringify(without.response).includes(sample.source.why)).toBe(false);
      sample.source.state='available';
      expect((await home(later,detail)).status).toBe(200);
      stage='home-delayed';
      // 31 additional native captures plus nine current heads. At 55 ms
      // per observation even one sequential pass would miss the deadline.
      const extra=31;
      let newest='';
      for(let i=0;i<extra;i++){
        const result=await save(create('bulk-'+i,'Index the archive '+i+'.','Keep related files together.'));
        expect(result.decision.state).toBe('approved');
        newest=result.decision.receiptId;
      }
      observations=0;peak=0;delay=55;
      const populated=await pausedHome({overview:true});
      try{
        // This source duplicates a calibration sample and must be held.
        const held=await save(create('sample-1','Review the archive.','Check the sample.'));
        expect(held.decision.state).toBe('held');
      }finally{populated.resume();}
      const complete=await populated.response;
      expect(complete.status).toBe(200);
      const result=await complete.json() as ResumeResult;
      expect(result.coverage).toBe('partial');
      expect(result.overview?.items[0]?.receiptId).toBe(newest);
      expect(result.overview?.items).toHaveLength(20);
      // Each pass needs only the visible twenty and one extra eligible
      // decision to prove partial coverage, even with an older tail.
      expect(observations).toBe(42);
      expect(await overview()).toEqual(result.overview!.items.map(item=>item.receiptId));
      expect(observations).toBe(84);
      expect(observations).toBeGreaterThanOrEqual(80);
      const summary=await home(later);
      expect(summary.status).toBe(200);
      expect(((await summary.json()) as ResumeResult).item?.receiptId).toBe(newest);
      expect(observations).toBe(86);
      expect((await home(later,detail)).status).toBe(200);
      expect(observations).toBe(88);
      delay=0;
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(8);
      const beforeRotationCount=await decisions();
      expect(beforeRotationCount).toBe(beforeClient+3+extra+1);
      stage='rotation';
      const rotated=await later.request('/auth/local/machines/rotate',{machineId:writer.id,expectedGeneration:1,
        consent:true,operationKey:randomUUID()});
      expect(rotated.status).toBe(200);
      const replacement=machine.proof(String(rotated.body.machineSecret));
      const caps=await machine.capabilities(replacement,scope);
      expect(caps.machineId).toBe(writer.id);
      expect(caps.generation).toBe(2);
      expect(caps.ceiling).toContain('memory:capture');
      expect((await machine.pendingRead(replacement,scope,a.native.proposalId)).captureReceipt===evidence[0]!.pending.captureReceipt).toBe(true);
      const beforeRotation=captures,priorAdmissions=await count('admission');
      await denied(service.inspect(replacement,scope,archive.input.idempotency_key));
      await denied(service.save(replacement,scope,changed.input));
      await denied(service.save(replacement,scope,create('after-rotation','Secure records.','Keep them safe.').input));
      expect(captures).toBe(beforeRotation);
      expect(await count('admission')).toBe(priorAdmissions);
      expect((await fresh.read(reader.proof,exact)).item?.receiptId).toBe(a.decision.receiptId);
      stage='revocation';
      for(const device of [writer,reader]){
        if(device===reader){expect((await client(reader,'ask_allura',ask)).response.decision).toEqual(answer.decision);}
        expect((await later.request('/auth/local/machines/revoke',{machineId:device.id,operationKey:randomUUID()})).status).toBe(200);
        if(device===reader){refused(await client(reader,'ask_allura',ask),'unauthorized',401);}
        const proof=device===writer?replacement:device.proof;
        await denied(fresh.read(proof,exact),'unauthorized');
        await denied(fresh.ask(proof,request,question,model),'unauthorized');
      }
      await denied(service.save(replacement,scope,archive.input),'unauthorized');
      await denied(service.inspect(replacement,scope,archive.input.idempotency_key),'unauthorized');
      expect((await fresh.read(other.proof,exact)).item?.receiptId).toBe(a.decision.receiptId);
      stage='client-revoked';
      const rotatedWriter={id:writer.id,secret:String(rotated.body.machineSecret)};
      refused(await client(rotatedWriter,'ask_allura',ask),'unauthorized',401);
      refused(await client(rotatedWriter,'check_saved_item',check),'unauthorized',401);
      expect(await decisions()).toBe(beforeRotationCount);
      stage='home-stale';
      const expired=new IdentityBrowserClient(handler,f.config.origin);
      expired.csrf=later.csrf;
      for(const [name,value] of later.cookies){expired.cookies.set(name,value);}
      const logout=await later.request('/auth/local/logout',{});
      stage='home-logout-'+logout.status;
      expect(logout.status).toBe(204);
      await refusedHome(home(expired,detail),403);
    }finally{await readDb.close();}
  }finally{await db.close();}
}

test('052 owner signs out before two automatic native saves and fresh local recall',async()=>{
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
    const line=error instanceof Error?error.stack?.match(/resume-auto-worker\.test\.ts:(\d+):/)?.[1]:undefined;
    console.error('safe-stage: '+stage+(line?'-'+line:''));
    throw new Error('Unattended journey failed');
  }
},120_000);
