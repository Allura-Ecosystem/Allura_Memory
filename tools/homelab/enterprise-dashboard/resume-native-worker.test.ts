// Only the private 052 export runs this worker. No caller-provided target.
import {SQL} from 'bun';
import {test,expect} from 'bun:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {LocalIdentityService} from '../src/local-identity.ts';
import {LocalMachineService} from '../src/local-machine.ts';
import {createLocalIdentityHandler} from '../src/local-identity-api.ts';
import {readLocalSession} from '../src/local-account-view.ts';
import {normalizeCapture,captureDigest} from '../src/capture.ts';
import {approvedLocalEmbedder} from '../src/embedding.ts';
import {IdentityBrowserClient,localIdentityFixture} from './local-account-browser-fixture.ts';
import {ownedInput} from './resume-owned.ts';
import {upgradeFixture} from './resume-upgrade.ts';
import {createJournalSchema,provision} from './resume-journal-fixture.ts';
import {createAssessmentAdapter,sourceBinding,type FirstPartySource,type Folder} from './resume-assessment.ts';
import type {Grant} from './resume.ts';
import type {ResumeScope} from './resume-contract.ts';
import {nativeDecisions,type Admission} from './resume-native.ts';

let stage='startup';
async function denied(work:Promise<unknown>){
  expect(await work.then(()=>false,()=>true)).toBe(true);
}
const passphrase=()=> 'Test account '+randomBytes(24).toString('hex')+'!';
async function login(client:IdentityBrowserClient,loginName:string,password:string){
  expect((await client.context('login')).status).toBe(200);
  expect((await client.request('/auth/local/login',{loginName,passphrase:password})).status).toBe(200);
  const session=await client.request('/auth/local/session');
  const kit=await client.request('/auth/local/recovery-kit/issue',{
    expectedAccountRevision:session.body.accountRevision,operationKey:randomUUID()});
  expect(kit.status).toBe(201);
  expect((await client.request('/auth/local/recovery-kit/acknowledge',{
    kitId:kit.body.kitId,expectedRevision:kit.body.revision})).status).toBe(200);
  const ready=readLocalSession((await client.request('/auth/local/session')).body,'allura-local-display-v1');
  expect(ready.state).toBe('ready');
  return ready;
}
async function invite(owner:IdentityBrowserClient,peer:IdentityBrowserClient,scope:ResumeScope){
  const password=passphrase();
  const issued=await owner.request('/auth/local/invitations',{...scope,recipientLabel:'Other reader',
    capabilities:['memory:read'],expectedGrantRevision:0,operationKey:randomUUID()});
  expect(issued.status).toBe(201);
  const invitationProof=issued.body.invitationProof;
  expect((await peer.context('invitation')).status).toBe(200);
  const preview=await peer.request('/auth/local/invitations/preview',{invitationProof});
  expect(preview.status).toBe(200);
  expect((await peer.request('/auth/local/invitations/consent',{invitationProof,
    reviewedInvitationId:preview.body.invitationId,reviewedProposalRevision:preview.body.proposalRevision,
    reviewedProposalDigest:preview.body.proposalDigest,reviewedProposalFormat:preview.body.proposalFormat,
    choice:'accept',loginName:'otherreader',
    displayName:'Other reader',passphrase:password})).status).toBe(202);
  const status=await owner.request('/auth/local/invitations/'+issued.body.invitationId);
  expect((await owner.request('/auth/local/invitations/confirm',{invitationId:status.body.invitationId,
    expectedRevision:status.body.revision,operationKey:randomUUID()})).status).toBe(200);
  const ready=await login(peer,'otherreader',password);
  expect(ready.scopes.some(s=>s.workspaceId===scope.workspaceId&&s.capabilities.includes('memory:read'))).toBe(true);
}

// Operator-only registration. The service may read this immutable admission,
// never issue a new one by inspecting a pending proposal.
async function provisionJournal(connection:string,project:string,entries:Omit<Admission,'issuedAt'>[]){
  const admin=new SQL(connection,{max:1});
  try{
    await createJournalSchema(admin);
    const writer=await provision(admin,connection,project),reader=await provision(admin,connection,project,'resume_reader');
    await admin`CREATE TABLE resume.admissions(operation text PRIMARY KEY, body jsonb NOT NULL,
      issued bigint NOT NULL DEFAULT floor(extract(epoch FROM clock_timestamp())*1000))`;
    for(const entry of entries){
      await admin`INSERT INTO resume.admissions(operation,body) VALUES(${entry.operationKey},${entry}::jsonb)`;
    }
    await admin`GRANT SELECT ON resume.admissions TO resume_first`;
    return {writer:writer.url,reader:reader.url,key:Buffer.from(writer.key,'hex')};
  }finally{await admin.close();}
}

async function exercise(url:string,f:Awaited<ReturnType<typeof localIdentityFixture>>,native:Awaited<ReturnType<typeof upgradeFixture>>){
  stage='bootstrap';
  expect(native.workspaceGrantsReady&&native.semanticReady&&native.captureReady).toBe(true);
  let captures=0,failDeviceRead=false;
  class ObservedMachine extends LocalMachineService{
    override capturePending(...args:Parameters<LocalMachineService['capturePending']>){
      captures++;
      return super.capturePending(...args);
    }
    override async pendingRead(...args:Parameters<LocalMachineService['pendingRead']>){
      if(failDeviceRead&&'credentialDigest' in args[0]){
        failDeviceRead=false;
        throw new Error('unavailable');
      }
      return super.pendingRead(...args);
    }
  }
  const machine=new ObservedMachine(native,f.config);
  const api=createLocalIdentityHandler(new LocalIdentityService(native),f.config,()=>'127.0.0.1',Date.now,machine);
  const owner=new IdentityBrowserClient(api,f.config.origin),peer=new IdentityBrowserClient(api,f.config.origin);
  const password=passphrase(),loginName='nativeowner';
  expect((await owner.context('bootstrap')).status).toBe(200);
  expect((await owner.request('/auth/local/bootstrap',{setupProof:f.setupProof,loginName,
    displayName:'Native owner',passphrase:password})).status).toBe(201);
  const session=await login(owner,loginName,password);
  const {groupId,workspaceId}=session.scopes.find(s=>s.kind==='home')!;
  const scope={groupId,workspaceId},partition={...scope,installationId:f.config.installationId};
  const project=JSON.stringify([partition.installationId,groupId,workspaceId]);
  stage='invite';
  await invite(owner,peer,scope);
  stage='enroll';
  async function enroll(label:string,write:boolean,search=true){
    const result=await owner.request('/auth/local/machines/enroll',{...scope,label,...(search?{approvedSearch:true}:{}),
      ceiling:write?['memory:capture','memory:read']:['memory:read'],consent:true,
      expiresAt:new Date(Date.now()+3600000).toISOString(),operationKey:randomUUID()});
    expect(result.status).toBe(201);
    return {id:String(result.body.machineId),proof:machine.proof(String(result.body.machineSecret))};
  }
  const writer=await enroll('Writing device',true),reader=await enroll('Reading device',false);
  const other=await enroll('Other device',true);
  const noSearch=await enroll('No search consent',false,false);
  const account=await native.snapshot(loginName);
  if(!account?.active){throw new Error('missing account');}
  const {accountId,accountRevision}=account;
  const policy:Grant['policy']={revision:1,requested:'Auto',enabled:true,rule:{above:0.70}};
  const context:Folder={...partition,folder:'archives',system:'test',category:'routine',policyRevision:1,
    audienceRevision:1,consentRevision:1,readers:[accountId],enabled:true,consent:true};
  const ref={sourceId:'archive-handbook',version:1};
  const decision='Store records upstairs.',why='The basement floods.';
  const prefix=(decision+' '+why+' ').padEnd(1490,'x');
  const source:FirstPartySource={...ref,context,principal:writer.id,author:accountId,readers:[accountId],
    title:'Archive storage',decision,why,content:prefix+' Final line.',state:'available',firstParty:true,
    createdAt:Date.now()-100,classification:'routine'};
  const second={...source,sourceId:'closing-checklist',title:'Closing time',decision:'Close the gate.',
    why:'Keep the animals inside.',content:'Close the gate to keep the animals inside.'};
  const invalid=[{...source,sourceId:'x'.repeat(201)},{...source,sourceId:'invalid-reason',why:' '}];
  const records=new Map([source,second,...invalid].map(row=>[row.sourceId,{source:row,binding:sourceBinding(row)}]));
  const authority=createAssessmentAdapter({
    resolve(device,target):Grant|undefined{
      if(target.workspaceId!==workspaceId||target.groupId!==groupId||![writer.id,reader.id,other.id,noSearch.id].includes(device)){return;}
      return {...partition,principal:device,device,kind:'agent',owner:accountId,account:accountId,accountRevision,
        coverage:'complete',policy,rights:[reader.id,noSearch.id].includes(device)?['read']:['read','capture']};
    },
    folder:()=>context,
    record:(_,target)=>target.version===1?records.get(target.sourceId):undefined,
    audit:()=>({context,status:'complete',startedAt:100,completedAt:1_500_000_000_000,expiresAt:4_000_000_000_000,
      outcomes:Array.from({length:10},(_,i)=>({id:'review-'+i,sourceId:'sample-'+i,author:'writer',
        authorPrincipal:'writer-principal',reviewer:'peer',reviewerPrincipal:'peer-principal',reviewerKind:'human' as const,
        authorized:true,at:1_400_000_000_000,result:'approved' as const}))}),
  });
  function registration(row:FirstPartySource){
    const ref={sourceId:row.sourceId,version:row.version};
    const base={idempotency_key:randomUUID(),content:row.content};
    const input=row===second?{...base,metadata:{source:'test'}}:
      {...base,metadata:{source:'test',source_id:ref.sourceId},trace_type:'run'};
    const digest=captureDigest(scope,writer.id,normalizeCapture(input));
    const stamp=authority.source(authority.resolve(writer.id,scope)!,ref)!.assessment.stamp!;
    const entry={...partition,...ref,device:writer.id,account:accountId,accountRevision,
      operationKey:input.idempotency_key,digest,policy,inputDigest:stamp.inputDigest};
    return {input,ref,entry};
  }
  const first=registration(source),freshSave=registration(second),malformed=invalid.map(registration);
  const {input,entry:{digest}}=first;
  const old={...input,idempotency_key:randomUUID()};
  const prior=await machine.capturePending(writer.proof,scope,old);
  const access=await provisionJournal(url,project,[first,freshSave,...malformed].map(item=>item.entry));
  const writerDb=new SQL(access.writer,{max:1});
  const count=async()=>Number((await writerDb`SELECT count(*) AS n FROM resume.events`)[0].n);
  async function admission(operation:string){
    const [row]=await writerDb`SELECT body,issued FROM resume.admissions WHERE operation=${operation}`;
    return row?{...row.body,issuedAt:Number(row.issued)} as Admission:undefined;
  }
  const ownerRead=(client:IdentityBrowserClient)=>async(target:ResumeScope,id:string)=>{
    const cookie=client.cookies.get('__Host-allura_session');
    const query=new URLSearchParams({group_id:target.groupId,workspace_id:target.workspaceId});
    const result=await client.request('/auth/local/pending/'+id+'?'+query);
    if(result.status!==200){throw new Error('denied');}
    const current=readLocalSession((await client.request('/auth/local/session')).body,'allura-local-display-v1');
    const identity=await native.snapshot(current.self.loginName);
    if(!cookie||client.cookies.get('__Host-allura_session')!==cookie||current.state!=='ready'||!identity?.active||
      identity.installationId!==current.installation?.installationId||identity.accountRevision!==current.accountRevision){
      throw new Error('denied');
    }
    return {accountId:identity.accountId,accountRevision:identity.accountRevision,
      installationId:identity.installationId,observation:result.body};
  };
  const options={partition,machine,authority,key:access.key,admission,ownerRead:ownerRead(owner)};
  const service=nativeDecisions(writerDb,options);
  const save=()=>service.save(writer.proof,scope,ref,input);
  const request={...scope,requestId:randomUUID()};
  const question='Why move the records to a higher floor?';
  const model=approvedLocalEmbedder();
  try{
    stage='preflight';
    const baseline=captures;
    for(const attempt of malformed){
      await denied(service.save(writer.proof,scope,attempt.ref,attempt.input));
      expect(captures).toBe(baseline);
    }
    const mismatch={...input,metadata:{source:'test',source_id:'different-id'}};
    const mismatchDigest=captureDigest(scope,writer.id,normalizeCapture(mismatch));
    await denied(nativeDecisions(writerDb,{...options,admission:async()=>({...first.entry,digest:mismatchDigest,issuedAt:1})})
      .save(writer.proof,scope,ref,mismatch));
    expect(captures).toBe(baseline);
    stage='admission';
    await denied(service.save(writer.proof,scope,ref,old));
    // Even a matching registration issued after an existing capture is too late.
    const late=await admission(input.idempotency_key);
    if(!late){throw new Error('missing admission');}
    await denied(nativeDecisions(writerDb,{...options,admission:async()=>({...late,operationKey:old.idempotency_key})})
      .save(writer.proof,scope,ref,old));
    const issuedAt=Date.parse(JSON.parse(String(prior.captureReceipt)).accepted_at);
    await denied(nativeDecisions(writerDb,{...options,admission:async()=>({...late,issuedAt,operationKey:old.idempotency_key})})
      .save(writer.proof,scope,ref,old));
    await denied(service.save(other.proof,scope,ref,input));
    await denied(service.save(reader.proof,scope,ref,input));
    await denied(service.save(writer.proof,{...scope,workspaceId:randomUUID()},ref,input));
    await denied(service.save(writer.proof,scope,ref,{...input,threshold:1}));
    source.firstParty=false;
    await denied(save());
    source.firstParty=true;
    expect(await count()).toBe(0);
    stage='lost-readback';
    let proposal='';
    const interrupted=nativeDecisions(writerDb,{...options,ownerRead:async(_,id)=>{
      proposal=id;throw new Error('unavailable');
    }});
    await denied(interrupted.save(writer.proof,scope,ref,input));
    expect(proposal.length).toBe(36);
    const original=await machine.pendingRead(writer.proof,scope,proposal);
    const verifiedOwner=await ownerRead(owner)(scope,proposal);
    expect(original).toEqual(verifiedOwner.observation);
    expect(original.captureReceipt===prior.captureReceipt).toBe(false);
    await denied(ownerRead(peer)(scope,proposal));
    await denied(machine.pendingRead(other.proof,scope,proposal));
    await denied(nativeDecisions(writerDb,{...options,ownerRead:ownerRead(peer)}).save(writer.proof,scope,ref,input));
    for(const mismatch of [{observation:prior},{accountId:randomUUID()},{accountRevision:accountRevision+1},
      {installationId:randomUUID()}]){
      await denied(nativeDecisions(writerDb,{...options,ownerRead:async()=>({...verifiedOwner,...mismatch})})
        .save(writer.proof,scope,ref,input));
    }
    expect(await count()).toBe(0);
    stage='device-readback';
    failDeviceRead=true;
    await denied(save());
    expect(failDeviceRead).toBe(false);
    expect(await count()).toBe(0);
    stage='conflicting-retry';
    for(const changed of [{...input,content:prefix+' Different ending.'},{...input,trace_type:'tool'},
      {...input,metadata:{...input.metadata,source:'other'}}]){
      await denied(service.save(writer.proof,scope,ref,changed));
    }
    await denied(service.save(writer.proof,scope,{...ref,version:2},input));
    await denied(service.save(writer.proof,scope,{...ref,sourceId:'other'},input));
    policy.revision++;
    await denied(save());
    policy.revision--;
    expect(await count()).toBe(0);
    stage='publication';
    const changed=nativeDecisions(writerDb,{...options,ownerRead:async(target,id)=>{
      const result=await options.ownerRead(target,id);
      source.state='withdrawn';
      return result;
    }});
    await denied(changed.save(writer.proof,scope,ref,input));
    source.state='available';
    expect(await count()).toBe(0);
    stage='rotate-before-publication';
    const previous=writer.proof;
    const rotating=nativeDecisions(writerDb,{...options,ownerRead:async(target,id)=>{
      const evidence=await options.ownerRead(target,id);
      const rotated=await owner.request('/auth/local/machines/rotate',{machineId:writer.id,
        expectedGeneration:1,consent:true,operationKey:randomUUID()});
      expect(rotated.status).toBe(200);
      writer.proof=machine.proof(String(rotated.body.machineSecret));
      return evidence;
    }});
    await denied(rotating.save(previous,scope,ref,input));
    expect(writer.proof!==previous).toBe(true);
    await denied(machine.capabilities(previous,scope));
    expect(await count()).toBe(0);
    stage='retry';
    const saved=await save(),receipt=JSON.parse(String(original.captureReceipt));
    expect(saved.native.proposalId).toBe(proposal);
    expect(saved.native.eventId).toBe(receipt.event_id);
    expect(saved.native.receiptId).toBe(receipt.receipt_id);
    expect(saved.native.acceptedAt).toBe(receipt.accepted_at);
    expect(saved.native.digest===digest&&receipt.digest===digest).toBe(true);
    expect(saved.decision.actor.kind).toBe('policy');
    expect(saved.decision.state).toBe('approved');
    expect(saved.decision.receiptId).not.toBe(receipt.receipt_id);
    expect(await nativeDecisions(writerDb,options).save(writer.proof,scope,ref,input)).toEqual(saved);
    await denied(service.save(writer.proof,scope,ref,{...input,content:prefix+' Changed after publication.'}));
    await denied(service.inspect(other.proof,scope,input.idempotency_key));
    const inspect=()=>service.inspect(writer.proof,scope,input.idempotency_key);
    const record=await inspect();
    expect(record.audit.native).toEqual(saved.native);
    expect(record.audit.device).toBe(writer.id);
    expect(record.audit.account).toBe(accountId);
    expect(record.audit.assessment.score).toBeGreaterThan(0.70);
    expect(record.receipt).toEqual(saved.decision);
    expect(await count()).toBe(1);
    const current=(await ownerRead(owner)(scope,proposal)).observation;
    expect(current).toEqual(original);
    expect(current.pending).toEqual({id:proposal,version:1,currentVersion:1,state:'pending'});
    expect((await machine.approvedSearch(reader.proof,scope,'records',5)).items).toEqual([]);
    stage='fresh-reader';
    const db=new SQL(access.reader,{max:1});
    try{
      expect((await db`SELECT row_security_active('resume.events') AND
        NOT has_table_privilege(current_user,'resume.events','INSERT') AS restricted`)[0].restricted).toBe(true);
      const fresh=nativeDecisions(db,options);
      const ask=()=>fresh.ask(reader.proof,request,question,model);
      const exact={...request,evidence:{...ref,receiptId:saved.decision.receiptId}};
      const item=(await ask()).item;
      if(!item){throw new Error('missing result');}
      expect(item.receiptId).toBe(saved.decision.receiptId);
      expect(item?.decidedAt).toBe(saved.decision.at);
      expect(item?.why===why&&item.decision===decision&&item.content===undefined).toBe(true);
      expect((await fresh.read(reader.proof,exact)).item).toEqual({...item,content:input.content});
      await denied(fresh.read(reader.proof,{...exact,evidence:{...ref,receiptId:saved.native.receiptId}}));
      stage='no-search-consent';
      expect((await machine.capabilities(noSearch.proof,scope)).ceiling).toEqual(['memory:read']);
      await denied(fresh.read(noSearch.proof,exact));
      await denied(fresh.ask(noSearch.proof,request,question,model));
      stage='revoke-reader';
      const revoke=async(machineId:string)=>expect((await owner.request('/auth/local/machines/revoke',{
        machineId,operationKey:randomUUID()})).status).toBe(200);
      let revoked=false;
      const embedded:string[]=[];
      await denied(fresh.ask(reader.proof,request,question,{embed:async text=>{
        embedded.push(text);
        if(!revoked){await revoke(reader.id);revoked=true;}
        return model.embed(text);
      }}));
      expect(revoked).toBe(true);
      expect(embedded).toEqual([question]);
      await denied(ask());
      await denied(fresh.read(reader.proof,exact));
      expect((await fresh.read(writer.proof,exact)).item?.why===why).toBe(true);
      stage='one-save';
      expect(await count()).toBe(1);
      const before=captures;
      const single=await service.save(writer.proof,scope,freshSave.ref,freshSave.input);
      expect(captures).toBe(before+1);
      expect(single.decision.state).toBe('approved');
      expect(single.decision.actor.kind).toBe('policy');
      expect(new Set([saved.native.receiptId,saved.decision.receiptId,single.native.receiptId,single.decision.receiptId]).size).toBe(4);
      const observed=await machine.pendingRead(writer.proof,scope,single.native.proposalId);
      const nativeReceipt=JSON.parse(String(observed.captureReceipt));
      expect(nativeReceipt.digest===freshSave.entry.digest&&nativeReceipt.receipt_id===single.native.receiptId).toBe(true);
      expect(single.native.digest).toBe(freshSave.entry.digest);
      expect((await service.inspect(writer.proof,scope,freshSave.input.idempotency_key)).audit.sourceId).toBe(second.sourceId);
      expect((await fresh.read(other.proof,{...request,evidence:{...freshSave.ref,receiptId:single.decision.receiptId}}))
        .item?.content===second.content).toBe(true);
      stage='revoke-writer';
      await revoke(writer.id);
      await denied(save());
      await denied(inspect());
      await denied(service.ask(writer.proof,request,question,model));
      expect((await fresh.ask(other.proof,request,question,model)).item?.receiptId).toBe(saved.decision.receiptId);
      expect(await count()).toBe(2);
    }finally{await db.close();}
  }finally{await writerDb.close();}
}

test('052 native capture, signed-in account and separate policy receipt',async()=>{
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
    const line=error instanceof Error?error.stack?.match(/resume-native-worker\.test\.ts:(\d+):/)?.[1]:undefined;
    console.error('safe-stage: '+stage+(line?'-'+line:''));
    throw new Error('Native journey failed');
  }
},120_000);
