import {useEffect,useRef,useState} from 'react';
import {Confirm} from './controls.tsx';
import {watchSession} from './session-watch.tsx';
import {DashboardTransport,DashboardError} from '../src/dashboard-transport.ts';
import {validPrincipalId} from '../src/dashboard-contract.ts';
import {type Scope} from '../src/authority.ts';
import {type DashboardRow} from '../src/dashboard-view.ts';
import './forms.css';
const commands=[['request','Request workspace access'],['request_status','Read request status'],['cancel_request','Cancel your request'],['accept','Accept invitation'],['decline','Decline invitation'],['invite_status','Read invitation status'],['decide_request','Decide access request'],['invite','Invite member'],['revoke_invite','Revoke invitation'],['grant','Change exact grant revision'],['revoke','Revoke exact grant revision'],['create','Create workspace / nominate administrator'],['accept_creation','Accept workspace creation'],['decline_creation','Decline workspace creation'],['transfer','Nominate administrator transfer'],['recover','Nominate orphan recovery'],['metadata','Read organization metadata'],['remove_member','Remove tenant membership']] as const;
const fields:Record<string,string[]>={request:['role','reason'],request_status:['id'],cancel_request:['id'],accept:['id'],decline:['id'],invite_status:['id'],decide_request:['id','decision','role'],invite:['target','role','reviewApprove','expiresAt'],revoke_invite:['id'],grant:['target','role','reviewApprove','revision'],revoke:['target','revision'],create:['name','target'],accept_creation:['id'],decline_creation:['id'],transfer:['target','expiresAt'],recover:['target','expiresAt'],metadata:[],remove_member:['target']};
const labels:Record<string,string>={id:'Request or invitation UUID',target:'Target principal UUID',role:'Requested role',reason:'Access reason',decision:'Access decision',reviewApprove:'Independent semantic approval entitlement',expiresAt:'Expiry timestamp (ISO 8601)',revision:'Current grant revision',name:'New workspace name'};
async function accessIdentity(client:DashboardTransport){
 const result=await client.request('/api/access/identity') as DashboardRow;
 if(!result||!validPrincipalId(result.principalId)){throw new DashboardError('unknown');}
 return result.principalId;
}
export function AccessPanel({scope,principalId,authorize,onChanged,onLost}:{authorize:()=>Promise<unknown>;scope:Scope|null;principalId:string|undefined;onChanged:()=>void;onLost:()=>void}){
 const groupId=scope?.groupId??'',workspaceId=scope?.workspaceId??'';
 const [actor,setActor]=useState(principalId),[requestId,setRequestId]=useState<string|null>(null);
 const [op,setOp]=useState('request'),[values,setValues]=useState<Record<string,string>>({role:'viewer',decision:'approve',category:'other'}),[reviewApprove,setReviewApprove]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState('No access operation has run.'),[result,setResult]=useState<unknown>(null);const epoch=useRef(0),transport=useRef<DashboardTransport|null>(null);
 useEffect(()=>()=>{epoch.current++;transport.current?.close();},[]);
 // Tenant members may request access even when opening the workspace was denied.
 useEffect(()=>{
  if(actor||!groupId||!workspaceId){return;}
  let client:DashboardTransport;
  try{client=new DashboardTransport(window.location.origin,{groupId,workspaceId},()=>{});}
  catch{setMessage('Enter a valid tenant namespace and workspace UUID.');return;}
  let live=true;
  void accessIdentity(client).then(id=>{if(live){setActor(id);}}).catch(()=>{if(live){setMessage('Could not verify membership. Check the namespace and sign in again.');}});
  return ()=>{live=false;client.close();};
 },[actor,groupId,workspaceId]);
 useEffect(()=>{
  if(actor&&!principalId&&scope){return watchSession({scope,principalId:actor},onLost);}
 },[actor,principalId,scope]);
 const visible=fields[op]!.filter(f=>!(op==='decide_request'&&values.decision==='deny'&&f==='role')),valid=groupId.length>0&&workspaceId.length>0&&visible.every(f=>f==='reviewApprove'||!!values[f]?.trim());
 const body:DashboardRow={op};for(const name of visible){body[name]=name==='reviewApprove'?reviewApprove:name==='revision'?Number(values[name]):values[name];}if(op==='decide_request'&&values.decision==='deny'){body.category=values.category;}
 const accessChanged=()=>{
  setOp('request');setValues({role:'viewer',decision:'approve',category:'other'});setReviewApprove(false);onChanged();
 };
 async function execute(){const id=++epoch.current;setBusy(true);setResult(null);setMessage('Checking current server authority…');
  try{
   const client=new DashboardTransport(window.location.origin,{groupId,workspaceId},()=>{});transport.current=client;
   if(principalId){await authorize();}
   if(id!==epoch.current){return;}
   if(!actor||actor!==await accessIdentity(client)){throw new DashboardError('denied');}
   if(id!==epoch.current){return;}
   const response=await client.request('/api/access',body,actor) as DashboardRow;
   if(id!==epoch.current){return;}
   setResult(response);setMessage('Server access outcome received. Open the workspace to verify content access.');
   if(op==='request'&&response?.outcome==='pending'&&typeof response.id==='string'){setRequestId(response.id);}
   if(!['metadata','request_status','invite_status'].includes(op)){accessChanged();}
  }
  catch(error){if(id===epoch.current){const code=error instanceof DashboardError?error.code:'unknown';
   if(code==='denied'){setActor(undefined);setRequestId(null);accessChanged();}
   setMessage(code==='denied'?'Access action denied by current server authority.':code==='conflict'?'Conflict. Reconcile the exact request or grant revision.':code==='invalid'?'Invalid access fields. Check exact identifiers, revision and expiry.':'Outcome unknown. Do not repeat a mutation blindly; reconcile request/invitation status.');}}
  finally{transport.current?.close();if(id===epoch.current){setBusy(false);}}
 }
 return <section className="composer" aria-label="Workspace access workflow"><h2>Request or administer access</h2><p>Tenant membership may request access without a content grant. Every command independently checks server authority, consent and current revisions. These controls never mint a role in the browser.</p><p>Requested scope: <code>{groupId||'No tenant'} / {workspaceId||'No workspace'}</code></p>
  {!scope&&<p>Choose Open workspace to check your sign-in before requesting access. You can still request access if the workspace denies content access.</p>}
  {requestId&&<p>Save request ID <code>{requestId}</code> before reopening or leaving this workspace. Choose Read request status to check it here.</p>}
  <label>Access action<select aria-label="Access action" value={op} disabled={busy||!scope} onChange={e=>{epoch.current++;setOp(e.target.value);if(e.target.value==='request_status'&&requestId){setValues(v=>({...v,id:requestId}));}setResult(null);setMessage('New action selected; not submitted.');}}>{commands.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
  {visible.map(name=>name==='reviewApprove'?<label key={name} className="check"><input aria-label={labels[name]} type="checkbox" checked={reviewApprove} onChange={e=>setReviewApprove(e.target.checked)}/>{labels[name]}</label>:<label key={name}>{labels[name]}{name==='role'||name==='decision'?<select disabled={!scope} aria-label={labels[name]} value={values[name]??''} onChange={e=>setValues(v=>({...v,[name]:e.target.value}))}>{(name==='role'?['viewer','curator','workspace_admin']:['approve','deny']).map(v=><option key={v}>{v}</option>)}</select>:name==='reason'?<textarea disabled={!scope} aria-label={labels[name]} maxLength={1000} value={values[name]??''} onChange={e=>setValues(v=>({...v,[name]:e.target.value}))}/>:<input aria-label={labels[name]} value={values[name]??''} maxLength={name==='name'?120:80} inputMode={name==='revision'?'numeric':'text'} onChange={e=>setValues(v=>({...v,[name]:e.target.value}))}/>}</label>)}
  {op==='decide_request'&&values.decision==='deny'&&<label>Denial category<select aria-label="Denial category" value={values.category} onChange={e=>setValues(v=>({...v,category:e.target.value}))}>{['not_eligible','different_access','insufficient_information','other'].map(v=><option key={v}>{v}</option>)}</select></label>}
  <Confirm title="Confirm governed access action" label="Review access action" disabled={busy||!actor||!valid} confirm={execute}><p>Signed-in principal <code>{actor}</code></p><p>Scope <code>{groupId} / {workspaceId}</code></p><pre tabIndex={0} role="region" aria-label="Access action details">{JSON.stringify(body,null,2)}</pre><p>Changing grants or membership affects access immediately when the server commits. Invitation, transfer and recovery still require the nominated person's consent.</p></Confirm>
  <section aria-label="Access outcome" aria-live="polite"><p>{message}</p>{result!==null&&<pre tabIndex={0} role="region" aria-label="Access result details">{JSON.stringify(result,null,2)}</pre>}</section>
 </section>;
}
