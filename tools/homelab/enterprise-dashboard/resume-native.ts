// Private server adapter for the 052 pilot. Mode selection is explicit.
// A failed paired read can never fall back to unattended authorization.
import {AsyncLocalStorage} from 'node:async_hooks';
import {isDeepStrictEqual} from 'node:util';
import type {SQL,TransactionSQL} from 'bun';
import {captureDigest,normalizeCapture} from '../src/capture.ts';
import {CAPTURE_CONTRACT,validCaptureObservation} from '../src/consumer-contract.ts';
import type {PendingInspection} from '../src/local-account-transport.ts';
import type {LocalMachineService} from '../src/local-machine.ts';
import type {MachineContext} from '../src/local-machine-contract.ts';
import {autoAdmissions,type AutoOptions} from './resume-auto.ts';
import {journalStore} from './resume-journal.ts';
import {validateCaptureInput,validateCaptureSource,type Authority,type Grant,type ReviewLookup,type NativeEvidence} from './resume.ts';
import type {ResumeRequest,ResumeScope,ResumeVersion} from './resume-contract.ts';

// Only the managed caller has an outer account lock. Report the real write
// before racing the response timeout so that lock can outlive the reply.
export const managedNativeWrite=new AsyncLocalStorage<(write:Promise<unknown>)=>void>();

type Partition=ResumeScope&{installationId:string};
export type Admission=Partition&ResumeVersion&{
  operationKey:string;issuedAt:number;account:string;accountRevision:number;device:string;digest:string;
  policy:Grant['policy'];inputDigest:string;
};
type Options={
  partition:Partition;key:Uint8Array;
  machine:Pick<LocalMachineService,'capabilities'|'capturePending'|'pendingRead'|'approvedCoverage'>;
  // Only the device ID verified by this installation reaches the authority.
  authority:Authority;
  admission:(operationKey:string)=>Promise<Admission|undefined>;
  // A separate signed-in owner session reads the exact native proposal.
  ownerRead:(scope:ResumeScope,id:string,signal:AbortSignal)=>Promise<{
    accountId:string;accountRevision:number;installationId:string;observation:unknown;
  }>;
};

function check(value:unknown):asserts value{if(!value){throw new Error('denied');}}
function observation(data:unknown,scope:ResumeScope,id?:string){
  check(validCaptureObservation({contract:CAPTURE_CONTRACT,data},id?'memory_get':'memory_add',
    id,scope.groupId,scope.workspaceId));
  const result=data as PendingInspection;
  check(result.pending.state==='pending'&&result.pending.currentVersion===1);
  return result;
}

export function nativeDecisions(db:SQL,options:Options){
  const service=nativeService(db,options,{kind:'paired',ownerRead:options.ownerRead,admission:options.admission});
  return {...service,save:(context:MachineContext,target:ResumeScope,version:ResumeVersion,request:unknown)=>
    service.save(context,target,version,request)};
}

export function unattendedDecisions(db:SQL,options:AutoOptions,review?:ReviewLookup){
  const auto=autoAdmissions(db,options);
  const service=nativeService(db,{...options,authority:auto.authority},{kind:'auto',auto},review);
  return {...service,reserved:auto.reserved,save:(context:MachineContext,target:ResumeScope,request:unknown,signal?:AbortSignal)=>
    service.save(context,target,undefined,request,signal)};
}

type Mode=({kind:'paired'}&Pick<Options,'ownerRead'|'admission'>)|{kind:'auto';auto:ReturnType<typeof autoAdmissions>};
function nativeService(db:SQL,options:Omit<Options,'ownerRead'|'admission'>,mode:Mode,review?:ReviewLookup){
  const {machine,authority,key}=options;
  const partition={...options.partition};
  const {installationId,groupId,workspaceId}=partition,scope={groupId,workspaceId};
  const journal=journalStore(db,authority,partition,key,{},review,mode.kind==='auto'?mode.auto.current:undefined);

  async function authorize(context:MachineContext,target:ResumeScope,action:'read'|'capture'|'inspect'){
    check(target.groupId===groupId&&target.workspaceId===workspaceId);
    const proof={...context};
    async function current(signal?:AbortSignal){
      // Native search consent is a separate check from memory:read.
      if(action==='read'){await machine.approvedCoverage(proof,scope,signal);}
      const caps=await machine.capabilities(proof,scope,signal);
      check(caps.groupId===groupId&&caps.workspaceId===workspaceId&&typeof caps.machineId==='string'&&typeof caps.generation==='number'&&
        Number.isSafeInteger(caps.generation)&&Array.isArray(caps.ceiling)&&caps.ceiling.includes('memory:read')&&
        (action==='read'||caps.ceiling.includes('memory:capture')));
      const grant=authority.resolve(caps.machineId,scope);
      check(grant&&grant.installationId===installationId&&grant.groupId===groupId&&grant.workspaceId===workspaceId&&
        grant.device===caps.machineId&&grant.principal===caps.machineId&&grant.kind==='agent'&&
        grant.rights.includes('read')&&(action==='read'||grant.rights.includes('capture')));
      return {device:caps.machineId,generation:caps.generation,grant};
    }
    const original=structuredClone(await current());
    const guard=mode.kind==='auto'?await mode.auto.authorize(original.grant,original.generation,action!=='read'):undefined;
    async function recheck(signal:AbortSignal){
      check(isDeepStrictEqual(await current(signal),original));
      guard?.check();
    }
    return {...original,proof,recheck,guard};
  }

  async function save(context:MachineContext,target:ResumeScope,version:ResumeVersion|undefined,request:unknown,signal?:AbortSignal){
    signal?.throwIfAborted();
    check(mode.kind==='auto'||version);
    const supplied=version&&{sourceId:version.sourceId,version:version.version};
    const payload=structuredClone(request);
    const input=normalizeCapture(payload),operationKey=input.idempotency_key;
    const {proof,device,grant,recheck,guard}=await authorize(context,target,'capture');
    signal?.throwIfAborted();
    const digest=captureDigest(scope,device,input);
    const reconcile=(tx:TransactionSQL)=>journal.reconcileNative(tx,device,scope,operationKey,recheck);
    const auto=mode.kind==='auto'&&guard?await mode.auto.register(guard,grant,input,digest,reconcile,signal):undefined;
    const registered=mode.kind==='paired'?await mode.admission(operationKey):auto?.admission;
    check(registered);
    const ref=supplied??{sourceId:registered.sourceId,version:registered.version};
    validateCaptureInput({...ref,operationKey});
    // The actions client sends only metadata.source. Never fill in a source
    // ID or trace type: 052 hashes the original normalized payload.
    check(input.threshold===null&&ref.version===1&&
      (input.metadata.source_id===undefined?input.metadata.source?.trim():input.metadata.source_id===ref.sourceId));
    check(registered.operationKey===operationKey&&registered.device===device&&
      registered.installationId===installationId&&registered.workspaceId===workspaceId&&registered.groupId===groupId&&
      registered.account===grant.account&&registered.account===grant.owner&&registered.accountRevision===grant.accountRevision&&
      registered.digest===digest&&registered.sourceId===ref.sourceId&&
      registered.version===ref.version&&Number.isSafeInteger(registered.issuedAt)&&registered.issuedAt>0);
    const pinned=structuredClone(registered);
    function source(){
      auto?.verify();
      const active=authority.resolve(device,scope);
      check(active&&active.policy.enabled&&active.policy.requested===(mode.kind==='auto'?mode.auto.mode:'Auto')&&
        isDeepStrictEqual(active.policy,pinned.policy));
      const row=authority.source(active,ref);
      check(row&&row.author===pinned.account&&row.readers.includes(pinned.account)&&row.state==='available'&&
        row.content===input.content&&row.folderEnabled&&row.assessment.verified&&
        row.assessment.classification==='routine'&&row.assessment.stamp?.principal===device&&
        row.assessment.stamp.inputDigest===(auto?.inputDigest??pinned.inputDigest));
      validateCaptureSource(row);
    }
    source();
    signal?.throwIfAborted();
    const added=observation(mode.kind==='paired'?await machine.capturePending(proof,scope,payload):
      auto?.completed?.confirmation??await mode.auto.capture(pinned,reconcile,async()=>{
        signal?.throwIfAborted();
        const timeout=AbortSignal.timeout(2000);
        const deadline=signal?AbortSignal.any([signal,timeout]):timeout;
        // Bound the response wait. Neither timeout nor a late result implies
        // cancellation of SQL. Only explicit same-key retry can reconcile it.
        return Promise.race([(async()=>{
          await recheck(deadline);
          source();
          deadline.throwIfAborted();
          const write=machine.capturePending(proof,scope,payload,deadline);
          managedNativeWrite.getStore()?.(write);
          return write;
        })(),new Promise<never>((_,reject)=>{
          deadline.addEventListener('abort',()=>reject(new Error('native outcome unknown')),{once:true});
        })]);
      },async(value,prior)=>{
        // A lost reply can be recovered only by its original key. If the
        // native state has advanced, preserve the interruption as a ledger
        // hold, never a retrospective journal event.
        check(validCaptureObservation({contract:CAPTURE_CONTRACT,data:value},'memory_add',undefined,groupId,workspaceId));
        const added=value as PendingInspection;
        const receipt=JSON.parse(added.captureReceipt);
        const accepted=Date.parse(receipt.accepted_at);
        check(receipt.principal_id===device&&receipt.digest===digest&&accepted<=Date.now()&&
          new Date(accepted).toISOString()===receipt.accepted_at&&added.pending.currentVersion===1);
        let state=added.pending.state;
        if(prior&&pinned.policy.requested==='SOC 2'){
          const id=added.pending.id;
          const live=await machine.pendingRead(proof,scope,id,AbortSignal.timeout(2000));
          check(validCaptureObservation({contract:CAPTURE_CONTRACT,data:live},'memory_get',id,groupId,workspaceId)&&
            live.captureReceipt===added.captureReceipt);
          const current=live.pending as PendingInspection['pending'];
          check(current.currentVersion===1);
          state=current.state;
        }
        const approved=state==='approved'&&pinned.policy.requested==='SOC 2';
        check(state==='pending'||approved);
        return {accepted,approved};
      }),scope);
    const receipt=JSON.parse(added.captureReceipt);
    const accepted=Date.parse(receipt.accepted_at);
    check(receipt.principal_id===device&&receipt.digest===digest&&accepted>(auto?.completed?.boundary??pinned.issuedAt)&&
      accepted<=Date.now()&&new Date(accepted).toISOString()===receipt.accepted_at);
    const native:NativeEvidence={receiptId:receipt.receipt_id,eventId:receipt.event_id,
      proposalId:added.pending.id,acceptedAt:receipt.accepted_at,digest};
    const summary='Captured evidence:\n'+Array.from(input.content).slice(0,1490).join('');
    async function confirm(signal:AbortSignal){
      const id=native.proposalId;
      const results:PendingInspection[]=[];
      if(mode.kind==='paired'){
        const owner=await mode.ownerRead(scope,id,signal);
        check(owner.accountId===pinned.account&&owner.accountRevision===pinned.accountRevision&&
          owner.installationId===pinned.installationId);
        results.push(observation(owner.observation,scope,id));
      }
      results.push(observation(await machine.pendingRead(proof,scope,id,signal),scope,id));
      for(const result of results){
        check(result.captureReceipt===added.captureReceipt&&result.source.eventId===native.eventId&&
          result.source.summary===summary);
      }
      await recheck(signal);
      source();
    }
    if(review&&auto?.completed){
      // The original signed hold already committed. Validate the *current*
      // binding, including a subsequent native decision, without re-saving.
      const binding=await journal.lookupNative(device,scope,{proposalId:native.proposalId},recheck);
      signal?.throwIfAborted();
      source();
      check(binding&&isDeepStrictEqual(binding.native,native)&&isDeepStrictEqual(binding.ref,ref)&&
        isDeepStrictEqual(binding.receipt,auto.completed.saved.receipt));
      return {native,decision:binding.receipt};
    }
    // The journal invokes this inside the lock, before the append can commit.
    const decision=auto?.completed?.saved.receipt??
      await journal.captureNative(device,scope,{...ref,operationKey},native,confirm);
    const saved=await journal.inspect(device,scope,operationKey,auto?.completed?confirm:recheck);
    if(auto?.completed){check(isDeepStrictEqual(auto.completed.saved,saved));}
    check(saved.receipt.receiptId===decision.receiptId&&saved.audit.eventId===native.eventId&&
      isDeepStrictEqual(saved.audit.native,native));
    return {native,decision};
  }
  return {
    save,
    async lookupNative(context:MachineContext,target:ResumeScope,lookup:Parameters<typeof journal.lookupNative>[2]){
      const {device,generation,recheck,grant}=await authorize(context,target,'proposalId' in lookup?'inspect':'read');
      const binding=await journal.lookupNative(device,scope,lookup,recheck);
      return {device,generation,grant,binding};
    },
    async inspect(context:MachineContext,target:ResumeScope,operationKey:string){
      const {device,recheck}=await authorize(context,target,'inspect');
      return journal.inspect(device,scope,operationKey,recheck);
    },
    async read(context:MachineContext,input:ResumeRequest){
      const request=structuredClone(input);
      const {device,recheck}=await authorize(context,request,'read');
      return journal.read(device,request,recheck);
    },
    async ask(context:MachineContext,input:ResumeRequest,question:string,model:Parameters<typeof journal.ask>[3],
      nativeFilter?:Parameters<typeof journal.ask>[5]){
      const request=structuredClone(input);
      const {device,recheck}=await authorize(context,request,'read');
      return journal.ask(device,request,question,model,recheck,nativeFilter);
    },
  };
}
