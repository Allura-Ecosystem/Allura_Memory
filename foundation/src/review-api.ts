import { type SQL } from 'bun';
import { type HumanConfig } from './authentication.ts';
import { DecisionError,decideProposal } from './decisions.ts';
import { submitCorrection } from './corrections.ts';
import { submitRestoration } from './restoration.ts';
import { deleteMemory,knowledgeHistory } from './lifecycle.ts';
import { getProposal,getProposalEvidence,submitProposal } from './proposals.ts';
import { DatabaseStore } from './persistence.ts';
import { createGateway,type Route } from './gateway.ts';
import { DASHBOARD_EXPECTED_PRINCIPAL,PROPOSAL_REVISION } from './dashboard-contract.ts';
export function createReviewGateway(sql:SQL,human:HumanConfig,origin:string):(request:Request)=>Promise<Response>{
  const store=new DatabaseStore(sql);
  return createGateway({human,origin,store,machineLookup:d=>store.lookupMachine(d),routes:createReviewRoutes(sql)});
}
export function createReviewRoutes(sql:SQL):Route[]{return [
    {path:'/api/review/submit',method:'POST',identity:'human',action:'proposal:write',
     additionalActions:(_,c)=>c.request.headers.has(PROPOSAL_REVISION)?['memory:read','review:read']:[],
     handle:async({identity,scope,body,authority,request})=>{
      const headers=request.headers,principal=headers.get(DASHBOARD_EXPECTED_PRINCIPAL),revision=headers.get(PROPOSAL_REVISION);
      // A lost header must not silently turn a dashboard submission into
      // a direct API call. Edits retain their existing expectedVersion.
      const guarded=revision!==null||(body?.proposalId===undefined&&(principal!==null||headers.get('Sec-Fetch-Dest')==='empty'));
      return submitProposal(sql,identity,scope,body!,authority,guarded?{principal,revision}:undefined);
     }},
    {path:'/api/review/restoration',method:'POST',identity:'human',action:'proposal:write',handle:async({identity,scope,body,authority})=>JSON.parse(await submitRestoration(sql,identity,scope,body!,authority))},
    {path:'/api/memory/delete',method:'POST',identity:'human',action:'memory:delete',handle:async({identity,scope,body,authority})=>JSON.parse(await deleteMemory(sql,identity,scope,body!,authority))},
    {path:'/api/memory/history',method:'POST',identity:'human',action:'memory:read',handle:async({identity,scope,body,authority})=>{
      if(!body||Object.keys(body).some(k=>!['knowledgeId','limit'].includes(k))||typeof body.knowledgeId!=='string'||(body.limit!==undefined&&typeof body.limit!=='number')){throw new DecisionError('invalid');}
      return knowledgeHistory(sql,identity,scope,body.knowledgeId,body.limit as number|undefined,authority);
    }},
    {path:'/api/review/correction',method:'POST',identity:'human',action:'proposal:write',handle:async({identity,scope,body,authority})=>JSON.parse(await submitCorrection(sql,identity,scope,body!,authority))},
    {path:'/api/review/decision',method:'POST',identity:'human',action:'review:approve',handle:async({identity,scope,body,authority})=>JSON.parse(await decideProposal(sql,identity,scope,body!,authority))},
    {path:'/api/review/proposal',method:'POST',identity:'human',action:'review:read',handle:async({identity,scope,body,authority})=>{
      if(!body||Object.keys(body).some(k=>!['proposalId','version'].includes(k))||typeof body.proposalId!=='string'||(body.version!==undefined&&typeof body.version!=='number')){throw new DecisionError('invalid');}
      return getProposal(sql,identity,scope,body.proposalId,body.version as number|undefined,authority);
    }},
    {path:'/api/review/evidence',method:'POST',identity:'human',action:'review:read',handle:async({identity,scope,body,authority})=>{
      if(!body||Object.keys(body).some(k=>!['proposalId','version','eventId'].includes(k))||typeof body.proposalId!=='string'||typeof body.version!=='number'||typeof body.eventId!=='string'){throw new DecisionError('invalid');}
      return getProposalEvidence(sql,identity,scope,body.proposalId,body.version,body.eventId,authority);
    }},
  ];
}
