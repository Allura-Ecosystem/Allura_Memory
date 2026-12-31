import {DashboardError} from './dashboard-transport.ts';
import {evidenceReference,validPrincipalId,validWorkspaceName} from './dashboard-contract.ts';
import {type Scope} from './authority.ts';
export type DashboardRow=Record<string,unknown>;
export type DashboardSession={scope:Scope;workspaceName?:string;kind:'human';principalId:string;role:string;actions:string[];observedAt:string};
const object=(v:unknown):DashboardRow=>{if(!v||typeof v!=='object'||Array.isArray(v)){throw new DashboardError('unknown');}return v as DashboardRow;};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function readDashboardContext(value:unknown,scope:Scope):DashboardSession{
 const v=object(value),s=object(v.scope);
 if(Object.keys(v).some(key=>!['scope','workspaceName','kind','principalId','role','actions','observedAt'].includes(key))||
    Object.keys(s).length!==2||(Object.hasOwn(v,'workspaceName')&&!validWorkspaceName(v.workspaceName))){throw new DashboardError('unknown');}
 if(s.groupId!==scope.groupId||s.workspaceId!==scope.workspaceId||v.kind!=='human'||typeof v.principalId!=='string'||!uuid.test(v.principalId)||typeof v.role!=='string'||!['viewer','curator','workspace_admin'].includes(v.role)||!Array.isArray(v.actions)||new Set(v.actions).size!==v.actions.length||v.actions.length>16||!v.actions.every(a=>typeof a==='string'&&/^[a-z]+(?::[a-z]+){1,2}$/.test(a))||!v.actions.includes('memory:read')||typeof v.observedAt!=='string'||!Number.isFinite(Date.parse(v.observedAt))){throw new DashboardError('unknown');}
 return structuredClone(v) as DashboardSession;
}
export function sameDashboardAccess(expected:DashboardSession,current:DashboardSession):boolean{
 return current.scope.groupId===expected.scope.groupId&&current.scope.workspaceId===expected.scope.workspaceId&&
  current.workspaceName===expected.workspaceName&&current.kind===expected.kind&&current.principalId===expected.principalId&&current.role===expected.role&&
  current.actions.length===expected.actions.length&&expected.actions.every(action=>current.actions.includes(action));
}
export function readDashboardSource(value:unknown,session:DashboardSession,reference:string){
 const row=object(value),eventId=evidenceReference(reference,session.scope);
 const access=session.actions.includes('evidence:read')?'workspace':'limited';
 if(!eventId||!session.actions.includes('memory:read')||!session.actions.includes('proposal:write')||!session.actions.includes('review:read')||
    Object.keys(row).length!==5||row.reference!==reference||row.principalId!==session.principalId||row.access!==access||
    typeof row.preview!=='string'||!row.preview.trim()||Array.from(row.preview).length>256||typeof row.truncated!=='boolean'){
  throw new DashboardError('unknown');
 }
 return {eventId,preview:row.preview,truncated:row.truncated};
}
function eventSet(value:unknown):value is string[]{
 return Array.isArray(value)&&value.length>0&&value.length<=32&&new Set(value).size===value.length&&value.every(validPrincipalId);
}
export function readSubmissionCheck(value:unknown,session:DashboardSession){
 const row=object(value),scope=object(row.scope);
 if(Object.keys(row).length!==4||Object.keys(scope).length!==2||scope.groupId!==session.scope.groupId||
    scope.workspaceId!==session.scope.workspaceId||row.principalId!==session.principalId||
    !session.actions.includes('review:read')||!session.actions.includes('proposal:write')||
    !Array.isArray(row.matches)||row.matches.length>2||typeof row.hasMore!=='boolean'||(row.hasMore&&row.matches.length!==2)){
  throw new DashboardError('unknown');
 }
 const matches=row.matches.map((value:unknown)=>{
  const item=object(value);
  if(Object.keys(item).length!==4||!validPrincipalId(item.id)||item.version!==1||!Number.isSafeInteger(item.currentVersion)||
     Number(item.currentVersion)<1||typeof item.state!=='string'||!['pending','needs_evidence','approved','rejected'].includes(item.state)){
   throw new DashboardError('unknown');
  }
  return {id:item.id,currentVersion:Number(item.currentVersion),state:item.state};
 });
 if(new Set(matches.map(item=>item.id)).size!==matches.length){throw new DashboardError('unknown');}
 return {matches,hasMore:row.hasMore};
}
export function proposalSources(proposal:DashboardRow,requestedId:unknown):string[]{
 if(!validPrincipalId(requestedId)||proposal.id!==requestedId||!validPrincipalId(proposal.requesterId)||!validPrincipalId(proposal.producerId)||
    !Number.isSafeInteger(proposal.version)||Number(proposal.version)<1||!Number.isSafeInteger(proposal.currentVersion)||
    !eventSet(proposal.evidenceIds)||typeof proposal.summary!=='string'){throw new DashboardError('unknown');}
 return proposal.evidenceIds;
}
// Presentation only. The server independently checks the exact proposal and
// current grants, including authorship and restoration-specific restrictions.
export function decisionBarrier(session:DashboardSession,proposal:DashboardRow,evidence:DashboardRow[],decision:string):string|null{
 const principal=session.principalId;
 if(!['pending','needs_evidence'].includes(String(proposal.state))||proposal.version!==proposal.currentVersion){
  return 'This version is no longer awaiting a decision. Refresh the queue.';
 }
 if(principal===proposal.requesterId||principal===proposal.producerId){
  return 'You requested or produced this proposal. A different eligible reviewer must decide.';
 }
 const ids=proposal.evidenceIds;
 if(!eventSet(ids)||ids.length!==evidence.length||evidence.some((item,index)=>item.id!==ids[index]||!validPrincipalId(item.actorId))){
  return 'Verify all linked sources before deciding.';
 }
 if(evidence.some(item=>item.actorId===principal)){return 'You contributed evidence. A different eligible reviewer must decide.';}
 if(!session.actions.includes('review:approve')||!session.actions.includes('review:read')){
  return 'Independent human approval entitlement is required.';
 }
 if(decision==='approve'&&proposal.correction!==null){
  if(!proposal.correction||typeof proposal.correction!=='object'){return 'Check the exact base before approval.';}
  const base=proposal.correction as DashboardRow,restoring=base.restoration!==null;
  const restoration=base.restoration as DashboardRow|null;
  if(!validPrincipalId(base.baseMemoryId)||base.currentHeadId!==base.baseMemoryId||
     (restoring?base.headLifecycle!=='deprecated'||!restoration||base.headRevision!==restoration.expectedHeadRevision:base.headLifecycle!=='current')){
   return 'The base changed. Approval requires an up-to-date proposal.';
  }
 }
 return null;
}
export function reviewOutcome(path:string,input:DashboardRow,result:DashboardRow,session:DashboardSession):string|null{
 const sameEvents=(events:unknown)=>eventSet(events)&&eventSet(input.evidenceIds)&&
  input.evidenceIds.length===events.length&&input.evidenceIds.every(id=>events.includes(id));
 if(path==='/api/review/submit'){
  if(!validPrincipalId(result.id)||result.version!==1||result.state!=='pending'||result.requesterId!==session.principalId||
    result.producerId!==session.principalId||result.summary!==input.summary||result.assertionKind!==input.assertionKind||
    !sameEvents(result.evidenceIds)){throw new DashboardError('unknown');}
  return `Proposal ${result.id}, version 1, was submitted for independent review. This acknowledgement has no replay key. Check the proposal for its current state.`;
 }
 if(path!=='/api/review/correction'&&path!=='/api/review/decision'){return null;}
 if(result.group_id!==session.scope.groupId||result.workspace_id!==session.scope.workspaceId||!validPrincipalId(result.proposal_id)||
    typeof result.accepted_at!=='string'||!Number.isFinite(Date.parse(result.accepted_at))){throw new DashboardError('unknown');}
 if(path==='/api/review/correction'){
  if(result.version!=='correction-v1'||result.status!=='pending_review'||result.actor_id!==session.principalId||
     result.base_memory_id!==input.baseMemoryId||result.expected_base_version!==input.expectedBaseVersion||result.proposal_version!==1||
     !validPrincipalId(result.submission_receipt_id)||!validPrincipalId(result.evidence_event_id)){throw new DashboardError('unknown');}
  return `Correction ${result.proposal_id}, version 1, was submitted for independent review. Submission did not replace base version ${String(result.expected_base_version)}. Check current knowledge separately.`;
 }
 const outcome=input.decision==='approve'?'approved':input.decision==='reject'?'rejected':'needs_evidence';
 if(result.version!=='decision-v1'||result.outcome!==outcome||result.reviewer_id!==session.principalId||result.decision!==input.decision||
    result.proposal_id!==input.proposalId||result.reviewed_proposal_version!==input.reviewedProposalVersion||result.rationale!==input.rationale||
    !validPrincipalId(result.receipt_id)||!sameEvents(result.evidence_ids)||
    (outcome==='approved'&&(!validPrincipalId(result.semantic_version_id)||!validPrincipalId(result.knowledge_id)))){
  throw new DashboardError('unknown');
 }
 const next=outcome==='approved'?'Approved for this workspace. Check the current version in Company Knowledge.':
  outcome==='rejected'?'Rejected. This decision published no knowledge.':'Evidence requested. The proposer must supply and verify the missing source.';
 return `Proposal ${result.proposal_id}, version ${String(result.reviewed_proposal_version)}, reviewed at ${result.accepted_at}. ${next}`;
}
export function knowledgeQuery(query:string,history:boolean):DashboardRow{
 const normalized=query.trim();if(!normalized||new TextEncoder().encode(normalized).length>2000||normalized.includes('\0')||typeof history!=='boolean'){throw new DashboardError('invalid');}return {query:normalized,status:'approved',limit:20,history};
}
export function dashboardRows(page:string,value:unknown):DashboardRow[]{
 let list:unknown,max=20;if(page==='audit'){list=value;max=100;}else{
  const v=object(value);
  if(page==='devices'){list=v.devices;max=100;if(typeof v.truncated!=='boolean'){throw new DashboardError('unknown');}}
  else if(page==='memories'||page==='overview'||page==='curator'){
   if(Object.hasOwn(v,'results')&&page!=='curator'){list=v.results;if(typeof v.degraded!=='boolean'||!['succeeded','partial','failed'].includes(String(v.outcome))||!Array.isArray(v.paths)||typeof v.candidateTruncated!=='boolean'){throw new DashboardError('unknown');}}
   else{
    list=v.items;if(typeof v.hasMore!=='boolean'){throw new DashboardError('unknown');}
    if(page==='curator'){
     if(v.nextCursor!==undefined&&(!v.hasMore||typeof v.nextCursor!=='string'||!v.nextCursor||v.nextCursor.length>2000)){throw new DashboardError('unknown');}
    }else if(v.nextCursor!==null&&typeof v.nextCursor!=='string'){throw new DashboardError('unknown');}
   }
  }else{return [];}
 }
 if(!Array.isArray(list)||list.length>max){throw new DashboardError('unknown');}return list.map(object);
}
export function dashboardNotice(value:unknown):string{
 const v=value&&!Array.isArray(value)&&typeof value==='object'?value as DashboardRow:{};
 if(v.outcome==='failed'){return 'Unavailable. The service did not complete retrieval; this is not an empty-result assertion.';}
 if(v.degraded===true||v.outcome==='partial'){return 'Degraded service result. Inspect observed paths and readiness; completeness is not assured.';}
 if(v.truncated===true||v.candidateTruncated===true||v.hasMore===true){return 'Fetched a bounded result. Additional records may exist; no total population is inferred.';}
 return 'Fetched from the authorized service. Not a live stream.';
}
