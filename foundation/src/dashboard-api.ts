import {type SQL} from 'bun';
import {actions,allowedRoleAction,AuthorityError,resolveAuthority} from './authority.ts';
import {DatabaseStore,scopedTransaction} from './persistence.ts';
import {type Route} from './gateway.ts';
import {DecisionError} from './decisions.ts';
import {createListCursor} from './retrieval.ts';
import {DASHBOARD_EXPECTED_PRINCIPAL,dashboardRoute,evidenceReference} from './dashboard-contract.ts';

// Admission runs after authentication and grant resolution, before reading the
// request body. Fetch metadata can require a guard, never confer authority.
// Non-browser API callers can opt in without changing their payloads.
export function bindDashboardPrincipal(route:Route):Route{
 const kind=dashboardRoute(route.path);
 if(route.identity!=='human'||(!kind&&route.path!=='/api/projection/delivery')){return route;}
 return {...route,admission:async context=>{
  const headers=context.request.headers,expected=headers.get(DASHBOARD_EXPECTED_PRINCIPAL);
  const browserCommand=kind==='command'&&headers.get('Sec-Fetch-Dest')==='empty';
  if((browserCommand||expected!==null)&&expected!==context.authority.principalId){
   throw new AuthorityError('forbidden');
  }
  await route.admission?.(context);
 }};
}
export function createDashboardRoutes(sql:SQL,cursorKey?:Uint8Array):Route[]{
 // Core supplies its cursor key. The embedded app preview requests one page only.
 const pages=cursorKey?createListCursor(cursorKey):null;
 return [
 // A member can request access before a content grant exists. Reveal only
 // this member's own ID so confirmation can be bound to that same principal.
 {path:'/api/access/identity',method:'GET',identity:'human',action:'tenant:member',handle:async c=>({principalId:c.authority.principalId})},
 {path:'/api/dashboard/context',method:'GET',identity:'human',action:'memory:read',handle:async c=>scopedTransaction(sql,c.identity,c.scope,'memory:read',async tx=>{
  const row=await new DatabaseStore(tx).resolve(c.identity,c.scope);if(!row||row.kind!=='human'){throw new AuthorityError('forbidden');}
  const [clock]=await tx`SELECT clock_timestamp() AS now`;
  return {scope:c.scope,principalId:row.principalId,kind:'human',role:row.role,actions:actions.filter(action=>allowedRoleAction(row.role,row.reviewApprove,'human',action)),observedAt:(clock.now as Date).toISOString()};
 })},
 // Check one explicit capture, never enumerate events or return their raw metadata.
 {path:'/api/dashboard/source',method:'POST',identity:'human',action:'proposal:write',
  admission:async c=>{
   if(c.request.headers.get(DASHBOARD_EXPECTED_PRINCIPAL)!==c.authority.principalId){throw new AuthorityError('forbidden');}
  },
  // A read has no uncertain commit. Preserve denial through disclosure so
  // the transport clears the old session even after a successful lookup.
  disclosure:async c=>{
   const current=await resolveAuthority(c.identity,c.scope,'proposal:write',new DatabaseStore(sql));
   if(current.principalId!==c.authority.principalId||current.principalId!==c.request.headers.get(DASHBOARD_EXPECTED_PRINCIPAL)){
    throw new AuthorityError('forbidden');
   }
  },
  parseBody:text=>{
   if(text.length>256){throw new DecisionError('invalid');}
   const body=JSON.parse(text);
   // The dashboard uses compact JSON. Reject duplicate or aliased keys.
   if(JSON.stringify(body)!==text){throw new DecisionError('invalid');}
   return body;
  },
  additionalActions:body=>body?.access==='workspace'?['memory:read','review:read','evidence:read']:['memory:read','review:read'],
  handle:async c=>{
   const {reference,access}=c.body!,eventId=evidenceReference(reference,c.scope);
   if(!eventId||Object.keys(c.body!).length!==2||(access!=='workspace'&&access!=='limited')){throw new DecisionError('invalid');}
   const {groupId,workspaceId}=c.scope,principalId=c.authority.principalId;
   return scopedTransaction(sql,c.identity,c.scope,'proposal:write',async tx=>{
    // Never let a broad read run under the limited request's disclosure checks.
    const [check]=await tx`SELECT current_setting('allura.principal') AS actor,
      allura.additional_action(${groupId},${workspaceId}::uuid,'memory:read') AS memory,
      allura.additional_action(${groupId},${workspaceId}::uuid,'review:read') AS review,
      allura.additional_action(${groupId},${workspaceId}::uuid,'evidence:read') AS evidence`;
    if(check?.actor!==principalId||check.memory!==true||check.review!==true||check.evidence!==(access==='workspace')){
     throw new AuthorityError('forbidden');
    }
    const [source]=await tx`WITH eligible AS MATERIALIZED (
      SELECT allura.proposal_source(${groupId},${workspaceId}::uuid,${eventId}::uuid) AS item
    ) SELECT item->'payload'->>'content' AS content
      FROM eligible WHERE jsonb_typeof(item->'payload'->'content')='string'`;
    if(typeof source?.content!=='string'||!source.content.trim()){throw new DecisionError('not_found');}
    const preview=Array.from(source.content.trimStart()).slice(0,256).join('');
    return {reference,principalId,access,preview,truncated:preview!==source.content};
   });
  }},
 {path:'/api/dashboard/proposals',method:'POST',identity:'human',action:'review:read',handle:async c=>{
  const body=c.body!,limit=body.limit??20,cursor=body.cursor;
  if(Object.keys(body).some(k=>k!=='limit'&&k!=='cursor')||typeof limit!=='number'||!Number.isSafeInteger(limit)||limit<1||limit>20||
     (cursor!==undefined&&(!pages||typeof cursor!=='string'))){throw new DecisionError('invalid');}
  return scopedTransaction(sql,c.identity,c.scope,'review:read',async tx=>{
   const binding=JSON.stringify(['dashboard-proposals-v1',c.scope.groupId,c.scope.workspaceId,c.authority.principalId,limit]);
   const after=cursor===undefined?null:pages!.decode(cursor,binding,c.scope);
   const rows=await tx`SELECT s.id,s.current_version AS version,s.state,v.requester_id AS "requesterId",v.producer_id AS "producerId",
     left(v.summary,256) AS summary,length(v.summary)>256 AS "summaryTruncated"
     FROM allura.proposal_state s JOIN allura.proposal_versions v ON v.group_id=s.group_id AND v.workspace_id=s.workspace_id
       AND v.proposal_id=s.id AND v.version=s.current_version
     WHERE s.group_id=${c.scope.groupId} AND s.workspace_id=${c.scope.workspaceId}::uuid AND s.state IN('pending','needs_evidence')
       AND (${after}::uuid IS NULL OR s.id>${after}::uuid)
     ORDER BY s.id LIMIT ${limit+1}`;
   const items=rows.slice(0,limit),hasMore=rows.length>limit;
   return {items,hasMore,...(pages&&hasMore?{nextCursor:pages.encode(binding,items.at(-1).id)}:{})};
  });
 }},
];}
