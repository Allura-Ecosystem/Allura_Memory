import {type SQL,type SavepointSQL,type TransactionSQL} from 'bun';
import {VectorDb} from '@ruvector/core';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type Identity} from './authentication.ts';
import {type Scope} from './authority.ts';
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
type SemanticFields={knowledgeId:string;version:number;lifecycle:IndexHit['lifecycle']};
type Candidate={id:string;content:string;metadata:SemanticFields;lexical:number;rank:number};
type VectorRow={id:string;content:string;created_at:Date;metadata:Record<string,unknown>;embedding:number[]};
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
    const literal=literalQuery.trim().toLowerCase(),exact=new Set(literal?rows.filter(row=>row.content?.toLowerCase().includes(literal)).map(row=>row.id):[]);
    return (await db.search({vector:Float32Array.from(query),k:Math.min(entries.length,limit)})).map(row=>({id:row.id,score:Math.max(0,Math.min(1,1-row.score))})).filter(row=>row.score>=VECTOR_RETRIEVAL_POLICY.minimumSimilarity||exact.has(row.id));
  }finally{await rm(directory,{recursive:true,force:true});}
}
// PostgreSQL compares all eligible vectors. Bound both the amount transferred
// and the native index to the requested rank depth, under one work deadline.
export async function rankedVectors(tx:SavepointSQL,scope:Scope,provider:Embedder,query:string,
  history:boolean,events:boolean,depth:number,signal?:AbortSignal){
  return boundedIndexWork(async workSignal=>{
    const vector=await provider.embed(query,workSignal);
    workSignal.throwIfAborted();
    validateVector(vector);
    const pending=tx`SELECT * FROM allura.retrieval_nearest_vectors(
      ${scope.groupId},${scope.workspaceId}::uuid,${provider.identity.indexVersion},${vector}::jsonb,
      ${history},${events},${depth+1})`;
    const cancel=()=>pending.cancel();
    workSignal.addEventListener('abort',cancel,{once:true});
    let rows:VectorRow[];
    try{rows=await pending as VectorRow[];}finally{workSignal.removeEventListener('abort',cancel);}
    workSignal.throwIfAborted();
    const shortlist=rows.slice(0,depth);
    const scores=await nativeSearch(shortlist,vector,depth,query,workSignal);
    const byId=new Map(shortlist.map(row=>[row.id,row]));
    return {hits:scores.map(hit=>({...byId.get(hit.id)!,score:hit.score})),truncated:rows.length>depth};
  },signal);
}
export async function missingVector(tx:SavepointSQL,scope:Scope,provider:Embedder,history:boolean,events:boolean){
  const [coverage]=await tx`SELECT allura.retrieval_missing_vector(
    ${scope.groupId},${scope.workspaceId}::uuid,${provider.identity.indexVersion},${history},${events}) AS missing`;
  return coverage.missing as boolean;
}
// Revalidate only the chosen IDs, through the same restricted RLS tables.
// The lateral point reads stop a broad head/version join from repeatedly
// resolving authority while the gateway's response deadline is running.
export async function visibleSemantic(tx:TransactionSQL,scope:Scope,history:boolean,ids:string[]){
  if(!ids.length){return [];}
  return await tx`SELECT v.id,CASE WHEN h.current_version_id=v.id THEN h.lifecycle ELSE 'superseded' END AS lifecycle
    FROM jsonb_array_elements_text(${ids}::jsonb) AS chosen(id)
    CROSS JOIN LATERAL (
      SELECT id,knowledge_id FROM allura.semantic_versions
      WHERE group_id=${scope.groupId} AND workspace_id=${scope.workspaceId}::uuid AND id=chosen.id::uuid LIMIT 1
    ) v
    CROSS JOIN LATERAL (
      SELECT current_version_id,lifecycle FROM allura.semantic_heads
      WHERE group_id=${scope.groupId} AND workspace_id=${scope.workspaceId}::uuid AND knowledge_id=v.knowledge_id LIMIT 1
    ) h
    WHERE ${history} OR (h.current_version_id=v.id AND h.lifecycle='current')` as {id:string;lifecycle:IndexHit['lifecycle']}[];
}
export async function searchIndex(sql:SQL,identity:Identity,scope:Scope,input:IndexQuery,provider:Embedder,signal?:AbortSignal):Promise<IndexResult>{
  if(!input||Object.keys(input).some(k=>!['query','mode','limit','history'].includes(k))||(input.history!==undefined&&typeof input.history!=='boolean')||typeof input.query!=='string'||!input.query.trim()||Buffer.byteLength(input.query)>2000||input.query.includes('\u0000')||!['vector','text','hybrid'].includes(input.mode)||!Number.isSafeInteger(input.limit)||input.limit<1||input.limit>10){throw new DecisionError('invalid');}
  signal?.throwIfAborted();validateModel(provider);
  return scopedTransaction(sql,identity,scope,'memory:read',async tx=>{
    const history=input.history??false,depth=Math.max(input.limit,20);
    const result:IndexResult={results:[],attempted:[],used:[],degraded:false,reason:null,candidateTruncated:false,vectorPolicy:VECTOR_RETRIEVAL_POLICY};
    const byId=new Map<string,{content:string;metadata:SemanticFields}>();
    let vectors:{id:string;score:number}[]=[];
    if(input.mode!=='text'){
      result.attempted.push('vector');
      try{
        const ranked=await tx.savepoint(async save=>{
          const scored=await rankedVectors(save,scope,provider,input.query,history,false,depth,signal);
          const incomplete=await missingVector(save,scope,provider,history,false);
          return {...scored,incomplete};
        });
        vectors=ranked.hits;
        for(const row of ranked.hits){byId.set(row.id,{content:row.content,metadata:row.metadata as SemanticFields});}
        result.candidateTruncated=ranked.truncated;
        result.used.push('vector');
        if(ranked.incomplete){result.degraded=true;result.reason='index_incomplete';}
      }catch{result.degraded=true;result.reason='vector_unavailable';}
    }
    signal?.throwIfAborted();
    const useText=input.mode!=='vector'||result.degraded;
    let lexical:Candidate[]=[];
    if(useText){
      result.attempted.push('text');result.used.push('text');
      // Include the actual lexical ranks of vector hits outside the top depth
      // so reciprocal rank fusion retains their contributions.
      // In vector fallback, native hits keep their cosine score. Reserve enough
      // lexical-only rows even when all native hits precede them lexically.
      const lexicalDepth=input.mode==='vector'?depth+vectors.length:depth;
      const ranked=await tx`WITH matched AS (
        SELECT id,knowledge_id,version,lifecycle,content,ts_rank_cd(to_tsvector('english',content),plainto_tsquery('english',${input.query})) AS lexical
        FROM allura.memory_projection WHERE group_id=${scope.groupId} AND workspace_id=${scope.workspaceId}::uuid
          AND (${history} OR lifecycle='current') AND to_tsvector('english',content) @@ plainto_tsquery('english',${input.query})
      ), ordered AS (
        SELECT *,row_number() OVER (ORDER BY lexical DESC,id)::int AS rank FROM matched WHERE lexical>0
      )
      SELECT id,content,lexical,rank,jsonb_build_object('knowledgeId',knowledge_id,'version',version,'lifecycle',lifecycle) AS metadata
        FROM ordered WHERE rank<=${lexicalDepth+1} OR id IN (SELECT value::uuid FROM jsonb_array_elements_text(${vectors.map(row=>row.id)}::jsonb))
        ORDER BY rank` as Candidate[];
      result.candidateTruncated ||= ranked.some(row=>row.rank>lexicalDepth);
      lexical=ranked.filter(row=>row.rank<=lexicalDepth||byId.has(row.id));
      for(const row of lexical){byId.set(row.id,row);}
    }
    const scores=new Map<string,{score:number;kind:IndexHit['scoreKind']}>();
    if(input.mode==='hybrid'&&result.used.includes('vector')){
      for(const [rank,row] of vectors.entries()){scores.set(row.id,{score:1/(60+rank+1),kind:'reciprocal_rank_fusion'});}
      for(const row of lexical){scores.set(row.id,{score:(scores.get(row.id)?.score??0)+1/(60+row.rank),kind:'reciprocal_rank_fusion'});}
    }else{
      for(const row of vectors){scores.set(row.id,{score:row.score,kind:'cosine_similarity'});}
      if(useText){for(const row of lexical){if(!scores.has(row.id)){scores.set(row.id,{score:row.lexical,kind:'lexical_rank'});}}}
    }
    result.results=[...scores.entries()].sort((a,b)=>b[1].score-a[1].score||a[0].localeCompare(b[0])).slice(0,input.limit).map(([id,value])=>{
      const row=byId.get(id)!;return {id,knowledgeId:row.metadata.knowledgeId,version:row.metadata.version,lifecycle:row.metadata.lifecycle,content:row.content.slice(0,1000),contentTruncated:row.content.length>1000,score:value.score,scoreKind:value.kind};
    });
    const stillCurrent=await visibleSemantic(tx,scope,history,result.results.map(row=>row.id));
    const visible=new Map(stillCurrent.map(row=>[row.id,row.lifecycle]));result.results=result.results.filter(row=>visible.has(row.id)).map(row=>({...row,lifecycle:visible.get(row.id)!}));
    await auditRead(tx,scope,'search',result.results.length,input.history??false,result.degraded?'partial':'succeeded',result.degraded?'fallback':null);
    // scopedTransaction also re-resolves authority after asynchronous work.
    return result;
  });
}
