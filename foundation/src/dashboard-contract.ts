import {type Action,type Scope} from './authority.ts';
// A stale browser can't act as a different signed-in person. This assertion
// only narrows a server-authenticated request. It never supplies an identity.
export const DASHBOARD_EXPECTED_PRINCIPAL='X-Allura-Expected-Principal';
export const PROPOSAL_REVISION='X-Allura-Proposal-Revision';
export function validProposalRevision(value:unknown):value is string{
 return typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
}
// Labels are displayed next to immutable IDs. Reject hidden direction
// changes, control characters, invalid scalars and invisible line breaks.
export function validWorkspaceName(value:unknown):value is string{
 return typeof value==='string'&&value.length>0&&value.length<=200&&value===value.trim()&&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)&&new TextEncoder().encode(value).length<=200;
}
const commands=new Set([
 '/api/access','/api/apps/configure','/api/devices/command','/api/index/drain','/api/memory/delete',
 '/api/projection/authorize','/api/projection/process','/api/projection/revoke',
 '/api/review/submit','/api/review/correction','/api/review/restoration','/api/review/decision',
]);
const getRoutes=new Set(['/api/access/identity','/api/apps','/api/dashboard/context','/api/health','/api/evidence','/api/projection/configuration']);
const postReads=new Set(['/api/apps/view','/api/dashboard/proposals','/api/dashboard/source','/api/dashboard/submission-check','/api/memory/list','/api/memory/get','/api/memory/search','/api/memory/graph','/api/memory/history','/api/review/proposal','/api/review/evidence','/api/operations']);
export function dashboardRoute(path:string):'command'|'read'|'get'|undefined{
 return commands.has(path)?'command':postReads.has(path)?'read':getRoutes.has(path)?'get':undefined;
}
export function validPrincipalId(value:unknown):value is string{
 return typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}
// This is an explicit selection, never a credential. It must match the open
// workspace before the client sends it and before the server reads an event.
export function evidenceReference(raw:unknown,scope:Scope):string|null{
 if(typeof raw!=='string'||raw.length>192){return null;}
 const parts=raw.split(' ');
 return parts.length===4&&parts[0]==='allura-evidence-v1'&&parts[1]===scope.groupId&&parts[2]===scope.workspaceId&&
  validPrincipalId(parts[3])?parts[3]:null;
}
export function validSubmissionCheck(body:Record<string,unknown>,scope:Scope):boolean{
 const {groupId,workspaceId,summary,assertionKind,evidenceIds}=body;
 return Object.keys(body).length===5&&groupId===scope.groupId&&workspaceId===scope.workspaceId&&
  (assertionKind==='observation'||assertionKind==='inference')&&typeof summary==='string'&&!!summary.trim()&&
  new TextEncoder().encode(summary).length<=12000&&!/\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(summary)&&
  Array.isArray(evidenceIds)&&evidenceIds.length>0&&evidenceIds.length<=32&&new Set(evidenceIds).size===evidenceIds.length&&evidenceIds.every(validPrincipalId);
}
// Navigation hints only: the server resolves current human authority on every request.
export const DASHBOARD_ROUTES=Object.freeze([
 {page:'overview',path:'/dashboard',label:'Home',action:'memory:read'},
 {page:'memories',path:'/dashboard/memories',label:'Company Knowledge',action:'memory:read'},
 {page:'graph',path:'/dashboard/graph',label:'Memory Map',action:'memory:read'},
 {page:'curator',path:'/dashboard/curator',label:'Review changes',action:'review:read'},
 {page:'apps',path:'/dashboard/apps',label:'Apps',action:'memory:read'},
 {page:'governance',path:'/dashboard/governance',label:'Security & Trust',action:'memory:read'},
 {page:'audit',path:'/dashboard/audit',label:'Audit & Operations',action:'audit:read'},
 {page:'settings',path:'/dashboard/settings',label:'Administration',action:'memory:read'},
 {page:'devices',path:'/dashboard/devices',label:'Devices & agents',action:'memory:read'},
 {page:'embeddings',path:'/dashboard/embeddings',label:'Search settings',action:'health:read'},
].map(row=>Object.freeze(row as Readonly<{page:string;path:string;label:string;action:Action}>)));
export const DASHBOARD_LIMITS=Object.freeze({memoryPage:20,graphSemanticNodes:40,graphEvidenceNodes:20,graphDepth:2,targetChars:2048});
export const DASHBOARD_STATES=Object.freeze(['loading','empty','denied','conflict','degraded','unknown','success','unavailable','stale','not_found','invalid'] as const);
export type DashboardState=typeof DASHBOARD_STATES[number];
export function viewOutcome(status:number):DashboardState{
 if(status===200){return 'success';}if(status===401||status===403){return 'denied';}if(status===409){return 'conflict';}if(status===404){return 'not_found';}if(status===429){return 'unavailable';}if(status===400||status===413||status===414){return 'invalid';}return 'unknown';
}
export function parseDashboardLocation(path:string,search:string):Readonly<{page:string;focus?:string;app?:string}>{
 const invalid=():never=>{throw new Error('navigation_invalid');};
 if(typeof path!=='string'||typeof search!=='string'||path.length+search.length>DASHBOARD_LIMITS.targetChars||search.includes('#')){return invalid();}
 if(['/dashboard/apps/bumblebee','/dashboard/apps/memory-review'].includes(path)){if(search){return invalid();}return Object.freeze({page:'apps',app:path.slice('/dashboard/apps/'.length)});}
 const canonical=path==='/dashboard/search'?'/dashboard/memories':path;
 const route=DASHBOARD_ROUTES.find(row=>row.path===canonical);if(!route){return invalid();}
 const params=new URLSearchParams(search);for(const [key] of params){if(key!=='focus'||params.getAll(key).length!==1){return invalid();}}
 const focus=params.get('focus');if(focus!==null&&(!['memories','graph','curator'].includes(route.page)||! /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(focus))){return invalid();}
 return Object.freeze({page:route.page,...(focus===null?{}:{focus})});
}
