import {type SQL} from 'bun';
import {type HumanConfig} from './authentication.ts';
import {createGateway,type Route} from './gateway.ts';
import {DatabaseStore} from './persistence.ts';
import {type Embedder} from './embedding.ts';
import {listOperations,scopedHealth} from './operations.ts';
import {drainIndexBatch,drainLocalDeviceJob} from './indexing.ts';
import {DecisionError} from './decisions.ts';
import {type Scope} from './authority.ts';
export function createOperationsGateway(sql:SQL,human:HumanConfig,origin:string,provider:Embedder):(request:Request)=>Promise<Response>{
 const store=new DatabaseStore(sql);return createGateway({human,origin,store,machineLookup:d=>store.lookupMachine(d),routes:createOperationsRoutes(sql,provider)});
}
export function createOperationsRoutes(sql:SQL,provider:Embedder,projectionConfigured:(scope:Scope)=>boolean=()=>false):Route[]{
 const routes:Route[]=[];
 for(const identity of ['human','machine'] as const){const prefix=identity==='human'?'/api':'/api/agent';routes.push(
  {path:prefix+'/health',method:'GET',identity,action:'health:read',handle:context=>scopedHealth(sql,context.identity,context.scope,provider,context.signal,projectionConfigured(context.scope))},
  {path:prefix+'/operations',method:'POST',identity,action:'audit:read',handle:context=>listOperations(sql,context.identity,context.scope,context.body!)},
 );}
 for(const identity of ['human','machine'] as const){routes.push({path:identity==='human'?'/api/index/drain':'/api/agent/index/drain',method:'POST',identity,action:'proposal:write',additionalActions:()=>identity==='machine'?['memory:read']:[],handle:async context=>{
  if(!context.body||Object.keys(context.body).length!==0){throw new DecisionError('invalid');}
  return {jobs:await drainIndexBatch(sql,context.identity,context.scope,provider,1,context.signal,context.authority)};
 }});}
 // A separate path prevents an older server from silently treating a
 // supervised request as a manual drain using its configured provider.
 routes.push({path:'/api/agent/index/supervised-drain',method:'POST',identity:'machine',action:'proposal:write',additionalActions:()=>['memory:read'],handle:async context=>{
  if(!context.body||Object.keys(context.body).length!==0){throw new DecisionError('invalid');}
  if(context.identity.kind!=='device'||context.request.headers.get('X-Allura-Device-Id')!==context.authority.principalId){throw new DecisionError('forbidden');}
  return drainLocalDeviceJob(sql,context.identity,context.scope,provider,context.signal,context.authority);
 }});
 return routes;
}
