import {type SQL,type TransactionSQL,type SavepointSQL} from 'bun';
import {type Identity} from './authentication.ts';
import {AuthorityError,resolveAuthority,type Authority,type Scope,validScope} from './authority.ts';
import {DatabaseStore,scopedTransaction} from './persistence.ts';
import {WorkBudgetError} from './work-budget.ts';
import {DecisionError} from './decisions.ts';
import {EMBEDDING,OPENAI_EMBEDDING,type Embedder,validateVector,boundedIndexWork} from './embedding.ts';
export function validateModel(provider:Embedder):void{
  if(![EMBEDDING,OPENAI_EMBEDDING].some(allowed=>Object.keys(provider.identity).length===Object.keys(allowed).length&&Object.entries(allowed).every(([key,value])=>provider.identity[key as keyof Embedder['identity']]===value))){throw new Error('invalid_model');}
}
// scopedTransaction locks and rechecks proposal:write, the current device
// credential and its human issuer. Recheck the read ceiling under those locks
// too, so losing it during a probe or embedding prevents the next mutation.
async function verifyDeviceRead(tx:TransactionSQL,identity:Identity,scope:Scope){
  if(identity.kind==='device'){await resolveAuthority(identity,scope,'memory:read',new DatabaseStore(tx));}
}
type Candidate={kind:'event'|'semantic';id:string};
async function candidates(tx:TransactionSQL|SavepointSQL,scope:Scope,limit:number,version:string){
  return await tx`SELECT * FROM allura.index_candidates(${scope.groupId},${scope.workspaceId}::uuid,${limit},${version})` as Candidate[];
}
// Only single-job local device discovery changes the plan. On mixed-author queues
// a scan of every event can invoke nested authority resolution before the
// join eliminates unrelated events. Use the existing security-definer and
// one candidate. Do not retain a transaction, lease or result across calls.
export async function localDeviceCandidate(tx:TransactionSQL|SavepointSQL,scope:Scope){
  const [saved]=await tx`SELECT current_setting('plan_cache_mode') AS plans,
    current_setting('enable_hashjoin') AS hashes,current_setting('enable_mergejoin') AS merges`;
  if(!saved||![saved.plans,saved.hashes,saved.merges].every(value=>typeof value==='string')){throw new Error('plan_unavailable');}
  await tx`SELECT set_config('plan_cache_mode','force_custom_plan',true),
    set_config('enable_hashjoin','off',true),set_config('enable_mergejoin','off',true)`;
  const regular=await candidates(tx,scope,1,EMBEDDING.indexVersion);
  // Restore before supplemental queries or authority rechecks. On failure
  // let the enclosing scoped transaction roll back all three local settings.
  await tx`SELECT set_config('plan_cache_mode',${saved.plans},true),
    set_config('enable_hashjoin',${saved.hashes},true),set_config('enable_mergejoin',${saved.merges},true)`;
  return regular;
}
// Keep the admitted actor across independently committed stages, including
// direct calls whose first authorization occurs during discovery.
async function discover(sql:SQL,identity:Identity,scope:Scope,provider:Embedder,limit:number,signal?:AbortSignal,admitted?:Authority){
  signal?.throwIfAborted();
  return scopedTransaction(sql,identity,scope,'proposal:write',async (tx,authority)=>{
    const actor=admitted??authority;
    await verifyDeviceRead(tx,identity,scope);
    const oneLocalDevice=identity.kind==='device'&&limit===1&&provider.identity.indexVersion===EMBEDDING.indexVersion;
    const regular=oneLocalDevice?await localDeviceCandidate(tx,scope):await candidates(tx,scope,limit,provider.identity.indexVersion);
    const remaining=limit-regular.length;
    if(remaining<=0||provider.identity.indexVersion!==EMBEDDING.indexVersion){return {actor,items:regular};}
    // Correction and restoration transactions create capture events without
    // index_intents. Only the submitter's immutable receipts may supply missing
    // work, and only for local MiniLM. Never broaden a remote provider's inputs.
    signal?.throwIfAborted();
    const supplemental=await tx`
      WITH submissions AS (
        SELECT event_id,receipt_text FROM allura.correction_receipts
          WHERE group_id=${scope.groupId} AND workspace_id=${scope.workspaceId}::uuid
            AND actor_id=current_setting('allura.principal')::uuid
        UNION ALL
        SELECT event_id,receipt_text FROM allura.restoration_receipts
          WHERE group_id=${scope.groupId} AND workspace_id=${scope.workspaceId}::uuid
            AND actor_id=current_setting('allura.principal')::uuid
      )
      SELECT 'event' AS kind,s.event_id AS id FROM submissions s
      LEFT JOIN allura.index_jobs j ON j.group_id=${scope.groupId}
        AND j.workspace_id=${scope.workspaceId}::uuid AND j.source_kind='event'
        AND j.source_id=s.event_id AND j.index_version=${provider.identity.indexVersion}
      WHERE j.source_id IS NULL OR j.state='queued'
        OR (j.state='processing' AND j.lease_until<=clock_timestamp())
        OR (j.state='retry_wait' AND j.next_attempt_at<=clock_timestamp())
      ORDER BY (s.receipt_text::jsonb->>'accepted_at')::timestamptz,s.event_id
      LIMIT ${remaining}` as {kind:'event';id:string}[];
    // claim_index remains the authority for eligibility and concurrent leases.
    return {actor,items:[...regular,...supplemental]};
  },admitted);
}
export async function drainLocalDeviceJob(sql:SQL,identity:Identity,scope:Scope,provider:Embedder,signal:AbortSignal,admitted?:Authority){
  if(identity.kind!=='device'||identity.actions.some(action=>!['memory:read','proposal:write','memory:capture'].includes(action))||provider.identity.indexVersion!==EMBEDDING.indexVersion){throw new DecisionError('forbidden');}
  validateModel(provider);
  const {items:[source],actor}=await discover(sql,identity,scope,provider,1,signal,admitted);
  if(!source){return {jobs:[]};}
  // No lease, attempt, private input or transaction while the probe runs.
  // Capacity exhaustion and provider unavailability are separate outcomes.
  try{
    validateVector(await boundedIndexWork(workSignal=>provider.embed('Allura local indexing readiness probe',workSignal),signal));
  }catch(error){
    signal.throwIfAborted();
    if(error instanceof WorkBudgetError&&error.code==='busy'&&!error.started){return {outcome:'index_capacity_busy',claimed:false};}
    return {outcome:'local_model_unavailable',claimed:false};
  }
  signal.throwIfAborted();
  const {state,claimed}=await attemptIndex(sql,identity,scope,source.kind,source.id,provider,signal,actor);
  // Only the pre-lease branch of claim_index can prove another worker owns
  // this job. A post-claim error or an unrecognized state must still stop.
  if(!claimed&&state==='processing'){return {outcome:'lease_busy',claimed:false};}
  return {jobs:[{...source,state}]};
}
export async function drainIndexBatch(sql:SQL,identity:Identity,scope:Scope,provider:Embedder,limit=8,signal?:AbortSignal,admitted?:Authority):Promise<{kind:'event'|'semantic';id:string;state:string}[]>{
  if(!Number.isSafeInteger(limit)||limit<1||limit>8){throw new DecisionError('invalid');}validateModel(provider);
  const {items,actor}=await discover(sql,identity,scope,provider,limit,signal,admitted);
  const results:{kind:'event'|'semantic';id:string;state:string}[]=[];
  for(const source of items){signal?.throwIfAborted();results.push({...source,...await captureIndex(sql,identity,scope,source.kind,source.id,provider,signal,actor)});}
  return results;
}
export async function captureIndex(sql:SQL,identity:Identity,scope:Scope,kind:'event'|'semantic',sourceId:string,provider:Embedder,signal?:AbortSignal,admitted?:Authority):Promise<{state:string}>{
  const {state}=await attemptIndex(sql,identity,scope,kind,sourceId,provider,signal,admitted);
  return {state};
}
async function attemptIndex(sql:SQL,identity:Identity,scope:Scope,kind:'event'|'semantic',sourceId:string,provider:Embedder,signal?:AbortSignal,admitted?:Authority):Promise<{state:string;claimed:boolean}>{
  if(!['event','semantic'].includes(kind)||!validScope({...scope,workspaceId:sourceId})){throw new DecisionError('invalid');}validateModel(provider);
  signal?.throwIfAborted();try{
    const {claim,actor}=await scopedTransaction(sql,identity,scope,'proposal:write',async (tx,authority)=>{
      await verifyDeviceRead(tx,identity,scope);
      signal?.throwIfAborted();
      const [row]=await tx`SELECT allura.claim_index(${scope.groupId},${scope.workspaceId}::uuid,${kind},${sourceId}::uuid,${provider.identity.indexVersion}) AS claim`;
      return {actor:admitted??authority,claim:row.claim as {state:string;leaseId?:string;content?:string}};
    },admitted);
    if(claim.state!=='claimed'){return {state:claim.state,claimed:false};}
    let vector:number[]=[];let success=false;
    try{vector=await boundedIndexWork(workSignal=>provider.embed(claim.content!,workSignal),signal);validateVector(vector);success=true;}catch{success=false;}
    return await scopedTransaction(sql,identity,scope,'proposal:write',async tx=>{
      await verifyDeviceRead(tx,identity,scope);
      const [row]=await tx`SELECT allura.finish_index(${scope.groupId},${scope.workspaceId}::uuid,${kind},${sourceId}::uuid,${claim.leaseId!}::uuid,${vector}::jsonb,${success},${provider.identity.indexVersion}) AS state`;return {state:row.state as string,claimed:true};
    },actor);
  }catch(error){
    if(error instanceof AuthorityError||error instanceof DecisionError){throw error;}
    const message=error instanceof Error?error.message:'';
    if(message==='invalid'||message==='conflict'||message==='forbidden'||message==='not_found'){throw new DecisionError(message);}
    const failure=new DecisionError('unknown');failure.cause=error;throw failure;
  }
}
