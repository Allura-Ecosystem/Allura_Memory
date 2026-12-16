// Server-side only. Serialized decision projection for disposable fixtures.
// Rehydration never executes a policy or creates a new receipt.
import {createHash,randomUUID} from 'node:crypto';
import {overviewLimits} from './resume-contract.ts';
import type {ResumeCitation,ResumeFields,ResumeItem,ResumeMode,ResumeRequest,ResumeResult,ResumeScope,ResumeVersion} from './resume-contract.ts';

type Right='capture'|'read'|'submit'|'approve';
type Policy={revision:number;requested:ResumeMode;enabled:boolean;rule:'december-business'|{above:number}|null};
export type Grant=ResumeScope&{
  installationId:string;principal:string;device:string;account:string;accountRevision:number;
  kind:'human'|'agent';owner:string;rights:Right[];coverage:'complete'|'partial';policy:Policy;
};
export type Evidence=ResumeFields&{
  content:string;author:string;readers:string[];state:'available'|'withdrawn'|'disputed';folderEnabled:boolean;
  assessment:{score:number|null;stamp?:{
    ruleRevision:string;inputDigest:string;assessedAt:number;principal:string;sourceBinding:string;
    folder:string;audienceRevision:number;consentRevision:number;
  };classification:'routine'|'unknown'|'sensitive'|'restricted'|'private';verified:boolean};
};
export type PinnedLink=ResumeScope&{installationId:string;from:ResumeCitation;to:ResumeCitation};
export type Authority={
  links?:(grant:Grant)=>readonly PinnedLink[];
  // Authenticate opaque proof, current generation, consent, scope and folder
  // permissions on every call. Return no grant for an ambiguous/expired session.
  resolve:(proof:string,scope:ResumeScope)=>Grant|undefined;
  // Resolve a pinned immutable source version, current ACL and trusted assessment
  // under that grant. Never pass request fields through as evidence or policy.
  source:(grant:Grant,ref:ResumeVersion)=>Evidence|undefined;
};
export type Capture=ResumeVersion&{operationKey:string};
export type NativeEvidence={
  receiptId:string;eventId:string;proposalId:string;acceptedAt:string;digest:string;
};
// Verified 042/051 observations are scoped to one replay. Never append
// them as new journal events or relabel the original hold.
export type ReviewedHead={receiptId:string;reviewer:string;at:string;semanticId:string;knowledgeId:string};
type ObservedReview={state:string;submitted?:boolean;successor?:number;head:ReviewedHead|null};
export type ReviewLookup=(grant:Grant,ref:ResumeVersion,native:NativeEvidence,signal:AbortSignal)=>
  Promise<(ObservedReview&{operationKey:string})|undefined>;
type Audit=ResumeVersion&ResumeScope&{
  native?:NativeEvidence;
  eventId:string;digest:string;author:string;account:string;device:string;installationId:string;
  readers:string[];assessment:Evidence['assessment'];policy:Policy;
};
type Receipt={
  state:'held'|'submitted'|'approved';reason:string;receiptId:string;at:string;
  actor:{kind:'human'|'agent'|'policy';id:string};policyRevision:number;supersedes?:string;
};
type Entry={
  ref:ResumeVersion;audit:Audit;
  capture:Receipt;submission?:Receipt&{account:string};approval?:Receipt;order?:number;
};
type History={versions:Entry[];head?:Entry};
export type DecisionEvent={
  action:'capture'|'submit'|'approve';op:string;principal:string;account:string;owner:string;
  audit:Audit;receipt:Receipt;
};
// The journal is an internal authenticated input. Only the trusted server
// adapter can supply events. Source bytes and current grants stay outside it.
type Journal={native?:NativeEvidence;project:string;events:DecisionEvent[];append:(event:DecisionEvent)=>void};

function requireValid(value:unknown):asserts value{if(!value){throw new Error('invalid');}}
function key(value:unknown){return typeof value==='string'&&value.trim().length>0&&value.length<=200;}
function checkRef(ref:ResumeVersion,keys:string[]){
  requireValid(ref&&Object.keys(ref).every(k=>keys.includes(k))&&key(ref.sourceId)&&Number.isSafeInteger(ref.version)&&ref.version>0);
}
function fields(source:ResumeFields):ResumeFields{
  const {title,decision,why}=source;
  const result:ResumeFields={title,decision,why};
  for(const field of ['owner','next','change','blocker'] as const){
    if(source[field]!==undefined){result[field]=source[field];}
  }
  return result;
}
export function validateCaptureInput(input:Capture){
  checkRef(input,['operationKey','sourceId','version']);
  requireValid(key(input.operationKey));
}
export function validateCaptureSource(source:Evidence){
  requireValid(Object.values(fields(source)).every(v=>typeof v==='string'&&v.trim()&&v.length<=2048)&&
    typeof source.content==='string'&&source.content.trim()&&source.content.length<=100_000);
}
export function digest(ref:ResumeVersion,source:ResumeFields&{content:string;author:string}){
  // The operation payload is a reference to server-owned immutable bytes.
  return createHash('sha256').update(JSON.stringify([ref.sourceId,ref.version,source.author,fields(source),source.content])).digest('hex');
}
// Providers can return richer runtime objects. Durable audit records keep
// only these fields, never session or connector metadata.
function auditPolicy(policy:Policy):Policy{
  const {revision,requested,enabled,rule}=policy;
  return {revision,requested,enabled,rule:rule==='december-business'?rule:rule?{above:rule.above}:null};
}
function auditAssessment(value:Evidence['assessment']):Evidence['assessment']{
  const {score,classification,verified,stamp}=value;
  if(!stamp){return {score,classification,verified};}
  const {ruleRevision,inputDigest,assessedAt,principal,sourceBinding,folder,audienceRevision,consentRevision}=stamp;
  return {score,classification,verified,stamp:{ruleRevision,inputDigest,assessedAt,principal,sourceBinding,
    folder,audienceRevision,consentRevision}};
}
function independent(grant:Pick<Grant,'account'|'principal'|'kind'|'owner'>,entry:Entry){
  return grant.kind==='human'&&![grant.owner,entry.audit.account,entry.submission?.account].includes(grant.account)&&
    ![entry.audit.author,entry.submission?.actor.id].includes(grant.principal);
}
function threshold(policy:Policy){
  return policy.rule==='december-business'?0.70:policy.rule?.above;
}
function effective(policy:Policy){
  if(policy.requested==='SOC 2'){return 'SOC 2';}
  const above=threshold(policy);
  return policy.requested==='Auto'&&policy.enabled===true&&typeof above==='number'&&above>=0&&above<=1?'Auto':'Held';
}
function holdReason(policy:Policy,source:Evidence,correction:boolean){
  if(correction){return 'correction';}
  if(policy.requested==='SOC 2'){return 'independent review';}
  if(effective(policy)!=='Auto'||source.folderEnabled!==true){return 'disabled';}
  const {score,classification,verified}=source.assessment;
  if(verified!==true||classification!=='routine'){return 'ineligible';}
  if(typeof score!=='number'||!Number.isFinite(score)||score<0||score>1){return 'unscored';}
  return score>threshold(policy)!?null:'below threshold';
}
function receipt(grant:Grant,state:Receipt['state'],reason:string,automated=false):Receipt{
  return {receiptId:randomUUID(),at:new Date().toISOString(),policyRevision:grant.policy.revision,state,reason,
    actor:automated?{kind:'policy',id:'auto/'+grant.policy.revision}:{kind:grant.kind,id:grant.principal}};
}

export function createDecisionStore(authority:Authority,journal?:Journal){
  let sequence=0;
  const reviewed=new Map<string,ObservedReview>();
  let partial=false;
  const projects=new Map<string,Map<string,History>>();
  const operations=new Map<string,{entry:Entry;action:Right;receipt:Receipt}>();
  function operation(grant:Grant,project:string,keyValue:string){
    requireValid(key(keyValue));
    return createHash('sha256').update(JSON.stringify([project,grant.principal,grant.account,keyValue])).digest('hex');
  }
  function authorize(proof:string,scope:ResumeScope,right:Right){
    const {groupId,workspaceId}=scope;
    requireValid(key(groupId)&&key(workspaceId));
    const grant=authority.resolve(proof,{groupId,workspaceId});
    if(!grant||grant.groupId!==groupId||grant.workspaceId!==workspaceId||!grant.rights.includes(right)||
      !key(grant.installationId)||!key(grant.account)||!key(grant.principal)||!key(grant.owner)){throw new Error('denied');}
    const project=JSON.stringify([grant.installationId,groupId,workspaceId]);
    if(journal&&journal.project!==project){throw new Error('denied');}
    return {grant,project,records:projects.get(project)??new Map<string,History>()};
  }
  function visible(grant:Grant,ref:ResumeVersion,entry?:Entry){
    const source=authority.source(grant,ref);
    if(source?.state!=='available'||!source.readers.includes(grant.account)){return;}
    if(entry&&(!entry.audit.readers.includes(grant.account)||digest(ref,source)!==entry.audit.digest||
      source.assessment.stamp?.sourceBinding!==entry.audit.assessment.stamp?.sourceBinding)){return;}
    return source;
  }
  function eligibleHead(grant:Grant,entry:Entry){
    const source=visible(grant,entry.ref,entry);
    return source?.assessment.verified===true&&source.assessment.classification==='routine'?source:undefined;
  }
  function currentHead(grant:Grant,history:History){
    const head=history.head,latest=history.versions.at(-1);
    if(!head?.approval){return;}
    if(latest&&latest!==head&&!visible(grant,latest.ref,latest)){return;}
    const source=eligibleHead(grant,head);
    if(!source){return;}
    // Current SOC 2 requires an independent human decision, even if the
    // original Auto receipt is still available for private reconciliation.
    if(head.approval.actor.kind==='policy'&&(head.submission||head.audit.policy.revision!==grant.policy.revision||
      reviewed.get(head.audit.native?.proposalId??'')?.submitted||holdReason(grant.policy,source,false))){return;}
    return {entry:head,evidence:source};
  }
  function apply(event:DecisionEvent){
    const {action,audit,receipt:result,op,principal,account,owner}=event;
    const {sourceId,version}=audit,ref={sourceId,version};
    const project=JSON.stringify([audit.installationId,audit.groupId,audit.workspaceId]);
    requireValid((!journal||journal.project===project)&&!operations.has(op)&&/^[a-f0-9]{64}$/.test(op)&&
      key(sourceId)&&key(principal)&&key(account)&&key(owner)&&key(result.receiptId)&&key(audit.eventId)&&
      /^[a-f0-9]{64}$/.test(audit.digest)&&Number.isFinite(Date.parse(result.at)));
    const records=projects.get(project)??new Map<string,History>();
    const history=records.get(sourceId)??{versions:[]};
    let entry=history.versions.at(-1);
    if(action==='capture'){
      requireValid(version===history.versions.length+1&&audit.author===principal&&audit.account===account&&
        audit.readers.includes(account)&&(result.state==='held'&&result.actor.id===principal||
        result.state==='approved'&&result.actor.kind==='policy'&&version===1));
      entry={ref,audit,capture:result};
      history.versions.push(entry);
    }else{
      requireValid(entry&&entry.audit.eventId===audit.eventId&&entry.audit.digest===audit.digest&&
        entry.ref.version===version&&result.actor.id===principal&&entry.approval?.actor.kind!=='human');
      if(action==='submit'){
        requireValid(result.state==='submitted'&&!entry.submission&&account===entry.audit.account);
        entry.submission={...result,account};
      }else{
        requireValid(action==='approve'&&result.state==='approved'&&result.actor.kind==='human'&&entry.submission&&
          independent({owner,principal,account,kind:'human'},entry)&&
          result.supersedes===history.head?.approval?.receiptId);
      }
    }
    if(result.state==='approved'){entry.approval=result;entry.order=++sequence;history.head=entry;}
    records.set(sourceId,history);
    projects.set(project,records);
    operations.set(op,{entry,action,receipt:result});
  }
  for(const event of journal?.events??[]){apply(event);}
  function record(grant:Grant,action:DecisionEvent['action'],op:string,audit:Audit,result:Receipt){
    const event={action,op,audit,receipt:result,principal:grant.principal,account:grant.account,owner:grant.owner};
    apply(event);
    journal?.append(event);
    return structuredClone(result);
  }
  function capture(proof:string,scope:ResumeScope,input:Capture){
    const {grant,project,records}=authorize(proof,scope,'capture');
    validateCaptureInput(input);
    const {sourceId,version}=input,ref={sourceId,version};
    const source=visible(grant,ref);
    if(!source||source.author!==grant.account||
      (source.assessment.stamp&&source.assessment.stamp.principal!==grant.principal)){throw new Error('denied');}
    const op=operation(grant,project,input.operationKey);
    const hash=digest(ref,source),prior=operations.get(op);
    if(prior){
      if(JSON.stringify(journal?.native)!==JSON.stringify(prior.entry.audit.native)||
        prior.action!=='capture'||hash!==prior.entry.audit.digest||source.assessment.stamp?.sourceBinding!==prior.entry.audit.assessment.stamp?.sourceBinding){throw new Error('conflict');}
      // A held, initially unverified capture can reconcile its own receipt.
      // It has no authority to disclose audit data or a subsequent approval.
      if(!source.assessment.verified&&
        (prior.receipt.state!=='held'||prior.entry.audit.assessment.verified)){throw new Error('denied');}
      return structuredClone(prior.receipt);
    }
    const history:History=records.get(sourceId)??{versions:[]};
    if(version!==history.versions.length+1){throw new Error('conflict');}
    validateCaptureSource(source);
    const reason=holdReason(grant.policy,source,version>1);
    const result=reason?receipt(grant,'held',reason):receipt(grant,'approved','eligible routine evidence',true);
    const audit:Audit={...ref,digest:hash,eventId:journal?.native?.eventId??randomUUID(),
      ...(journal?.native?{native:journal.native}:{}),author:grant.principal,account:grant.account,
      device:grant.device,installationId:grant.installationId,groupId:grant.groupId,workspaceId:grant.workspaceId,
      readers:[...source.readers],assessment:auditAssessment(source.assessment),policy:auditPolicy(grant.policy)};
    return record(grant,'capture',op,audit,result);
  }
  // Private operation readback is scoped to the original authenticated principal.
  function inspect(proof:string,scope:ResumeScope,operationKey:string){
    const {grant,project}=authorize(proof,scope,'read');
    const record=operations.get(operation(grant,project,operationKey));
    if(!record||!grant.rights.includes(record.action)||!eligibleHead(grant,record.entry)){
      throw new Error('denied');
    }
    return structuredClone({receipt:record.receipt,audit:record.entry.audit});
  }
  // Only an authenticated replay can distinguish absence from refusal.
  function reconcileNative(proof:string,scope:ResumeScope,operationKey:string){
    const {grant,project,records}=authorize(proof,scope,'capture');
    if(!grant.rights.includes('read')){throw new Error('denied');}
    const record=operations.get(operation(grant,project,operationKey));
    if(!record){return null;}
    if(record.action!=='capture'||!record.entry.audit.native){throw new Error('conflict');}
    const saved=inspect(proof,scope,operationKey);
    if(saved.receipt.state==='approved'){
      const history=records.get(saved.audit.sourceId);
      if(!history||currentHead(grant,history)?.entry.approval?.receiptId!==saved.receipt.receiptId){throw new Error('stale');}
    }
    return saved;
  }
  // Resolve only signed capture events. A missing native binding is distinct
  // from a known binding that the current grant can no longer see.
  async function projectReviews(proof:string,scope:ResumeScope,observe:ReviewLookup,signal:AbortSignal){
    const {grant,records,project}=authorize(proof,scope,'read');
    requireValid(grant.policy.enabled&&(grant.policy.requested==='SOC 2'?grant.policy.rule===null:effective(grant.policy)==='Auto'));
    const rows=[...operations.entries()].filter(([,value])=>value.action==='capture');
    const receiptIds=new Set<string>();
    for(let i=0;i<rows.length;i+=8){
      await Promise.all(rows.slice(i,i+8).map(async([op,{entry,receipt}])=>{
        signal.throwIfAborted();
        const {ref,audit}=entry,history=records.get(ref.sourceId);
        const source=eligibleHead(grant,entry);
        // Withhold even a previously approved Auto head until both native
        // state and the immutable event have been verified for this replay.
        const automatic=receipt.actor.kind==='policy'&&receipt.state==='approved'&&audit.policy.requested==='Auto';
        if(automatic&&history?.head===entry){delete history.head;}
        const validCapture=audit.policy.requested==='SOC 2'?
          receipt.state==='held'&&receipt.reason==='independent review'&&audit.policy.rule===null:
          effective(audit.policy)==='Auto'&&(automatic||receipt.state==='held');
        if(!history||history.versions.at(-1)!==entry||history.head||!audit.native||entry.submission||
          !validCapture||audit.policy.revision>grant.policy.revision||!audit.policy.enabled||
          audit.account!==grant.owner||audit.author!==audit.device||audit.eventId!==audit.native.eventId||
          !source?.folderEnabled||source.author!==audit.account||source.assessment.stamp?.principal!==audit.author){
          partial=true;return;
        }
        const row=await observe(grant,ref,audit.native,signal);
        signal.throwIfAborted();
        if(!row||!key(row.operationKey)||operation({...grant,principal:audit.author,account:audit.account},project,row.operationKey)!==op){
          partial=true;return;
        }
        const {head,successor}=row;
        if(successor!==undefined){
          // A later pending proposal retains the writer's receipt. It cannot
          // inherit the capture's Auto head or a decision on another version.
          requireValid(Number.isSafeInteger(successor)&&successor>ref.version&&row.state==='pending'&&head===null);
          reviewed.set(audit.native.proposalId,{state:row.state,submitted:!!row.submitted,successor,head});
          return;
        }
        if(head){
          requireValid(!receiptIds.has(head.receiptId)&&head.receiptId!==receipt.receiptId&&head.at>=receipt.at);
          receiptIds.add(head.receiptId);
          entry.approval={state:'approved',receiptId:head.receiptId,at:head.at,actor:{kind:'human',id:head.reviewer},
            reason:'independent review',policyRevision:receipt.policyRevision};
          history.head=entry;
        }
        if(automatic&&row.state==='pending'&&row.submitted===false){history.head=entry;}
        reviewed.set(audit.native.proposalId,{state:row.state,submitted:!!row.submitted,head});
      }));
    }
  }
  function reviewIndex(proof:string,scope:ResumeScope){
    const {grant,records}=authorize(proof,scope,'read');
    const governed=new Map<string,NativeEvidence>();
    for(const {entry,action} of operations.values()){
      const link=entry.audit.native;
      if(action==='capture'&&link){governed.set(link.proposalId,link);}
    }
    const automatic=new Map<string,NativeEvidence>();
    const visible=new Map<string,ReviewedHead&{native?:NativeEvidence}>();
    for(const history of records.values()){
      const head=currentHead(grant,history)?.entry;
      const proposal=head?.audit.native?.proposalId;
      if(!proposal){continue;}
      if(head?.approval?.actor.kind==='policy'&&head.audit.native){
        automatic.set(head.approval.receiptId,head.audit.native);
      }
      const row=reviewed.get(proposal)?.head;
      if(row&&head?.approval?.receiptId===row.receiptId&&head.audit.native){
        const writer=grant.device===head.audit.device&&grant.principal===head.audit.author&&
          grant.account===head.audit.account&&grant.rights.includes('capture');
        visible.set(proposal,writer?{...row,native:head.audit.native}:row);
      }
    }
    return {visible,governed,automatic};
  }
  function lookupNative(proof:string,scope:ResumeScope,lookup:{proposalId:string}|{receiptId:string}){
    const {grant,records}=authorize(proof,scope,'read');
    const matches=[...operations.values()].filter(({action,entry,receipt})=>action==='capture'&&
      ('proposalId' in lookup?entry.audit.native?.proposalId===lookup.proposalId:receipt.receiptId===lookup.receiptId));
    if(!matches.length&&'proposalId' in lookup){return null;}
    const match=matches[0];
    if(!match||matches.length!==1){throw new Error('stale');}
    const {entry,receipt}=match,{audit}=entry;
    if(!audit.native||audit.eventId!==audit.native.eventId||audit.author!==audit.device||
      ('proposalId' in lookup?(audit.author!==grant.principal||audit.device!==grant.device||
        audit.account!==grant.account||!grant.rights.includes('capture')):receipt.state!=='approved')||
      !eligibleHead(grant,entry)){
      throw new Error('denied');
    }
    const history=records.get(audit.sourceId);
    // A historical writer read still requires source visibility. The
    // native adapter must verify review before returning a retired receipt.
    const current=!!history&&currentHead(grant,history)?.entry.approval?.receiptId===receipt.receiptId;
    if('receiptId' in lookup&&!current){throw new Error('stale');}
    let approval:ResumeItem|null=null;
    if(audit.policy.requested==='SOC 2'||reviewed.has(audit.native.proposalId)){
      const observed=reviewed.get(audit.native.proposalId);
      if(observed===undefined){throw new Error('stale');}
      if(observed.head){
        const evidence={...entry.ref,receiptId:observed.head.receiptId};
        approval=read(proof,{...scope,requestId:'private',evidence}).item;
        if(approval){delete approval.content;}
      }
    }
    const observed=reviewed.get(audit.native.proposalId);
    const historical=!!observed?.successor||audit.policy.revision!==grant.policy.revision||!!observed?.submitted||receipt.state==='approved'&&!current;
    return structuredClone({native:audit.native,receipt,historical,ref:entry.ref,writer:audit.device,current,approval,reviewState:observed?.state,successor:observed?.successor});
  }
  function review(proof:string,scope:ResumeScope,input:Capture,action:'submit'|'approve'){
    const {grant,records,project}=authorize(proof,scope,action);
    checkRef(input,['sourceId','version','operationKey']);
    const ref={sourceId:input.sourceId,version:input.version};
    const op=operation(grant,project,input.operationKey);
    if(!grant.rights.includes('read')){throw new Error('denied');}
    const history=records.get(ref.sourceId),entry=history?.versions[ref.version-1];
    if(!history||!entry||!eligibleHead(grant,entry)){throw new Error('denied');}
    if(action==='submit'&&entry.audit.account!==grant.account){throw new Error('denied');}
    if(action==='approve'&&!independent(grant,entry)){
      throw new Error('denied');
    }
    const prior=operations.get(op);
    if(prior){
      if(prior.entry!==entry||prior.action!==action){throw new Error('conflict');}
      return structuredClone(prior.receipt);
    }
    const endorsement=history.head===entry&&entry.approval?.actor.kind==='policy'&&
      (grant.policy.requested==='SOC 2'||entry.submission);
    if(entry!==history.versions.at(-1)||(entry.approval&&!endorsement)){throw new Error('conflict');}
    if(action==='submit'){
      if(entry.submission){throw new Error('conflict');}
      return record(grant,action,op,entry.audit,receipt(grant,'submitted','submitted for review'));
    }
    if(!entry.submission){throw new Error('conflict');}
    const result=receipt(grant,'approved','independent review');
    if(history.head?.approval){result.supersedes=history.head.approval.receiptId;}
    return record(grant,action,op,entry.audit,result);
  }
  type Ordered={item:Pick<ResumeItem,'sourceId'|'decidedAt'>;order:number};
  function newest(a:Ordered,b:Ordered){
    return Date.parse(b.item.decidedAt)-Date.parse(a.item.decidedAt)||b.order-a.order||
      (a.item.sourceId<b.item.sourceId?-1:a.item.sourceId>b.item.sourceId?1:0);
  }
  // Review candidates in display order. Cards needs one extra authorized
  // receipt to prove partial coverage. Never count a skipped head.
  async function nativeReceipts(proof:string,input:ResumeRequest,
    eligible:(grant:Grant,ref:ResumeVersion,native:NativeEvidence)=>Promise<boolean>){
    const {grant,records}=authorize(proof,input,'read');
    const allowed=new Set<string>(),candidates=[];
    const limit=input.overview?overviewLimits.items+1:1;
    const exact=input.evidence;
    for(const history of records.values()){
      const head=history.head;
      if(!head?.audit.native||head.approval?.actor.kind!=='policy'||head.approval.receiptId!==head.capture.receiptId){continue;}
      const {receiptId,at}=head.approval,{sourceId,version}=head.ref;
      if(exact&&(receiptId!==exact.receiptId||sourceId!==exact.sourceId||version!==exact.version)){continue;}
      candidates.push({history,receiptId,item:{sourceId,decidedAt:at},order:head.order??0});
    }
    candidates.sort(newest);
    const pending:Promise<void>[]=[];
    for(const {history,receiptId} of candidates){
      if(allowed.size===limit){break;}
      if(!currentHead(grant,history)){continue;}
      const link=lookupNative(proof,input,{receiptId});
      if(link){
        pending.push(eligible(grant,link.ref,link.native).then(current=>{
          if(current){allowed.add(link.receipt.receiptId);}
        }));
        if(pending.length===Math.min(8,limit-allowed.size)){await Promise.all(pending.splice(0));}
      }
    }
    await Promise.all(pending);
    return allowed;
  }
  function read(proof:string,input:ResumeRequest,scores?:Map<string,number>,allowed?:Set<string>):ResumeResult{
    const {grant,records}=authorize(proof,input,'read');
    requireValid(Object.keys(input).every(k=>['groupId','workspaceId','requestId','evidence','overview'].includes(k))&&key(input.requestId));
    const exact=input.evidence;
    requireValid(input.overview===undefined||(input.overview===true&&exact===undefined&&!scores));
    const choices:{item:ResumeItem;order:number}[]=[];
    if(exact!==undefined){
      checkRef(exact,['sourceId','version','receiptId']);
      requireValid(key(exact.receiptId));
    }
    let item:ResumeItem|null=null;
    let best=-Infinity,order=0;
    for(const history of records.values()){
      if(allowed&&(!history.head?.approval||!allowed.has(history.head.approval.receiptId))){continue;}
      const head=currentHead(grant,history);
      if(!head?.entry.approval){continue;}
      const {ref,approval}=head.entry;
      const evidence=head.evidence;
      if(exact&&(exact.sourceId!==ref.sourceId||exact.version!==ref.version||exact.receiptId!==approval.receiptId)){continue;}
      const rank=scores?scores.get(approval.receiptId):0;
      if(rank===undefined||rank<best){continue;}
      const candidateOrder=head.entry.order??0;
      if(!input.overview&&item&&rank===best){
        if(item.decidedAt>approval.at){continue;}
        if(item.decidedAt===approval.at&&(order>candidateOrder||
          (order===candidateOrder&&item.sourceId<ref.sourceId))){continue;}
      }
      best=rank;
      order=candidateOrder;
      item={...fields(evidence),...ref,receiptId:approval.receiptId,state:'approved',decidedAt:approval.at,
        actor:approval.actor.kind==='policy'?'policy':'human',policyRevision:approval.policyRevision,
        ...(exact?{content:evidence.content}:{})};
      if(input.overview){choices.push({item,order});}
    }
    if(exact&&!item){throw new Error('stale');}
    const result:ResumeResult={groupId:grant.groupId,workspaceId:grant.workspaceId,requestId:input.requestId,installationId:grant.installationId,
      accountRevision:grant.accountRevision,verifiedAt:new Date().toISOString(),coverage:partial?'partial':grant.coverage,
      requested:grant.policy.requested,effective:effective(grant.policy),item};
    if(input.overview){
      choices.sort(newest);
      const items=choices.slice(0,overviewLimits.items).map(value=>value.item);
      const nodes=new Map(items.map(({sourceId,receiptId,version})=>[sourceId,{sourceId,receiptId,version}]));
      const links=relationships(grant,nodes);
      if(items.length<choices.length||links.length>overviewLimits.links){result.coverage='partial';}
      result.item=null;
      result.overview={items,links:links.slice(0,overviewLimits.links)};
    }
    return result;
  }
  // Local normalized MiniLM vectors only. Re-read through the same visibility
  // predicate after inference, binding the winning receipt to its original grant.
  async function ask(proof:string,input:ResumeRequest,question:string,model:{embed:(text:string)=>Promise<number[]|null>},
    beforeEmbed?:()=>Promise<void>,nativeFilter?:(grant:Grant,ref:ResumeVersion,native:NativeEvidence)=>Promise<boolean>){
    requireValid(typeof question==='string'&&question.trim()&&question.length<=500&&!input.evidence);
    const request={...input};
    const {grant,records}=authorize(proof,request,'read');
    const boundary=(g:Grant)=>JSON.stringify([g.installationId,g.principal,g.account,g.accountRevision,g.device]);
    const original=boundary(grant);
    function refresh(){
      const current=authorize(proof,request,'read');
      if(boundary(current.grant)!==original){throw new Error('denied');}
      return current;
    }
    const candidates=[];
    for(const history of records.values()){
      const head=currentHead(grant,history);
      if(!head){continue;}
      if(nativeFilter){
        const {audit,approval,ref}=head.entry;
        if(!audit.native||approval?.actor.kind!=='policy'||approval.receiptId!==head.entry.capture.receiptId||
          !await nativeFilter(grant,ref,audit.native)){continue;}
      }
      candidates.push(head.entry);
    }
    if(beforeEmbed){await beforeEmbed();refresh();}
    // A project recap asks for Home's latest decision. Equal ranks preserve
    // its date and tie-break ordering within the already filtered receipts.
    if(question.trim().toLowerCase()==='where did we leave off?'){
      refresh();
      return read(proof,request,new Map(candidates.map(entry=>[entry.approval!.receiptId,0])));
    }
    const unavailable=()=>({...read(proof,request),item:null,coverage:'partial' as const});
    const query=await model.embed(question);
    if(!query){refresh();return unavailable();}
    const scores=new Map<string,number>();
    for(const entry of candidates){
      if(beforeEmbed){await beforeEmbed();}
      const current=refresh();
      const history=current.records.get(entry.ref.sourceId);
      const head=history&&currentHead(current.grant,history);
      if(!head||head.entry!==entry){continue;}
      const vector=await model.embed(head.evidence.decision+' '+head.evidence.why);
      if(!vector){refresh();return unavailable();}
      if(vector.length!==384||query.length!==384){throw new Error('invalid vector');}
      const score=vector.reduce((sum,x,i)=>sum+x*query[i]!,0);
      if(score>=0.5&&Number.isFinite(score)){scores.set(entry.approval!.receiptId,score);}
    }
    refresh();
    return read(proof,request,scores);
  }
  function graph(proof:string,scope:ResumeScope){
    const {grant,records}=authorize(proof,scope,'read');
    const nodes=new Map<string,ResumeCitation>();
    for(const history of records.values()){
      const head=currentHead(grant,history)?.entry;
      if(head?.approval){nodes.set(head.ref.sourceId,{...head.ref,receiptId:head.approval.receiptId});}
    }
    return {nodes:[...nodes.values()],links:relationships(grant,nodes)};
  }
  function relationships(grant:Grant,nodes:Map<string,ResumeCitation>){
    function endpoint(ref:ResumeCitation){
      const node=nodes.get(ref.sourceId);
      return node&&node.version===ref.version&&node.receiptId===ref.receiptId?node:undefined;
    }
    const links=[],seen=new Set<string>();
    for(const edge of authority.links?.(grant)??[]){
      if(edge.installationId!==grant.installationId||edge.groupId!==grant.groupId||edge.workspaceId!==grant.workspaceId){continue;}
      const from=endpoint(edge.from),to=endpoint(edge.to);
      if(!from||!to||from===to){continue;}
      const id=JSON.stringify([from.receiptId,to.receiptId]);
      if(!seen.has(id)){seen.add(id);links.push({from,to});}
    }
    return links;
  }
  function exceptions(proof:string,scope:ResumeScope,writer?:string){
    const {grant,records}=authorize(proof,scope,'read');
    const groups=new Map<string,number>();
    for(const history of records.values()){
      const entry=history.versions.at(-1);
      if(!entry){continue;}
      if(writer){
        const {audit}=entry;
        const observation=audit.native&&reviewed.get(audit.native.proposalId);
        if(!observation||observation.head||observation.successor||observation.state==='rejected'||grant.kind!=='human'||
          grant.account!==grant.owner||grant.account!==audit.account||audit.author!==writer||audit.device!==writer){continue;}
        const current=eligibleHead(grant,entry);
        if(!current?.folderEnabled){continue;}
        let reason:string|null;
        if(observation.state==='needs_evidence'){reason='needs evidence';}
        else if(observation.submitted){reason='independent review';}
        else if(entry.capture.state!=='approved'){
          reason=entry.capture.reason==='independent review'?'awaiting submission':entry.capture.reason;
        }else if(entry.capture.policyRevision!==grant.policy.revision){reason='historical automation';}
        else{
          reason=holdReason(grant.policy,current,false);
          if(reason==='unscored'){reason='current score unavailable';}
          else if(reason==='below threshold'){reason='current score below threshold';}
        }
        if(reason){groups.set(reason,(groups.get(reason)??0)+1);}
        continue;
      }
      const needsEndorsement=entry.approval?.actor.kind==='policy'&&(grant.policy.requested==='SOC 2'||entry.submission);
      if(entry.approval&&!needsEndorsement){continue;}
      const author=entry.audit.author===grant.principal&&entry.audit.account===grant.account;
      const reviewer=entry.submission&&grant.rights.includes('approve')&&independent(grant,entry);
      if(!author&&!reviewer){continue;}
      const current=visible(grant,entry.ref,entry);
      if(!current||!current.assessment.verified||current.assessment.classification!=='routine'){continue;}
      const reason=entry.submission?'independent review':
        needsEndorsement||entry.capture.reason==='independent review'?'awaiting submission':entry.capture.reason;
      groups.set(reason,(groups.get(reason)??0)+1);
    }
    return [...groups].map(([reason,count])=>({reason,count}));
  }
  function ownerSummary(proof:string,scope:ResumeScope,writer:string){
    const {grant}=authorize(proof,scope,'read');
    if(partial||grant.coverage!=='complete'){return {summary:'partial' as const,groups:[]};}
    return {summary:'complete' as const,groups:exceptions(proof,scope,writer)};
  }
  return {capture,inspect,reconcileNative,lookupNative,projectReviews,reviewIndex,ask,graph,exceptions,ownerSummary,nativeReceipts,read:(proof:string,input:ResumeRequest,allowed?:Set<string>)=>read(proof,input,undefined,allowed),submit:(proof:string,scope:ResumeScope,ref:Capture)=>review(proof,scope,ref,'submit'),
    approve:(proof:string,scope:ResumeScope,ref:Capture)=>review(proof,scope,ref,'approve')};
}
