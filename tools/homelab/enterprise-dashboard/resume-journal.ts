// Private development adapter only. Each database connection is limited to one
// workspace. The integrity key stays in the trusted server process.
import {createHmac,timingSafeEqual} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {SQL,TransactionSQL} from 'bun';
import {createDecisionStore,digest,type Authority,type Capture,type DecisionEvent,type Grant,type ReviewLookup,type NativeEvidence} from './resume.ts';
import type {ResumeRequest,ResumeScope,ResumeVersion} from './resume-contract.ts';

type Store=ReturnType<typeof createDecisionStore>;
type Partition=ResumeScope&{installationId:string};
type Recheck=(signal:AbortSignal)=>Promise<void>;
async function boundedRecheck(authorize:Recheck){
  const deadline=AbortSignal.timeout(2000);
  await Promise.race([authorize(deadline),new Promise<never>((_,reject)=>{
    deadline.addEventListener('abort',()=>reject(new Error('timeout')),{once:true});
  })]);
  if(deadline.aborted){throw new Error('timeout');}
}
type Row={seq:number;operation:string;body:string;mac:string};
type Right=Grant['rights'][number];
// Keep the indexed operation bound to the authenticated event body.
export function boundEvent(body:string,operation:string){
  const event=JSON.parse(body) as DecisionEvent;
  if(operation!==event.op){throw new Error('invalid journal');}
  return event;
}
export function journalStore(db:SQL,authority:Authority,partition:Partition,secret:Uint8Array,
  testHooks:{afterInsert?:()=>void;afterCommit?:()=>void}={},review?:ReviewLookup,policyCheck?:(tx:TransactionSQL)=>Promise<void>){
  if(secret.byteLength!==32){throw new Error('invalid journal key');}
  const project=JSON.stringify([partition.installationId,partition.groupId,partition.workspaceId]);
  function signature(seq:number,previous:string,body:string){
    return createHmac('sha256',secret).update(JSON.stringify(['decision-v1',project,seq,previous,body])).digest('hex');
  }
  function identity(proof:string,scope:ResumeScope,right:Right){
    const {groupId,workspaceId}=scope;
    const grant=authority.resolve(proof,{groupId,workspaceId});
    if(!grant||grant.groupId!==groupId||grant.workspaceId!==workspaceId||!grant.rights.includes(right)||
      JSON.stringify([grant.installationId,groupId,workspaceId])!==project){throw new Error('denied');}
    return JSON.stringify([grant.principal,grant.account,grant.device,grant.accountRevision,grant.kind,grant.owner]);
  }
  // Snapshot the preconditions used by the engine itself. The assessment
  // timestamp advances on every lookup. Compare its inputs and outcome.
  function writeAuthority(proof:string,scope:ResumeScope){
    const checks:Array<()=>void>=[];
    function snapshot(grant:Grant,ref:ResumeVersion){
      const source=authority.source(grant,ref);
      if(!source){return;}
      const {stamp,...assessment}=source.assessment;
      const facts=JSON.stringify([grant.policy,grant.rights,digest(ref,source),source.state,source.readers,
        source.folderEnabled,assessment,stamp&&{...stamp,assessedAt:undefined}]);
      return {source,facts};
    }
    const watched:Authority={
      resolve:authority.resolve,
      source(grant,ref){
        const original=snapshot(grant,ref);
        if(!original){return;}
        checks.push(()=>{
          const current=authority.resolve(proof,scope);
          if(!current||snapshot(current,ref)?.facts!==original.facts){throw new Error('denied');}
        });
        return original.source;
      },
    };
    return {watched,verify:()=>checks.forEach(check=>check())};
  }
  async function replay(tx:TransactionSQL,check:()=>void){
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${project},0))`;
    const rows:Row[]=await tx`SELECT seq, operation, body, mac FROM resume.events
      WHERE project=${project} ORDER BY seq`;
    check();
    const events:DecisionEvent[]=[];
    let tail='';
    for(const row of rows){
      if(row.seq!==events.length+1||!/^[0-9a-f]{64}$/.test(row.mac)||
        !timingSafeEqual(Buffer.from(signature(row.seq,tail,row.body)),Buffer.from(row.mac))){
        throw new Error('invalid journal');
      }
      events.push(boundEvent(row.body,row.operation));
      tail=row.mac;
    }
    return {events,rows,tail};
  }
  async function transaction<T>(proof:string,scope:ResumeScope,right:Right,
    work:(store:Store,tail:string,rows:Row[])=>T,connection=db,
    authorize?:(signal:AbortSignal,store:Store)=>Promise<void>,native?:NativeEvidence){
    const original=identity(proof,scope,right);
    const writer=right==='read'?undefined:writeAuthority(proof,scope);
    const check=()=>{
      if(identity(proof,scope,right)!==original){throw new Error('denied');}
      writer?.verify();
    };
    try{
      const committed=await connection.begin(async tx=>{
        if(right==='read'||authorize){
          await tx`SELECT set_config('statement_timeout','3s',true),
            set_config('idle_in_transaction_session_timeout','4s',true)`;
        }
        const {events,rows,tail}=await replay(tx,check);
        await policyCheck?.(tx);
        const added:DecisionEvent[]=[];
        const store=createDecisionStore(writer?.watched??authority,{project,events,append:event=>added.push(event),...(native?{native}:{})});
        // Native writes can wait for INSERT. Verify the paired evidence
        // after that wait, while an error can still roll back the append.
        const written=right!=='read'?work(store,tail,rows):undefined;
        if(added.length){
          const event=added[0]!;
          if(added.length!==1||event.action!==right){throw new Error('invalid journal');}
          const seq=events.length+1,body=JSON.stringify(event),mac=signature(seq,tail,body);
          await tx`INSERT INTO resume.events(project,seq,operation,body,mac)
            VALUES(${project},${seq},${event.op},${body},${mac})`;
          testHooks.afterInsert?.();
        }
        if(review&&right==='read'){
          await boundedRecheck(signal=>store.projectReviews(proof,scope,review,signal));
          check();
        }
        if(authorize){
          // Revalidate only after all lock waits. A stalled identity lookup
          // cannot keep an advisory lock or resume a timed-out projection.
          await boundedRecheck(signal=>authorize(signal,store));
          check();
        }
        const result=right==='read'&&authorize?work(store,tail,rows):written;
        check();
        return {store,tail,rows,result};
      });
      // Delivery is a separate boundary. A write may have committed when a
      // proof is revoked. Its original operation key can still reconcile it.
      testHooks.afterCommit?.();
      check();
      return right==='read'&&!authorize?work(committed.store,committed.tail,committed.rows):committed.result as T;
    }catch(error){
      if(error instanceof Error&&['denied','conflict','stale','invalid'].includes(error.message)){throw error;}
      throw new Error('journal unavailable');
    }
  }
  function write(action:DecisionEvent['action']){
    return (proof:string,scope:ResumeScope,input:Capture)=>{
      const ref={...input},target={groupId:scope.groupId,workspaceId:scope.workspaceId};
      return transaction(proof,target,action,store=>store[action](proof,target,ref));
    };
  }
  async function ask(proof:string,input:ResumeRequest,question:string,model:Parameters<Store['ask']>[3],authorize?:Recheck,
    nativeFilter?:Parameters<Store['ask']>[5]){
    const request=structuredClone(input),original=identity(proof,request,'read');
    const snapshot=await transaction(proof,request,'read',(store,tail)=>({store,tail}));
    if(identity(proof,request,'read')!==original){throw new Error('denied');}
    // Native approvals are committed independently of the journal tail.
    const candidates=review?snapshot.store.reviewIndex(proof,request):undefined;
    // Never hold a transaction while the local model runs.
    const ranked=await snapshot.store.ask(proof,request,question,model,
      authorize?()=>boundedRecheck(authorize):undefined,nativeFilter);
    return transaction(proof,request,'read',(current,tail)=>{
      if(identity(proof,request,'read')!==original){throw new Error('denied');}
      if(tail!==snapshot.tail){throw new Error('stale');}
      const index=review?current.reviewIndex(proof,request):undefined;
      if(review&&!isDeepStrictEqual(index,candidates)){throw new Error('stale');}
      if(!ranked.item){
        const fresh=current.read(proof,request);
        if(ranked.coverage==='partial'){fresh.coverage='partial';}
        return {...fresh,item:null,index};
      }
      const {sourceId,version,receiptId}=ranked.item;
      const fresh=current.read(proof,{...request,evidence:{sourceId,version,receiptId}});
      if(fresh.item){delete fresh.item.content;}
      if(review&&JSON.stringify(ranked.item)!==JSON.stringify(fresh.item)){throw new Error('stale');}
      return {...fresh,index};
    },db,authorize);
  }
  function query<T extends ResumeScope,R>(proof:string,input:T,read:(store:Store,request:T)=>R,authorize?:Recheck){
    const request=structuredClone(input);
    return transaction(proof,request,'read',store=>read(store,request),db,authorize);
  }
  return {
    capture:write('capture'),submit:write('submit'),approve:write('approve'),ask,
    // Reuse the admission transaction. Keep the project lock through any
    // hold so a concurrent journal commit cannot turn absence into approval.
    async reconcileNative(tx:TransactionSQL,proof:string,scope:ResumeScope,key:string,authorize:Recheck){
      const initial=identity(proof,scope,'capture');
      const check=()=>{if(identity(proof,scope,'capture')!==initial){throw new Error('denied');}};
      const {events}=await replay(tx,check);
      const store=createDecisionStore(authority,{project,events,append:()=>{throw new Error('denied');}});
      await boundedRecheck(authorize);
      check();
      return store.reconcileNative(proof,scope,key);
    },
    captureNative(proof:string,scope:ResumeScope,input:Capture,evidence:NativeEvidence,authorize:Recheck){
      const target={groupId:scope.groupId,workspaceId:scope.workspaceId},ref={...input};
      const {receiptId,eventId,proposalId,acceptedAt,digest}=evidence;
      return transaction(proof,target,'capture',store=>store.capture(proof,target,ref),db,authorize,
        {receiptId,eventId,proposalId,acceptedAt,digest});
    },
    lookupNative:(proof:string,scope:ResumeScope,lookup:Parameters<Store['lookupNative']>[2],authorize:Recheck)=>
      query(proof,scope,(store,target)=>store.lookupNative(proof,target,lookup),authorize),
    inspect:(proof:string,scope:ResumeScope,key:string,authorize?:Recheck)=>
      query(proof,scope,(store,request)=>store.inspect(proof,request,key),authorize),
    read:(proof:string,input:ResumeRequest,authorize?:Recheck)=>query(proof,input,(store,request)=>store.read(proof,request),authorize),
    // The native recheck runs after acquiring the final publication lock.
    // A held append may leave this exact authorized view unchanged.
    async forDelivery(proof:string,input:ResumeRequest,eligible?:Parameters<Store['nativeReceipts']>[2]){
      const request=structuredClone(input);
      function boundary(){
        const grant=authority.resolve(proof,request);
        if(!grant){throw new Error('denied');}
        return JSON.stringify([identity(proof,request,'read'),grant.policy,[...grant.rights].sort()]);
      }
      const initial=boundary();
      const view=(result:ReturnType<Store['read']>)=>JSON.stringify({...result,verifiedAt:undefined});
      const snapshot=await transaction(proof,request,'read',(store,tail,rows)=>({store,tail,count:rows.length}));
      let allowed:Set<string>|undefined;
      const refresh=async(signal:AbortSignal,store:Store)=>{
        if(eligible){
          allowed=await store.nativeReceipts(proof,request,(grant,ref,link)=>{
            signal.throwIfAborted();
            return eligible(grant,ref,link);
          });
        }
      };
      if(eligible){await boundedRecheck(signal=>refresh(signal,snapshot.store));}
      if(boundary()!==initial){throw new Error('denied');}
      let projection:string|undefined;
      try{projection=view(snapshot.store.read(proof,request,allowed));}
      catch(error){if(!(error instanceof Error&&error.message==='stale')){throw error;}}
      return (fresh:SQL,authorize:Recheck)=>transaction(proof,request,'read',(store,_,rows)=>{
        if(boundary()!==initial){throw new Error('denied');}
        if(snapshot.count&&rows[snapshot.count-1]?.mac!==snapshot.tail){throw new Error('stale');}
        const current=store.read(proof,request,allowed);
        if(view(current)!==projection){throw new Error('stale');}
        return current;
      },fresh,async(signal,current)=>{
        await refresh(signal,current);
        await authorize(signal);
      });
    },
    graph:(proof:string,scope:ResumeScope)=>query(proof,scope,(store,request)=>store.graph(proof,request)),
    ownerSummary:(proof:string,scope:ResumeScope,writer:string,check:Recheck)=>
      query(proof,scope,(store,request)=>store.ownerSummary(proof,request,writer),check),
    exceptions:(proof:string,scope:ResumeScope)=>query(proof,scope,(store,request)=>store.exceptions(proof,request)),
  };
}
