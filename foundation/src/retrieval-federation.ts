import {type SQL,type SavepointSQL} from 'bun';
import {type Identity} from './authentication.ts';
import {type Scope,AuthorityError} from './authority.ts';
import {scopedTransaction} from './persistence.ts';
import {DecisionError} from './decisions.ts';
import {type Embedder} from './embedding.ts';
import {validateModel} from './indexing.ts';
import {rankedVectors,VECTOR_RETRIEVAL_POLICY} from './retrieval-index.ts';
import {normalizeAllLimit,mergeCandidates,type RetrievalCandidate} from './retrieval-policy.ts';
import {auditRead} from './retrieval.ts';
export type FederatedQuery={query:string;status:'approved'|'all';limit?:number;min_score?:number;history?:boolean};
export type FederatedHit={id:string;kind:'semantic'|'evidence';approval:'approved'|'unapproved';content:string;contentTruncated:boolean;score:number;scoreKind:string;confidence:number|null;createdAt:string;knowledgeId?:string;version?:number;lifecycle?:string};
export type FederatedResult={results:FederatedHit[];outcome:'succeeded'|'partial'|'failed';degraded:boolean;paths:{path:'semantic'|'vector'|'events';state:'succeeded'|'failed'|'skipped'}[];storesAttempted:string[];storesUsed:string[];candidateTruncated:boolean;confidenceFilter:'known_only'|null;vectorPolicy:typeof VECTOR_RETRIEVAL_POLICY};
type Row={id:string;content:string;created_at:Date;metadata:Record<string,unknown>;embedding?:number[];lexical?:number};
const candidate=(row:Row,source:RetrievalCandidate['source'],score:number,scoreKind:string):RetrievalCandidate=>({id:row.id,content:row.content,source,score,scoreKind,confidence:null,createdAt:row.created_at.toISOString(),metadata:row.metadata});
export async function searchFederated(sql:SQL,identity:Identity,scope:Scope,input:FederatedQuery,provider:Embedder,signal?:AbortSignal):Promise<FederatedResult>{
 if(!input||Array.isArray(input)||Object.keys(input).some(k=>!['query','status','limit','min_score','history'].includes(k))||typeof input.query!=='string'||Buffer.byteLength(input.query)>2000||/\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(input.query)||!['approved','all'].includes(input.status)||(input.history!==undefined&&typeof input.history!=='boolean')||(input.min_score!==undefined&&(typeof input.min_score!=='number'||!Number.isFinite(input.min_score)||input.min_score<0||input.min_score>1))){throw new DecisionError('invalid');}
 signal?.throwIfAborted();const limit=normalizeAllLimit(input.limit),query=input.query.trim(),history=input.history??false,all=input.status==='all';validateModel(provider);
 return scopedTransaction(sql,identity,scope,'memory:read',async tx=>{
  const result:FederatedResult={results:[],outcome:'succeeded',degraded:false,paths:[],storesAttempted:['postgres'],storesUsed:[],candidateTruncated:false,confidenceFilter:input.min_score===undefined?null:'known_only',vectorPolicy:VECTOR_RETRIEVAL_POLICY};
  const batches:RetrievalCandidate[][]=[];let indexIncomplete=false,vectorUsed=false;
  const [initial]=await tx`SELECT allura.additional_action(${scope.groupId},${scope.workspaceId}::uuid,'evidence:read') AS evidence`;
  const attempt=async(path:'semantic'|'vector'|'events',work:(save:SavepointSQL)=>Promise<RetrievalCandidate[]>)=>{
   try{
    const values=await tx.savepoint(work);
    if(path==='vector'&&!vectorUsed){result.paths.push({path,state:'skipped'});return;}
    batches.push(values);result.paths.push({path,state:'succeeded'});
    if(!result.storesUsed.includes('postgres')){result.storesUsed.push('postgres');}
    if(path==='vector'){result.storesUsed.push('ruvector');}
   }
   catch(error){if(error instanceof AuthorityError||(error instanceof Error&&error.message==='forbidden')){throw new AuthorityError('forbidden');}result.paths.push({path,state:'failed'});}
  };
  await attempt('semantic',async save=>{
   const rows=await save`SELECT id,content,created_at,jsonb_build_object('kind','semantic','approval','approved','knowledgeId',knowledge_id,'version',version,'lifecycle',lifecycle) AS metadata,ts_rank_cd(to_tsvector('english',content),plainto_tsquery('english',${query})) AS lexical FROM allura.memory_projection
    WHERE group_id=${scope.groupId} AND workspace_id=${scope.workspaceId}::uuid AND (${history} OR lifecycle='current') AND (${query}='' OR strpos(lower(content),lower(${query}))>0 OR to_tsvector('english',content)@@plainto_tsquery('english',${query}))
    ORDER BY allura.retrieval_literal_priority(content,${query}) DESC,lexical DESC,created_at DESC,id LIMIT ${limit+1}` as Row[];
   result.candidateTruncated ||= rows.length>limit;return rows.slice(0,limit).map(row=>candidate(row,'semantic',row.lexical!,'lexical_rank'));
  });
  if(query){result.storesAttempted.push('ruvector');await attempt('vector',async save=>{
   const events=all?await save`SELECT * FROM allura.retrieval_event_vectors(${scope.groupId},${scope.workspaceId}::uuid,257,${provider.identity.indexVersion})` as (Row & {embedding:number[]})[]:[];
   const evidence=events.slice(0,256);
   const ranked=await rankedVectors(save,scope,history,query,provider,limit,evidence,signal);
   indexIncomplete=ranked.missing;vectorUsed=ranked.used;
   result.candidateTruncated ||= ranked.truncated||events.length>256;
   return ranked.hits.map(({kind,row,score})=>{
    if(kind==='evidence'){return candidate(row,'vector',score,'cosine_similarity');}
    return candidate({id:row.id,content:row.content,created_at:row.created_at,metadata:{kind:'semantic',approval:'approved',
      knowledgeId:row.knowledge_id,version:row.version,lifecycle:row.lifecycle}},'vector',score,'cosine_similarity');
   });
  });}else{result.paths.push({path:'vector',state:'skipped'});}
  signal?.throwIfAborted();if(all){await attempt('events',async save=>{const rows=await save`SELECT * FROM allura.retrieval_events(${scope.groupId},${scope.workspaceId}::uuid,${query},${limit+1})` as Row[];result.candidateTruncated ||= rows.length>limit;return rows.slice(0,limit).map(row=>candidate(row,'event',0,'unscored'));});}
  const chosen=mergeCandidates(query,limit,batches,input.min_score),semanticIds=chosen.filter(row=>row.metadata.kind==='semantic').map(row=>row.id),eventIds=chosen.filter(row=>row.metadata.kind==='evidence').map(row=>row.id);
  const current=semanticIds.length?await tx`SELECT v.id,CASE WHEN h.current_version_id=v.id THEN h.lifecycle ELSE 'superseded' END AS lifecycle FROM allura.semantic_versions v JOIN allura.semantic_heads h ON h.group_id=v.group_id AND h.workspace_id=v.workspace_id AND h.knowledge_id=v.knowledge_id WHERE v.group_id=${scope.groupId} AND v.workspace_id=${scope.workspaceId}::uuid AND v.id IN(SELECT value::uuid FROM jsonb_array_elements_text(${semanticIds}::jsonb)) AND (${history} OR(h.current_version_id=v.id AND h.lifecycle='current'))` as {id:string;lifecycle:string}[]:[];
  const raw=eventIds.length?await tx`SELECT * FROM allura.retrieval_visible_events(${scope.groupId},${scope.workspaceId}::uuid,${eventIds}::jsonb)` as {id:string}[]:[];
  if(all&&initial.evidence){const [final]=await tx`SELECT allura.additional_action(${scope.groupId},${scope.workspaceId}::uuid,'evidence:read') AS evidence`;if(!final.evidence){throw new AuthorityError('forbidden');}}
  const semanticVisible=new Map(current.map(row=>[row.id,row.lifecycle])),rawVisible=new Set(raw.map(row=>row.id));
  result.results=chosen.filter(row=>row.metadata.kind==='semantic'?semanticVisible.has(row.id):rawVisible.has(row.id)).map(row=>({id:row.id,kind:row.metadata.kind as 'semantic'|'evidence',approval:row.metadata.approval as 'approved'|'unapproved',content:row.content.slice(0,256),contentTruncated:row.content.length>256,score:row.score,scoreKind:row.scoreKind,confidence:row.confidence,createdAt:row.createdAt,...(row.metadata.kind==='semantic'?{knowledgeId:row.metadata.knowledgeId as string,version:row.metadata.version as number,lifecycle:semanticVisible.get(row.id)!}:{})}));
  const failures=result.paths.filter(path=>path.state==='failed').length,success=result.paths.some(path=>path.state==='succeeded');result.degraded=failures>0||indexIncomplete;result.outcome=result.degraded?(success?'partial':'failed'):'succeeded';
  await auditRead(tx,scope,'search',result.results.length,history,result.outcome,result.degraded?(result.outcome==='failed'?'unavailable':'fallback'):null);return result;
 });
}
