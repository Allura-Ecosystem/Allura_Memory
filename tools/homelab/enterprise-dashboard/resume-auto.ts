// Private development service. Only setup accepts a signed-in account.
// The adapter never receives a database owner or any native table privilege.
import {createHmac,timingSafeEqual} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {SQL,TransactionSQL} from 'bun';
import {LocalIdentityError} from '../src/local-identity-contract.ts';
import type {LocalIdentityService,LocalRequestContext} from '../src/local-identity.ts';
import {readLocalMachines,readLocalSession} from '../src/local-account-view.ts';
import type {LocalMachineService} from '../src/local-machine.ts';
import type {MachineContext} from '../src/local-machine-contract.ts';
import type {CaptureInput} from '../src/capture.ts';
import {assessmentRevision,createAssessmentAdapter,type Repository} from './resume-assessment.ts';
import {validateCaptureInput,validateCaptureSource,type Grant} from './resume.ts';
import type {ResumeScope,ResumeVersion} from './resume-contract.ts';
import type {Admission} from './resume-native.ts';
import type {journalStore} from './resume-journal.ts';

export type AutoOptions={
  partition:ResumeScope&{installationId:string};device:string;key:Uint8Array;
  machine:Pick<LocalMachineService,'capabilities'|'pendingRead'|'capturePending'|'approvedCoverage'|'list'>;
  repository:Repository;
  // Opt in explicitly. A separate signed enrollment is required.
  mode?:'SOC 2';
  // Immutable per-request projection. The signed enrollment never changes.
  snapshot?:PolicySnapshot;

  // Unique server-owned source version, independent of operation registration.
  locate:(grant:Grant,provider:string,content:string)=>ResumeVersion|undefined;
};
type Setup={
  identity:Pick<LocalIdentityService,'desktopOwner'|'session'>;
  context:LocalRequestContext;csrf:string;proof:MachineContext;consent:boolean;
};
export type PolicySnapshot={
  policy:Grant['policy'];cutoff:number;enrollmentId:string;original:Grant['policy'];
  current:(tx:TransactionSQL)=>Promise<void>;
};
type Kind='policy'|'policy-start'|'enrollment'|'activation'|'admission'|'attempt'|'confirmation'|'hold';
type Hold='native approval preceded journal hold'|'assessment changed'|'native key conflict'|'pre-existing or ambiguous native receipt';
type Reconcile=ReturnType<ReturnType<typeof journalStore>['reconcileNative']>;
type Guard={issuedAt:number;check:()=>void};

function check(value:unknown):asserts value{if(!value){throw new Error('denied');}}
const revision=(n:number)=>Number.isSafeInteger(n)&&n>0;
const text=(s:string)=>typeof s==='string'&&s.trim().length>0&&s.length<=200;

export function ledger(db:SQL,{partition,device,key}:Pick<AutoOptions,'partition'|'device'|'key'>){
  check(key.byteLength===32);
  const project=JSON.stringify([partition.installationId,partition.groupId,partition.workspaceId]);
  const lock=JSON.stringify(['auto-v1',project,device]);
  const mac=(kind:Kind,operation:string,body:string)=>createHmac('sha256',key)
    .update(JSON.stringify([lock,kind,operation,body])).digest('hex');
  async function load(tx:SQL|TransactionSQL,kind:Kind,operation:string){
    const [row]=await tx`SELECT body,mac FROM resume.auto WHERE project=${project}
      AND device=${device}::uuid AND kind=${kind} AND operation=${operation}`;
    if(!row){return;}
    check(/^[a-f0-9]{64}$/.test(row.mac)&&timingSafeEqual(Buffer.from(row.mac),Buffer.from(mac(kind,operation,row.body))));
    return JSON.parse(row.body);
  }
  async function append(tx:TransactionSQL,kind:Kind,operation:string,data:unknown){
    const body=JSON.stringify(data);
    const rows=await tx`INSERT INTO resume.auto(project,device,kind,operation,body,mac)
      VALUES(${project},${device}::uuid,${kind},${operation},${body},${mac(kind,operation,body)})
      ON CONFLICT DO NOTHING RETURNING kind`;
    if(!rows.length&&kind==='admission'){throw new Error('source already reserved');}
    check(rows.length===1);
  }
  function serialized<T>(work:(tx:TransactionSQL)=>Promise<T>){
    return db.begin(async tx=>{
      await tx`SELECT set_config('statement_timeout','3s',true),set_config('idle_in_transaction_session_timeout','4s',true)`;
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lock},0))`;
      return work(tx);
    });
  }
  return {project,device,load,append,serialized,enrollmentId:(value:unknown)=>mac('enrollment','',JSON.stringify(value))};
}
async function clock(tx:TransactionSQL){
  const [row]=await tx`SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS ms`;
  const ms=Number(row.ms);
  check(revision(ms));
  return ms;
}

export async function later(tx:TransactionSQL,than:number){
  let now=await clock(tx);
  if(now<=than){await tx`SELECT pg_sleep(0.002)`;now=await clock(tx);}
  check(now>than);
  return now;
}

// Whitelist durable fields. Neither the provider nor native identity response
// is serialized wholesale, even if a runtime object includes extra fields.
function binding(options:AutoOptions,grant:Grant){
  const {partition,repository}=options;
  const {installationId,groupId,workspaceId}=partition;
  const folder=repository.folder(grant),{revision:policyRevision,requested,enabled,rule}=grant.policy;
  check(grant.installationId===installationId&&grant.groupId===groupId&&grant.workspaceId===workspaceId&&
    grant.account===grant.owner&&text(grant.account)&&revision(grant.accountRevision)&&
    grant.kind==='agent'&&grant.principal===grant.device&&grant.rights.includes('read')&&
    enabled===true&&revision(policyRevision)&&
    (options.mode==='SOC 2'?requested==='SOC 2'&&rule===null:options.mode===undefined&&requested==='Auto'&&rule)&&
    folder&&folder.installationId===installationId&&folder.groupId===groupId&&folder.workspaceId===workspaceId&&
    folder.enabled===true&&folder.consent===true&&folder.policyRevision===policyRevision&&
    [folder.system,folder.category,folder.folder].every(text)&&revision(folder.audienceRevision)&&
    revision(folder.consentRevision)&&folder.readers.includes(grant.account)&&folder.readers.every(text)&&
    new Set(folder.readers).size===folder.readers.length);
  return {installationId,groupId,workspaceId,device:options.device,account:grant.account,accountRevision:grant.accountRevision,
    system:folder.system,category:folder.category,folder:folder.folder,readers:[...folder.readers].sort(),
    audienceRevision:folder.audienceRevision,consentRevision:folder.consentRevision,assessmentRevision,
    policy:{revision:policyRevision,requested,enabled,rule:rule===null||rule==='december-business'?rule:{above:rule.above}}};
}

export async function enableAuto(db:SQL,options:AutoOptions,setup:Setup){
  check(options.mode===undefined);
  return enroll(db,options,setup);
}

export async function enableIndependentReview(db:SQL,options:AutoOptions,setup:Setup){
  check(options.mode==='SOC 2');
  return enroll(db,options,setup);
}

// The owner's machine list carries the primary scope and any separately
// authorized projects. A summary without per-project grants cannot establish
// authority for a secondary project. Never fall back to the primary ceiling.
export function currentWriter(inventory:unknown,device:string,scope:ResumeScope){
  const matches=readLocalMachines(inventory,true).filter(row=>row.machineId===device);
  const row=matches[0];
  check(matches.length===1&&row&&row.status==='current');
  const selected=[row,...(row.grants??[])].filter(entry=>
    entry.groupId===scope.groupId&&entry.workspaceId===scope.workspaceId);
  const ceiling=selected[0]?.ceiling;
  check(selected.length===1&&ceiling?.includes('memory:read')&&ceiling.includes('memory:capture'));
  return row.generation;
}

async function enroll(db:SQL,options:AutoOptions,setup:Setup){
  const {identity,csrf}=setup,{machine,device,partition}=options;
  const {installationId,groupId,workspaceId}=partition,scope={groupId,workspaceId};
  const proof={...setup.proof},context={...setup.context};
  check(setup.consent===true);
  const authority=createAssessmentAdapter(options.repository);
  const log=ledger(db,options);
  async function verifyOwner(){
    const owner=await identity.desktopOwner(context,csrf,undefined);
    const session=readLocalSession(await identity.session(context),'allura-local-display-v1');
    const scopes=session.scopes.filter(s=>s.groupId===groupId&&s.workspaceId===workspaceId);
    check(owner.installationId===installationId&&session.installation?.installationId===installationId&&
      session.state==='ready'&&scopes.length===1&&scopes[0]!.capabilities.includes('memory:read')&&
      scopes[0]!.capabilities.includes('memory:capture'));
    const generation=currentWriter(await machine.list(context),device,scope);
    const caps=await machine.capabilities(proof,scope);
    check(caps.machineId===device&&caps.generation===generation&&caps.groupId===groupId&&caps.workspaceId===workspaceId&&
      Array.isArray(caps.ceiling)&&caps.ceiling.includes('memory:read')&&caps.ceiling.includes('memory:capture'));
    check(isDeepStrictEqual(await identity.desktopOwner(context,csrf,undefined),owner));
    const grant=authority.resolve(device,scope);
    check(grant&&grant.device===device&&grant.account===owner.accountId&&grant.accountRevision===session.accountRevision&&
      grant.rights.includes('capture'));
    return {consent:binding(options,grant),generation};
  }
  await log.serialized(async tx=>{
    const approved=await verifyOwner();
    const prior=await log.load(tx,'enrollment','');
    if(prior){check(isDeepStrictEqual(prior,{...approved,issuedAt:prior.issuedAt}));return;}
    await log.append(tx,'enrollment','',{...approved,issuedAt:await clock(tx)});
  });
  // A blocked enrollment INSERT can outlast its timestamp. Establish the
  // prospective cutoff only after observing the committed signed enrollment.
  await log.serialized(async tx=>{
    const enrolled=await log.load(tx,'enrollment','');
    check(enrolled&&revision(enrolled.issuedAt)&&isDeepStrictEqual(enrolled,{...await verifyOwner(),issuedAt:enrolled.issuedAt}));
    const enrollmentId=log.enrollmentId(enrolled);
    const prior=await log.load(tx,'activation','');
    if(prior){check(prior.enrollmentId===enrollmentId&&prior.at>enrolled.issuedAt);return;}
    await log.append(tx,'activation','',{enrollmentId,at:await later(tx,enrolled.issuedAt)});
  });
}

export function autoAdmissions(db:SQL,options:AutoOptions){
  const {device,repository,locate}=options;
  const {installationId,groupId,workspaceId}=options.partition,scope={groupId,workspaceId};
  const raw=createAssessmentAdapter(repository),log=ledger(db,options);
  const {snapshot}=options;
  const authority=createAssessmentAdapter(repository,snapshot);
  // Called with either the admission or project lock. A policy change
  // needs both, so a fixed-mode handler cannot cross a signed successor.
  async function active(tx:TransactionSQL){
    if(snapshot){return snapshot.current(tx);}
    const [successor]=await tx`SELECT 1 FROM resume.auto WHERE project=${log.project} AND device=${device}::uuid
      AND kind='policy' LIMIT 1`;
    if(successor){throw new Error('stale');}
  }


  async function enrollmentConsent(grant:Grant,generation:number,capture:boolean):Promise<Guard>{
    const enrollment=await log.load(db,'enrollment','');
    check(enrollment&&revision(enrollment.issuedAt)&&(!capture||grant.device===device&&generation===enrollment.generation));
    const activation=await log.load(db,'activation','');
    check(activation&&activation.enrollmentId===log.enrollmentId(enrollment)&&revision(activation.at)&&activation.at>enrollment.issuedAt);
    const verify=()=>{
      const current=authority.resolve(grant.device,scope),initial=raw.resolve(grant.device,scope);
      check(current&&initial&&isDeepStrictEqual(current,grant)&&isDeepStrictEqual(enrollment.consent,binding(options,initial)));
      if(snapshot){check(snapshot.enrollmentId===activation.enrollmentId);}
    };
    verify();
    return {issuedAt:snapshot?.cutoff??activation.at,check:verify};
  }

  async function authorize(grant:Grant,generation:number,capture:boolean){
    const result=await enrollmentConsent(grant,generation,capture);
    if(!snapshot&&await log.load(db,'policy',String(grant.policy.revision+1))){throw new Error('stale');}
    return result;
  }

  async function register(guard:Guard,grant:Grant,input:CaptureInput,digest:string,reconcile:(tx:TransactionSQL)=>Reconcile,
    signal?:AbortSignal){
    const operationKey=input.idempotency_key,provider=input.metadata.source;
    check(provider&&text(provider)&&input.threshold===null);
    function facts(ref:ResumeVersion){
      guard.check();
      const record=repository.record(grant,ref),row=authority.source(grant,ref),stamp=row?.assessment.stamp;
      check(record&&record.source.createdAt>guard.issuedAt&&record.source.context.system===provider&&
        row&&row.state==='available'&&row.author===grant.account&&row.content===input.content&&
        row.folderEnabled&&row.assessment.verified&&row.assessment.classification==='routine'&&
        stamp&&stamp.principal===device&&stamp.ruleRevision===assessmentRevision&&stamp.sourceBinding===record.binding);
      validateCaptureSource(row);
      return {installationId,groupId,workspaceId,device,account:grant.account,accountRevision:grant.accountRevision,
        operationKey,digest,sourceId:ref.sourceId,version:ref.version,policy:snapshot?.policy??binding(options,grant).policy,
        inputDigest:stamp.inputDigest};
    }
    const result=await log.serialized(async tx=>{
      await active(tx);
      const prior:Admission|undefined=await log.load(tx,'admission',operationKey);
      signal?.throwIfAborted();
      guard.check();
      if(prior&&prior.digest!==digest){throw new Error('conflict');}
      // Only initial admission needs a unique provider match. Once signed,
      // the original version is the only candidate for this operation.
      const issuedAt=prior?.issuedAt??await clock(tx);
      signal?.throwIfAborted();
      const located=prior??locate(grant,provider,input.content);
      signal?.throwIfAborted();
      check(located&&located.version===1&&(input.metadata.source_id===undefined||input.metadata.source_id===located.sourceId));
      const ref={sourceId:located.sourceId,version:located.version};
      validateCaptureInput({...ref,operationKey});
      check(revision(issuedAt)&&issuedAt>guard.issuedAt);
      const expected=facts(ref);
      const entry={...expected,issuedAt};
      let completed:{confirmation:unknown;boundary:number;saved:NonNullable<Awaited<Reconcile>>}|undefined;
      if(prior){
        check(isDeepStrictEqual(prior,{...entry,inputDigest:prior.inputDigest}));
        const held=await log.load(tx,'hold',operationKey);
        if(held){return {reason:held.reason as Hold};}
        if(prior.inputDigest!==entry.inputDigest||snapshot||options.mode==='SOC 2'){
          const saved=await reconcile(tx);
          signal?.throwIfAborted();
          check(isDeepStrictEqual(facts(ref),expected));
          if(saved===null&&prior.inputDigest!==entry.inputDigest){return hold(tx,operationKey,'assessment changed');}
          if(saved){
            const {audit}=saved;
            check(audit.device===device&&audit.author===device&&audit.account===grant.account&&
              audit.sourceId===ref.sourceId&&audit.version===ref.version&&audit.native?.digest===digest&&
              audit.assessment.stamp?.inputDigest===prior.inputDigest&&isDeepStrictEqual(audit.policy,prior.policy));
            const attempt=await log.load(tx,'attempt',operationKey);
            const confirmation=await log.load(tx,'confirmation',operationKey);
            check(confirmation&&attempt&&revision(attempt.at)&&attempt.at>issuedAt);
            completed={saved,confirmation,boundary:attempt.at};
          }
        }
      }else{
        signal?.throwIfAborted();
        await log.append(tx,'admission',operationKey,entry);
        // An INSERT may have waited. Stop before this transaction commits.
        // An abort after commit still requires explicit reconciliation.
        signal?.throwIfAborted();
      }
      return {admission:prior??entry,completed,inputDigest:expected.inputDigest,verify:()=>check(isDeepStrictEqual(facts(ref),expected))};
    });
    if('reason' in result){throw new Error(result.reason);}
    return result;
  }

  async function hold(tx:TransactionSQL,key:string,reason:Hold){
    await log.append(tx,'hold',key,{reason});
    return {reason};
  }
  // Sample a durable lower bound only after the signed registration commits.
  // Keep it across uncertain results. A retry cannot move the boundary.
  async function capture(entry:Admission,reconcile:(tx:TransactionSQL)=>Reconcile,write:()=>Promise<unknown>,
    validate:(value:unknown,prior:boolean)=>Promise<{accepted:number;approved:boolean}>){
    const key=entry.operationKey;
    const boundary=await log.serialized(async tx=>{
      await active(tx);
      check(isDeepStrictEqual(await log.load(tx,'admission',key),entry));
      const attempt=await log.load(tx,'attempt',key);
      if(attempt){
        check(revision(attempt.at)&&attempt.at>entry.issuedAt);
        return Number(attempt.at);
      }
      const at=await later(tx,entry.issuedAt);
      await log.append(tx,'attempt',key,{at});
      return at;
    });
    const result=await log.serialized(async tx=>{
      await active(tx);
      const held=await log.load(tx,'hold',key);
      if(held){return {reason:held.reason as Hold};}
      const prior=await log.load(tx,'confirmation',key);
      if(!prior){await later(tx,boundary);}
      let added:unknown;
      try{added=prior??await write();}
      catch(error){
        if(error instanceof LocalIdentityError&&error.outcome==='conflict'){return hold(tx,key,'native key conflict');}
        throw error;
      }
      const {accepted,approved}=await validate(added,!!prior);
      if(accepted<=boundary){return hold(tx,key,'pre-existing or ambiguous native receipt');}
      if(approved){
        // Registration can predate another caller's journal commit. Keep
        // its lock through the hold insert and never poison a completed save.
        if(await reconcile(tx)){throw new Error('stale');}
        return hold(tx,key,'native approval preceded journal hold');
      }
      if(!prior){await log.append(tx,'confirmation',key,added);}
      return {added};
    });
    if('reason' in result){throw new Error(result.reason);}
    return result.added;
  }
  // A native capture can commit before its journal hold. A reserved key
  // remains governed throughout that interval, including after a timeout.
  async function reserved(operation:string,native:{digest:string;acceptedAt:string}){
    const admission:Admission|undefined=await log.load(db,'admission',operation);
    if(!admission){return false;}
    // A later conflicting save cannot claim a provably older, different
    // native capture. Equal times and interrupted attempts stay protected.
    const accepted=Date.parse(native.acceptedAt);
    if(admission.digest===native.digest||!revision(accepted)||!revision(admission.issuedAt)||
      accepted>=admission.issuedAt||new Date(accepted).toISOString()!==native.acceptedAt||
      !/^[a-f0-9]{64}$/.test(native.digest)){return true;}
    const attempt=await log.load(db,'attempt',operation);
    const held=await log.load(db,'hold',operation);
    return !(attempt&&revision(attempt.at)&&attempt.at>admission.issuedAt&&held?.reason==='native key conflict');
  }
  return {authority,enrollmentConsent,authorize,register,capture,reserved,mode:snapshot?.policy.requested??options.mode??'Auto',current:active};
}
