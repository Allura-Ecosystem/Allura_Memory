import {type SQL} from 'bun';
import {VectorDb} from '@ruvector/core';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type Identity} from './authentication.ts';
import {AuthorityError,type Scope} from './authority.ts';
import {scopedTransaction} from './persistence.ts';
import {DecisionError} from './decisions.ts';
import {EMBEDDING,type Embedder,validateVector,boundedIndexWork} from './embedding.ts';
import {validateModel} from './indexing.ts';
import {auditRead} from './retrieval.ts';
// Measured local conformance policy, not confidence or general relevance.
export const VECTOR_RETRIEVAL_POLICY=Object.freeze({version:'cosine-floor-v1',minimumSimilarity:0.5,literalMatchException:true});
export type IndexQuery={query:string;mode:'vector'|'text'|'hybrid';limit:number;history?:boolean};
export type IndexHit={id:string;knowledgeId:string;version:number;lifecycle:'current'|'superseded'|'deprecated';content:string;contentTruncated:boolean;score:number;scoreKind:'cosine_similarity'|'lexical_rank'|'reciprocal_rank_fusion'};
export type IndexResult={results:IndexHit[];attempted:string[];used:string[];degraded:boolean;reason:'vector_unavailable'|'index_incomplete'|null;candidateTruncated:boolean;vectorPolicy:typeof VECTOR_RETRIEVAL_POLICY};
type Candidate={id:string;knowledge_id:string;version:number;lifecycle:IndexHit['lifecycle'];content:string};
type VectorCandidate=Candidate & {created_at:Date;embedding:number[]|null;missing:boolean};
type LexicalCandidate=Candidate & {lexical:number};
const nativeWindow=256;

// The eligible CTE must already enforce RLS, scope, lifecycle and model identity.
// Compare every eligible vector before the bounded native snapshot. The query norm
// is constant, so only the document norm affects the order. RuVector still owns
// returned scores, the similarity floor and the literal-match exception.
export function semanticVectorWindow(sql:SQL,vector:number[]){
  return sql`SELECT e.*,bool_or(e.embedding IS NULL) OVER () AS missing
    FROM eligible e
    ORDER BY (SELECT sum(d::float8*q::float8)/nullif(sqrt(sum(d::float8*d::float8)),0)
      FROM unnest(e.embedding,ARRAY(SELECT value::real FROM jsonb_array_elements_text(${vector}::jsonb))) AS components(d,q))
      DESC NULLS LAST,e.id LIMIT ${nativeWindow+1}`;
}

export async function rankedVectors<E extends {id:string;content:string;embedding:number[]}>(
  sql:SQL,scope:Scope,history:boolean,query:string,provider:Embedder,limit:number,events:readonly E[],signal?:AbortSignal
){
  let pending:Promise<VectorCandidate[]>|undefined;
  try{
    return await boundedIndexWork(async workSignal=>{
      const vector=await provider.embed(query,workSignal);
      workSignal.throwIfAborted();validateVector(vector);
      const request=sql<VectorCandidate[]>`WITH eligible AS (
        SELECT p.id,p.knowledge_id,p.version,p.lifecycle,p.content,p.created_at,v.embedding
        FROM allura.memory_projection p LEFT JOIN allura.source_vectors v
          ON v.group_id=p.group_id AND v.workspace_id=p.workspace_id AND v.source_kind='semantic' AND v.source_id=p.id
          AND v.model_id=${provider.identity.model} AND v.model_revision=${provider.identity.revision}
          AND v.dimensions=${provider.identity.dimensions} AND v.index_version=${provider.identity.indexVersion}
        WHERE p.group_id=${scope.groupId} AND p.workspace_id=${scope.workspaceId}::uuid AND (${history} OR p.lifecycle='current')
      ) ${semanticVectorWindow(sql,vector)}`;
      const cancel=()=>{request.cancel();};
      workSignal.addEventListener('abort',cancel,{once:true});
      let selected:VectorCandidate[];
      try{pending=Promise.resolve(request);selected=await pending;}
      finally{workSignal.removeEventListener('abort',cancel);pending=undefined;}
      workSignal.throwIfAborted();
      const semantics=selected.slice(0,nativeWindow);
      // Source IDs can coincide between semantic and event
      // tables. Keep scores and literal exceptions bound to the indexed row.
      const indexed=new Map<string,{kind:'semantic';row:VectorCandidate}|{kind:'evidence';row:E}>();
      for(const row of semantics){if(row.embedding!==null){indexed.set('semantic:'+row.id,{kind:'semantic',row});}}
      for(const row of events){indexed.set('evidence:'+row.id,{kind:'evidence',row});}
      const vectors=Array.from(indexed,([id,{row}])=>({id,content:row.content,embedding:row.embedding}));
      const native=vectors.length?await nativeSearch(vectors,vector,limit,query,workSignal):[];
      const hits=native.map(hit=>{
        const source=indexed.get(hit.id)!;
        return {...source,id:source.row.id,score:hit.score};
      });
      return {semantics,hits,used:vectors.length>0,missing:selected[0]?.missing??false,truncated:selected.length>nativeWindow};
    },signal);
  }finally{
    // A deadline can win the race with SQL cancellation. Settle any outstanding
    // statement before the caller releases or rolls back the savepoint.
    await pending?.catch(()=>undefined);
  }
}
export async function nativeSearch(rows:readonly {id:string;embedding:number[]|null;content?:string}[],query:number[],limit:number,literalQuery='',signal?:AbortSignal):Promise<{id:string;score:number}[]>{
  signal?.throwIfAborted();
  const directory=await mkdtemp(join(tmpdir(),'allura-scoped-vector-'));
  try{
    signal?.throwIfAborted();
    const db=new VectorDb({dimensions:EMBEDDING.dimensions,distanceMetric:'Cosine',storagePath:join(directory,'index.db')});
    const entries=rows.filter(row=>row.embedding!==null).map(row=>{validateVector(row.embedding!);return {id:row.id,vector:Float32Array.from(row.embedding!)};});
    if(!entries.length){return [];}
    await db.insertBatch(entries);
    signal?.throwIfAborted();
    const literal=literalQuery.trim().toLowerCase(),exact=new Set(literal?rows.filter(row=>row.embedding!==null&&row.content?.toLowerCase().includes(literal)).map(row=>row.id):[]);
    return (await db.search({vector:Float32Array.from(query),k:Math.min(entries.length,limit)})).map(row=>({id:row.id,score:Math.max(0,Math.min(1,1-row.score))})).filter(row=>row.score>=VECTOR_RETRIEVAL_POLICY.minimumSimilarity||exact.has(row.id));
  }finally{await rm(directory,{recursive:true,force:true});}
}
export async function searchIndex(sql:SQL,identity:Identity,scope:Scope,input:IndexQuery,provider:Embedder,signal?:AbortSignal):Promise<IndexResult>{
  if(!input||Object.keys(input).some(k=>!['query','mode','limit','history'].includes(k))||(input.history!==undefined&&typeof input.history!=='boolean')||typeof input.query!=='string'||!input.query.trim()||Buffer.byteLength(input.query)>2000||input.query.includes('\u0000')||!['vector','text','hybrid'].includes(input.mode)||!Number.isSafeInteger(input.limit)||input.limit<1||input.limit>10){throw new DecisionError('invalid');}
  signal?.throwIfAborted();validateModel(provider);
  return scopedTransaction(sql,identity,scope,'memory:read',async tx=>{
    const result:IndexResult={results:[],attempted:[],used:[],degraded:false,reason:null,candidateTruncated:false,vectorPolicy:VECTOR_RETRIEVAL_POLICY};
    const byId=new Map<string,Candidate>();
    let vectors:{id:string;score:number}[]=[],lexical:LexicalCandidate[]=[];
    if(input.mode!=='text'){
      result.attempted.push('vector');
      try{
        const ranked=await tx.savepoint(save=>rankedVectors(save,scope,input.history??false,input.query,provider,Math.max(input.limit,20),[],signal));
        for(const row of ranked.semantics){byId.set(row.id,row);}
        vectors=ranked.hits;if(ranked.used){result.used.push('vector');}result.candidateTruncated=ranked.truncated;
        if(ranked.missing){result.degraded=true;result.reason='index_incomplete';}
      }catch(error){
        if(error instanceof AuthorityError||(error instanceof Error&&error.message==='forbidden')){throw new AuthorityError('forbidden');}
        result.degraded=true;result.reason='vector_unavailable';
      }
    }
    signal?.throwIfAborted();const useText=input.mode!=='vector'||result.degraded;
    if(useText){
      result.attempted.push('text');
      const selected=await tx<LexicalCandidate[]>`SELECT id,knowledge_id,version,lifecycle,content,
        ts_rank_cd(to_tsvector('english',content),plainto_tsquery('english',${input.query})) AS lexical
        FROM allura.memory_projection WHERE group_id=${scope.groupId} AND workspace_id=${scope.workspaceId}::uuid
          AND (${input.history??false} OR lifecycle='current')
        ORDER BY lexical DESC,id LIMIT ${nativeWindow+1}`;
      result.candidateTruncated ||= selected.length>nativeWindow;
      lexical=selected.slice(0,nativeWindow).filter(row=>row.lexical>0);
      for(const row of lexical){byId.set(row.id,row);}
      result.used.push('text');
    }
    const scores=new Map<string,{score:number;kind:IndexHit['scoreKind']}>();
    if(input.mode==='hybrid'&&result.used.includes('vector')){
      for(const [rank,row] of vectors.entries()){scores.set(row.id,{score:1/(60+rank+1),kind:'reciprocal_rank_fusion'});}
      for(const [rank,row] of lexical.entries()){scores.set(row.id,{score:(scores.get(row.id)?.score??0)+1/(60+rank+1),kind:'reciprocal_rank_fusion'});}
    }else{
      for(const row of vectors){scores.set(row.id,{score:row.score,kind:'cosine_similarity'});}
      if(useText){for(const row of lexical){if(!scores.has(row.id)){scores.set(row.id,{score:row.lexical,kind:'lexical_rank'});}}}
    }
    result.results=[...scores.entries()].sort((a,b)=>b[1].score-a[1].score||a[0].localeCompare(b[0])).slice(0,input.limit).map(([id,value])=>{
      const row=byId.get(id)!;return {id,knowledgeId:row.knowledge_id,version:row.version,lifecycle:row.lifecycle,content:row.content.slice(0,1000),contentTruncated:row.content.length>1000,score:value.score,scoreKind:value.kind};
    });
    const stillCurrent=await tx`SELECT v.id,CASE WHEN h.current_version_id=v.id THEN h.lifecycle ELSE 'superseded' END AS lifecycle FROM allura.semantic_versions v JOIN allura.semantic_heads h ON h.group_id=v.group_id AND h.workspace_id=v.workspace_id AND h.knowledge_id=v.knowledge_id WHERE v.group_id=${scope.groupId} AND v.workspace_id=${scope.workspaceId}::uuid AND (${input.history??false} OR(h.current_version_id=v.id AND h.lifecycle='current')) AND v.id IN (SELECT value::uuid FROM jsonb_array_elements_text(${result.results.map(x=>x.id)}::jsonb))` as {id:string;lifecycle:IndexHit['lifecycle']}[];
    const visible=new Map(stillCurrent.map(row=>[row.id,row.lifecycle]));result.results=result.results.filter(row=>visible.has(row.id)).map(row=>({...row,lifecycle:visible.get(row.id)!}));
    await auditRead(tx,scope,'search',result.results.length,input.history??false,result.degraded?'partial':'succeeded',result.degraded?'fallback':null);
    // scopedTransaction also re-resolves authority after asynchronous work.
    return result;
  });
}
