// Opt-in composition for a dedicated decision-enabled MCP connection.
// 052 remains the only native writer. Never call this facade from Auto.
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {SQL} from 'bun';
import {captureDigest,normalizeCapture} from '../src/capture.ts';
import {CAPTURE_CONTRACT,validCaptureObservation} from '../src/consumer-contract.ts';
import {approvedLocalEmbedder} from '../src/embedding.ts';
import {localUUID} from '../src/local-identity-contract.ts';
import {captureWire} from '../src/local-identity-persistence.ts';
import {LocalMachineService,SEARCH_METHODS} from '../src/local-machine.ts';
import type {MachineContext} from '../src/local-machine-contract.ts';
import type {AutoOptions,PolicySnapshot} from './resume-auto.ts';
import type {Grant,NativeEvidence,ReviewLookup,ReviewedHead} from './resume.ts';
import type {ResumeScope,ResumeVersion} from './resume-contract.ts';
import {unattendedDecisions} from './resume-native.ts';

export const decisionContract='allura-decisions-v1';
export function offeredDecisions(offer:unknown){
  return isDeepStrictEqual(offer,{contract:decisionContract});
}
function check(value:unknown):asserts value{if(!value){throw new Error('denied');}}
type Store=ConstructorParameters<typeof LocalMachineService>[0];
type Config=ConstructorParameters<typeof LocalMachineService>[1];
function attach(data:Record<string,unknown>,decisions:object){
  const methods=(data as Record<symbol,unknown>)[SEARCH_METHODS];
  return Object.defineProperty(captureWire({...data}),SEARCH_METHODS,{
    value:{...(methods as object),decisions:{contract:decisionContract,...decisions}},
  });
}

// Trusted scoped provider, independent of the caller. It returns only
// current review state and the original digest inputs for one signed link.
export type Lifecycle=(grant:Grant,native:NativeEvidence)=>Promise<{
  state:string;currentVersion:number;submitted:boolean;trace_type:string;metadata:unknown;threshold:number|null;
}>;
export function verifyLifecycle(options:Omit<AutoOptions,'machine'>,observe:Lifecycle){
  return async function lifecycle(grant:Grant,ref:ResumeVersion,native:NativeEvidence){
    const writer=options.device;
    const {state,currentVersion,submitted,metadata,trace_type,threshold}=await observe(grant,native);
    check(typeof submitted==='boolean'&&Number.isSafeInteger(currentVersion)&&currentVersion>0&&['pending','needs_evidence','approved','rejected'].includes(state));
    const record=options.repository.record(grant,ref);
    check(record&&ref.version===1&&record.source.principal===writer);
    const {content,context}=record.source;
    // 052 omits the key from its digest. Recompute over the full trusted
    // payload, including bytes beyond the bounded native excerpt.
    check(typeof trace_type==='string'&&metadata&&threshold===null);
    const normalized=normalizeCapture({content,metadata,trace_type,threshold,idempotency_key:'verification'});
    check(normalized.metadata.source===context.system&&captureDigest(grant,writer,normalized)===native.digest);
    return {content,currentVersion,state,submitted,current:!submitted&&currentVersion===1&&state==='pending'};
  };
}

// The native authority reads 039 lineage, 042 submission, the immutable
// decision and 051 eligibility together. Search snippets are never proof.
type Verdict={receiptId:string;reviewer:string;reviewerAccount:string;kind:string;at:string;
  proposalId:string;version:number;eventId:string;decisionEventId:string};
export type ReviewEvidence=ResumeScope&{
  installationId:string;account:string;accountRevision:number;ownerPrincipal:string;writer:string;
  operationKey:string;native:NativeEvidence;currentVersion:number;state:string;
  revision?:{proposalId:string;version:number;requester:string;producer:string}|null;
  content:string;trace_type:string;threshold:number|null;metadata:unknown;
  submission:{receiptId:string;submitter:string;version:number;proposalId:string;at:string}|null;
  decision:Record<string,unknown>|null;
  verdict:Verdict|null;
  eligible:{semanticId:string;knowledgeId:string;content:string}|null;
};
type Hit={id:string;knowledgeId:string;excerpt:string};
export type Reviews={
  read:(grant:Grant,link:NativeEvidence,signal:AbortSignal)=>Promise<ReviewEvidence|undefined>;
  hits:(scope:ResumeScope,ids:string[],signal?:AbortSignal)=>Promise<(Hit&{proposalId:string;writer:string;eventId:string;operationKey:string;digest:string;acceptedAt:string})[]>;
};
export function verifiedReview(options:Omit<AutoOptions,'machine'>,provider?:Reviews,observe?:Lifecycle):ReviewLookup|undefined{
  if(!options.mode&&!options.snapshot){check(!provider);return;}
  check((options.mode==='SOC 2'||options.snapshot)&&provider&&typeof provider.read==='function'&&typeof provider.hits==='function');
  const lifecycle=options.snapshot&&observe&&verifyLifecycle(options,observe);
  check(!options.snapshot||lifecycle);
  return async(grant,ref,native,signal)=>{
    const row=await provider.read(grant,structuredClone(native),signal);
    const record=options.repository.record(grant,ref);
    if(!row||!record){return;}
    const {content,metadata,trace_type,threshold,operationKey,submission,decision,eligible,verdict,state}=row;
    try{
      check(row.installationId===grant.installationId&&row.account===grant.owner&&row.accountRevision===grant.accountRevision&&
        row.groupId===grant.groupId&&row.workspaceId===grant.workspaceId&&row.writer===options.device&&
        row.writer===record.source.principal&&ref.version===1&&isDeepStrictEqual(row.native,native)&&
        content===record.source.content&&typeof trace_type==='string'&&threshold===null&&metadata&&localUUID(row.ownerPrincipal)&&
        row.ownerPrincipal!==row.writer&&(grant.kind!=='human'||grant.principal===row.ownerPrincipal));
      const normalized=normalizeCapture({content,metadata,trace_type,threshold,idempotency_key:operationKey});
      check(normalized.metadata.source===record.source.context.system&&captureDigest(grant,row.writer,normalized)===native.digest);
      if(lifecycle){
        const live=await lifecycle(grant,ref,native);
        signal.throwIfAborted();
        check(live.content===content&&live.currentVersion===row.currentVersion&&live.state===state&&live.submitted===!!submission);
      }
      if(submission){
        check(localUUID(submission.receiptId)&&submission.submitter===row.ownerPrincipal&&submission.version===ref.version&&
          submission.proposalId===native.proposalId&&Date.parse(submission.at)>=Date.parse(native.acceptedAt));
      }
      // Only 039's original capture is pinned. A later pending version
      // needs its own 004 row and audit, and never supplies an approval.
      const {currentVersion,revision}=row;
      if(currentVersion!==1){
        check(Number.isSafeInteger(currentVersion)&&currentVersion>1&&revision&&revision.version===currentVersion&&
          revision.proposalId===native.proposalId&&revision.requester===row.writer&&localUUID(revision.producer)&&
          state==='pending'&&decision===null&&eligible===null&&verdict===null);
        return {operationKey,state,submitted:!!submission,successor:currentVersion,head:null};
      }
      check(revision===null||revision===undefined);
      if(state==='pending'&&decision===null&&eligible===null&&verdict===null){return {operationKey,state,submitted:!!submission,head:null};}
      check(submission&&decision&&verdict&&verdict.kind==='human');
      const {reviewer,reviewerAccount,receiptId}=verdict;
      const at=new Date(verdict.at).toISOString();
      check([reviewer,reviewerAccount,receiptId,verdict.decisionEventId].every(localUUID)&&
        ![row.account,row.ownerPrincipal,row.writer].some(id=>id===reviewer||id===reviewerAccount)&&
        ![native.receiptId,native.eventId,native.proposalId,submission.receiptId,verdict.decisionEventId].includes(receiptId)&&
        verdict.eventId===native.eventId&&verdict.proposalId===native.proposalId&&verdict.version===ref.version&&
        decision.version==='decision-v1'&&decision.policy_version==='human-review-v1'&&
        decision.receipt_id===receiptId&&decision.group_id===grant.groupId&&decision.workspace_id===grant.workspaceId&&
        decision.reviewer_id===reviewer&&decision.requester_id===row.writer&&decision.producer_id===row.writer&&
        decision.proposal_id===native.proposalId&&decision.reviewed_proposal_version===ref.version&&
        decision.event_id===verdict.decisionEventId&&isDeepStrictEqual(decision.evidence_ids,[native.eventId])&&
        decision.outcome===state&&typeof decision.rationale==='string'&&decision.rationale.trim()&&
        typeof decision.accepted_at==='string'&&new Date(decision.accepted_at).toISOString()===at&&
        Date.parse(at)>=Date.parse(submission.at)&&Date.parse(at)<=Date.now());
      if(state==='rejected'||state==='needs_evidence'){
        check(decision.decision===(state==='rejected'?'reject':'request_evidence')&&
          decision.semantic_version_id===null&&decision.knowledge_id===null&&eligible===null);
        return {operationKey,state,submitted:!!submission,head:null};
      }
      check(state==='approved'&&decision.decision==='approve'&&eligible);
      const {semanticId,knowledgeId}=eligible;
      check(localUUID(semanticId)&&localUUID(knowledgeId)&&semanticId!==receiptId&&
        eligible.content==='Captured evidence:\n'+Array.from(content).slice(0,1490).join('')&&
        decision.semantic_version_id===semanticId&&decision.knowledge_id===knowledgeId);
      return {operationKey,state,submitted:true,head:{receiptId,reviewer,at,semanticId,knowledgeId}};
    }catch{return;}
  };
}

function validKey(value:unknown):value is string{
  return typeof value==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(value);
}
function identifier(value:unknown){
  try{return !!localUUID(value);}catch{return false;}
}
type Lineage=Awaited<ReturnType<Reviews['hits']>>[number];
function filterHits(rows:Lineage[],data:Record<string,unknown>,writer:string,reserved:Set<string>,
  index:{visible:Map<string,ReviewedHead>;governed:Map<string,NativeEvidence>},unavailable:boolean){
  const hits=data.items as Hit[];
  if(!hits.length&&!unavailable){return {data,partial:false};}
  const meta=(data as Record<symbol,unknown>)[SEARCH_METHODS] as {methods:string[];degraded:boolean};
  check(Array.isArray(meta.methods)&&meta.methods.length===hits.length);
  const methods:string[]=[];
  const items=hits.filter((hit,i)=>{
    const matches=rows.filter(row=>row?.id===hit.id);
    const row=matches[0];
    if(!row||matches.length!==1||row.knowledgeId!==hit.knowledgeId||row.excerpt!==hit.excerpt||
      ![row.writer,row.proposalId,row.eventId].every(identifier)||!validKey(row.operationKey)||
      !/^[a-f0-9]{64}$/.test(row.digest)||!Number.isFinite(Date.parse(row.acceptedAt))){return false;}
    // Both withdrawn holds and pre-journal admissions remain governed.
    // A device can also author unrelated proposals on the ordinary route.
    const head=index.visible.get(row.proposalId),link=index.governed.get(row.proposalId);
    if(link||row.writer===writer&&reserved.has(row.operationKey)||[...index.governed.values()].some(n=>n.eventId===row.eventId)||
      [...index.visible.values()].some(n=>n.semanticId===hit.id)){
      if(!head||link?.eventId!==row.eventId||link.digest!==row.digest||link.acceptedAt!==row.acceptedAt||
        head.semanticId!==hit.id||head.knowledgeId!==hit.knowledgeId||
        row.writer!==writer||!reserved.has(row.operationKey)){return false;}
    }
    methods.push(meta.methods[i]!);
    return true;
  });
  const partial=unavailable||items.length!==hits.length;
  const safe=Object.defineProperty(captureWire({...data,items}),SEARCH_METHODS,{
    value:{...meta,methods,degraded:partial||meta.degraded},
  });
  return {data:safe,partial};
}

function humanEvidence(item:{receiptId:string;sourceId:string;version:number;policyRevision:number}){
  const {receiptId,sourceId,version,policyRevision}=item;
  return {decision:'human-review-v1',receiptId,sourceId,version,policyRevision};
}

export function decisionMachine(store:Store,config:Config,db:SQL,options:Omit<AutoOptions,'machine'>,observe:Lifecycle,
  negotiated:()=>boolean,reviews?:Reviews,model=approvedLocalEmbedder(),snapshot?:()=>Promise<PolicySnapshot>):LocalMachineService{
  const machine=new LocalMachineService(store,config,model);
  const configured=(scope:ResumeScope)=>scope.groupId===options.partition.groupId&&scope.workspaceId===options.partition.workspaceId;
  if(snapshot){
    // Pin once across save/readback and ranking. All other scopes retain
    // the unmodified service, even if this workspace cannot be verified.
    async function pinned(scope:ResumeScope){
      if(!configured(scope)){return machine;}
      return decisionMachine(store,config,db,{...options,snapshot:await snapshot!()},observe,negotiated,reviews,model);
    }
    class Scoped extends LocalMachineService{
      override async capabilities(...args:Parameters<LocalMachineService['capabilities']>){
        return (await pinned(args[1])).capabilities(...args);
      }
      override async capturePending(...args:Parameters<LocalMachineService['capturePending']>){
        return (await pinned(args[1])).capturePending(...args);
      }
      override async pendingRead(...args:Parameters<LocalMachineService['pendingRead']>){
        if(!('credentialDigest' in args[0])){return machine.pendingRead(...args);}
        return (await pinned(args[1])).pendingRead(...args);
      }
      override async approvedSearch(...args:Parameters<LocalMachineService['approvedSearch']>){
        return (await pinned(args[1])).approvedSearch(...args);
      }
    }
    return new Scoped(store,config,model);
  }
  const review=verifiedReview(options,reviews,observe);
  const service=unattendedDecisions(db,{...options,machine},review);

  const lifecycle=verifyLifecycle(options,observe);

  async function pending(proof:MachineContext,scope:ResumeScope,id:string,signal?:AbortSignal){
    const data=await machine.pendingRead(proof,scope,id,signal);
    check(validCaptureObservation({contract:CAPTURE_CONTRACT,data},'memory_get',id,scope.groupId,scope.workspaceId));
    const {device,generation,grant,binding}=await service.lookupNative(proof,scope,{proposalId:id});
    signal?.throwIfAborted();
    const receipt=JSON.parse(String(data.captureReceipt));
    check(device===receipt.principal_id);
    const native={proposalId:id,receiptId:receipt.receipt_id,eventId:receipt.event_id,
      digest:receipt.digest,acceptedAt:receipt.accepted_at};
    const header={groupId:scope.groupId,workspaceId:scope.workspaceId,machineId:device,generation,native};
    if(!binding){
      if(reviews&&device===options.device){
        const row=await reviews.read(grant,native,signal??AbortSignal.timeout(2000));
        check(row&&isDeepStrictEqual(row.native,native)&&validKey(row.operationKey)&&!await service.reserved(row.operationKey,native));
        const fresh=await service.lookupNative(proof,scope,{proposalId:id});
        check(!fresh.binding&&isDeepStrictEqual(grant,fresh.grant)&&generation===fresh.generation);
      }
      return {data,header,policy:null};
    }
    check(isDeepStrictEqual(binding.native,native));
    const {ref,receipt:decision}=binding;
    const {content,currentVersion,state,submitted}=await lifecycle(grant,ref,native);
    signal?.throwIfAborted();
    const fresh=await service.lookupNative(proof,scope,{proposalId:id});
    check(isDeepStrictEqual(binding,fresh.binding)&&isDeepStrictEqual(grant,fresh.grant)&&generation===fresh.generation);
    const proposal=data.pending as {currentVersion:number;state:string};
    check(proposal.currentVersion===currentVersion&&proposal.state===state&&
      (data.source as {summary:string}).summary==='Captured evidence:\n'+Array.from(content).slice(0,1490).join(''));
    if(review){
      check(state===binding.reviewState&&currentVersion===(binding.successor??1)&&(state==='pending'||submitted));
      if(binding.successor){check(binding.historical&&!binding.current&&!binding.approval&&state==='pending');}
    }
    if(!review&&state==='pending'&&currentVersion===1&&(submitted||decision.state==='approved'&&!binding.current)){throw new Error('stale');}
    const policy={...ref,receiptId:decision.receiptId,state:decision.state,decidedAt:decision.at,
      actor:decision.actor.kind,policyRevision:decision.policyRevision,reason:decision.reason};
    return {data,header,policy,...(binding.approval?{approval:binding.approval}:{}),
      ...(binding.successor||options.snapshot&&binding.historical?{historical:true}:{}),
      ...(options.snapshot&&binding.approval?{review:humanEvidence(binding.approval)}:{})};
  }
  const selected=(scope:ResumeScope)=>negotiated()&&configured(scope);
  class Decisions extends LocalMachineService{
    override async capabilities(...args:Parameters<LocalMachineService['capabilities']>){
      const capabilities=await machine.capabilities(...args);
      return selected(args[1])?captureWire({...capabilities,decisionContract}):capabilities;
    }
    override async capturePending(proof:MachineContext,scope:ResumeScope,input:unknown,signal?:AbortSignal){
      signal?.throwIfAborted();
      if(!selected(scope)){return machine.capturePending(proof,scope,input,signal);}
      const saved=await service.save(proof,scope,input,signal);
      const {data,header,policy,...approval}=await pending(proof,scope,saved.native.proposalId,signal);
      check(isDeepStrictEqual(header.native,saved.native)&&policy?.receiptId===saved.decision.receiptId);
      return attach({pending:data.pending,captureReceipt:data.captureReceipt},{...header,policy,...approval,verifiedAt:new Date().toISOString()});
    }
    override async pendingRead(...args:Parameters<LocalMachineService['pendingRead']>){
      const [proof,scope,id,signal]=args;
      if(!('credentialDigest' in proof)||!configured(scope)){return machine.pendingRead(...args);}
      if(!selected(scope)){
        if(!review||(await machine.capabilities(proof,scope,signal)).machineId!==options.device){return machine.pendingRead(...args);}
        return (await pending(proof,scope,id,signal)).data;
      }
      const {data,header,policy,...approval}=await pending(proof,scope,id,signal);
      return attach(data,{...header,policy,...approval,verifiedAt:new Date().toISOString()});
    }
    override async approvedSearch(proof:MachineContext,scope:ResumeScope,query:string,limit:number,signal?:AbortSignal){
      signal?.throwIfAborted();
      const data=await machine.approvedSearch(proof,scope,query,limit,signal);
      if(!configured(scope)||(!reviews&&!selected(scope))){return data;}
      check(validCaptureObservation({contract:CAPTURE_CONTRACT,data},'memory_search',undefined,scope.groupId,scope.workspaceId));
      // Resolve hit lineage *before* the two journal reads. No further
      // provider awaits follow the locked delivery and authorization check.
      const hits=data.items as Hit[];
      const rows=reviews&&hits.length?await reviews.hits(scope,hits.map(hit=>hit.id),signal):[];
      const reserved=new Set<string>();
      for(const row of rows){
        if(row?.writer===options.device&&validKey(row.operationKey)&&await service.reserved(row.operationKey,row)){
          reserved.add(row.operationKey);
        }
      }
      const caps=await machine.capabilities(proof,scope,signal);
      let unavailable=false;
      const answer=await service.ask(proof,{...scope,requestId:randomUUID()},query,{async embed(text){
        try{return await model.embed(text,signal);}
        catch(error){
          signal?.throwIfAborted();
          if(!review||!(error instanceof Error)){throw error;}
          const {code,syscall,path}=error as NodeJS.ErrnoException;
          const fileLoad=(code==='ENOENT'||code==='EACCES')&&typeof path==='string'&&
            (syscall==='open'||syscall==='read'||syscall==='openat');
          if(error.message!=='embedding_unavailable'&&!fileLoad){throw error;}
          unavailable=true;
          return null;
        }
      }},
        review?undefined:async(grant,ref,evidence)=>{
          signal?.throwIfAborted();
          return (await lifecycle(grant,ref,evidence)).current;
        });
      const {item,requested,effective,coverage,verifiedAt}=answer;
      let native=null;
      if(reviews){
        check(answer.index&&effective===requested&&(options.snapshot||requested==='SOC 2'));
        const safe=filterHits(rows,data,options.device,reserved,answer.index,unavailable);
        if(item?.actor==='policy'){
          const known=answer.index.automatic.get(item.receiptId);
          check(requested==='Auto'&&options.snapshot&&item.policyRevision===options.snapshot.policy.revision&&known);
          if(caps.machineId===options.device){native=known;}
        }else if(item){
          const known=[...answer.index.visible.values()].find(head=>head.receiptId===item.receiptId);
          check(item.actor==='human'&&known);
          if(caps.machineId===options.device){
            check(known.native);
            native=known.native;
          }
        }
        signal?.throwIfAborted();
        if(!selected(scope)){return safe.data;}
        return attach(safe.data,{groupId:scope.groupId,workspaceId:scope.workspaceId,machineId:caps.machineId,generation:caps.generation,
          query,requested,effective,coverage:safe.partial?'partial':coverage,verifiedAt,item,native,
          ...(requested==='Auto'&&item?.actor==='human'?{review:humanEvidence(item)}:{})});
      }
      if(item){
        const {binding,device,generation,grant}=await service.lookupNative(proof,scope,{receiptId:item.receiptId});
        check(binding&&caps.machineId===device&&caps.generation===generation&&binding.writer===options.device);
        const {receipt,ref,writer}=binding;
        check(item.sourceId===ref.sourceId&&item.version===ref.version&&item.state===receipt.state&&
          item.receiptId===receipt.receiptId&&item.actor===receipt.actor.kind&&item.policyRevision===receipt.policyRevision&&
          item.decidedAt===receipt.at&&grant.coverage===coverage);
        check((await lifecycle(grant,ref,binding.native)).current);
        const fresh=await service.lookupNative(proof,scope,{receiptId:item.receiptId});
        check(isDeepStrictEqual(binding,fresh.binding)&&isDeepStrictEqual(grant,fresh.grant)&&generation===fresh.generation);
        // Readers can see the authorized head, never another device's pending ID.
        if(device===writer){
          const current=await pending(proof,scope,binding.native.proposalId,signal);
          const proposal=current.data.pending as {state:string;currentVersion:number};
          check(proposal.state==='pending'&&proposal.currentVersion===1&&current.policy?.receiptId===receipt.receiptId&&isDeepStrictEqual(current.header.native,binding.native));
          native=current.header.native;
        }
      }
      signal?.throwIfAborted();
      return attach(data,{groupId:scope.groupId,workspaceId:scope.workspaceId,machineId:caps.machineId,generation:caps.generation,
        query,requested,effective,coverage,verifiedAt,item,native});
    }
  }
  return new Decisions(store,config,model);
}
