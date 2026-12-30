import {Component,useEffect,useRef,useState,type ClipboardEvent,type ReactNode} from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {Confirm} from './controls.tsx';
import {OAuthConsent} from './oauth-consent.tsx';
import {SelectedConsent} from './selected-consent.tsx';
import {ProposalComposer} from './proposal-composer.tsx';
import {AccessPanel} from './access-panel.tsx';
import {watchSession} from './session-watch.tsx';
import {DeviceApproval} from './device-approval.tsx';
import {MemoryMap} from './memory-map.tsx';
import {ProjectionPanel} from './projection-panel.tsx';
import {AppsPanel} from './apps-panel.tsx';
import {DashboardTransport,DashboardError,UnpreparedProposal,parseDashboardPair} from '../src/dashboard-transport.ts';
import {DASHBOARD_ROUTES,parseDashboardLocation} from '../src/dashboard-contract.ts';
import {readDashboardContext,readDashboardSource,decisionBarrier,proposalSources,reviewOutcome,readSubmissionCheck,sameDashboardAccess,dashboardRows,dashboardNotice,knowledgeQuery,type DashboardSession} from '../src/dashboard-view.ts';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import './style.css';
type Row=Record<string,unknown>;
type Session=DashboardSession;
type ReviewRequest={path:string;payload:Row;phase:'preparing'|'sending'|'unknown'};
const text=(value:unknown)=>typeof value==='string'||typeof value==='number'?String(value):'Not observed';
function object(value:unknown):Row{if(!value||typeof value!=='object'||Array.isArray(value)){throw new DashboardError('unknown');}return value as Row;}
function rows(value:unknown):Row[]{if(!Array.isArray(value)){throw new DashboardError('unknown');}return value.map(object);}
function Json({value}:{value:unknown}){return <pre tabIndex={0} role="region" aria-label="Structured service data">{JSON.stringify(value,null,2)}</pre>;}
class Boundary extends Component<{children:ReactNode},{failed:boolean}>{state={failed:false};static getDerivedStateFromError(){return {failed:true};}render(){return this.state.failed?<section role="alert"><h2>This view could not be shown</h2><p>No success is inferred. Return Home or refresh the current view.</p></section>:this.props.children;}}

function App(){
 const [location,setLocation]=useState(()=>({path:window.location.pathname,search:window.location.search})),[group,setGroup]=useState(''),[workspace,setWorkspace]=useState('');
 const [session,setSession]=useState<Session|null>(null),[model,setModel]=useState<Row|Row[]|null>(null),[detail,setDetail]=useState<Row|null>(null),[evidence,setEvidence]=useState<Row[]>([]),[notice,setNotice]=useState('Choose an authorized workspace.'),[busy,setBusy]=useState(false),[receipt,setReceipt]=useState<Row|null>(null);
 const [query,setQuery]=useState(''),[history,setHistory]=useState(false),[decision,setDecision]=useState('approve'),[rationale,setRationale]=useState(''),[retry,setRetry]=useState<{path:string;payload:Row}|null>(null);
 const [records,setRecords]=useState<Row[]>([]),[receiptNote,setReceiptNote]=useState<string|null>(null);
 // Retain an uncertain review only inside this verified session. Changing
 // pages may conceal a reply. It must never turn that into a fresh submission.
 const [pendingReview,setPendingReview]=useState<ReviewRequest|null>(null),pendingRef=useRef<ReviewRequest|null>(null);
 const [matches,setMatches]=useState<ReturnType<typeof readSubmissionCheck>|null>(null);
 function holdReview(value:ReviewRequest|null){pendingRef.current=value;setPendingReview(value);setMatches(null);}
 const [verified,setVerified]=useState(false),tenantInput=useRef<HTMLInputElement>(null);
 const lookup=useRef<HTMLButtonElement>(null),reviewHeading=useRef<HTMLHeadingElement>(null),draftMessage=useRef<HTMLParagraphElement>(null);
 const [recovery,setRecovery]=useState<{id:number;target:'tenant'|'review'}|{id:number;target:'draft';message:string}|null>(null);
 // Draft fields can temporarily pair one tenant with another workspace.
 // Only an explicit Open workspace submission can supply an access scope.
 const [submittedScope,setSubmittedScope]=useState<Session['scope']|null>(null);
 const [accessEpoch,setAccessEpoch]=useState(0),opening=useRef<string|null>(null);
 const skipHomeLoad=useRef<DashboardTransport|null>(null);
 const client=useRef<DashboardTransport|null>(null),generation=useRef(0),menu=useRef<HTMLDetailsElement>(null);let page='overview',focus:string|undefined,appId:string|undefined,invalid=false;
 const draftNotice=recovery?.target==='draft'&&recovery.id===generation.current?{ref:draftMessage,text:recovery.message}:null;
 // The confirmation can outlive its trigger. Wait for the modal to leave
 // the document before moving focus into the still-current workspace.
 useEffect(()=>{
  if(!recovery){return;}
  const {id,target}=recovery;
  let frame:number|undefined;
  const observer=new MutationObserver(focusRecovery);
  function focusRecovery(){
   if(id!==generation.current||document.hidden){observer.disconnect();return;}
   if(document.querySelector('[role="alertdialog"]')){return;}
   observer.disconnect();
   // The dialog restores its trigger in a microtask after unmount.
   frame=requestAnimationFrame(()=>{
    if(id!==generation.current||document.hidden||document.querySelector('[role="alertdialog"]')){return;}
    const node=target==='tenant'?tenantInput.current:target==='draft'?draftMessage.current:lookup.current??reviewHeading.current;
    node?.focus({preventScroll:true});
    node?.scrollIntoView({block:'center',inline:'nearest'});
   });
  }
  observer.observe(document.body,{childList:true,subtree:true});
  focusRecovery();
  return ()=>{observer.disconnect();if(frame!==undefined){cancelAnimationFrame(frame);}};
 },[recovery]);
 try{const parsed=parseDashboardLocation(location.path,location.search);page=parsed.page;focus=parsed.focus;appId=parsed.app;}catch{invalid=true;}
 const currentRoute=DASHBOARD_ROUTES.find(r=>r.page===page)!;
 const clear=()=>{generation.current++;setMatches(null);setVerified(false);setModel(null);setRecords([]);setDetail(null);setEvidence([]);setReceipt(null);setReceiptNote(null);setRetry(null);setRationale('');setBusy(false);setNotice('Loading…');};
 // Navigation may retain a search. A different workspace or sign-in must start clean.
 function removeFocus(){
  const url=new URL(window.location.href);
  if(url.searchParams.has('focus')){
   url.searchParams.delete('focus');window.history.replaceState(null,'',url);
   setLocation({path:url.pathname,search:url.search});
  }
 }
 function resetWorkspace({keepLink=false,keepAccessOutcome=false,keepSubmittedScope=false}={}){
  const previous=client.current;client.current=null;skipHomeLoad.current=null;previous?.close();opening.current=null;
  clear();holdReview(null);setSession(null);setQuery('');setHistory(false);setDecision('approve');
  if(!keepAccessOutcome){setAccessEpoch(n=>n+1);}
  if(!keepSubmittedScope){setSubmittedScope(null);}
  if(!keepLink){removeFocus();}
  setNotice('Workspace content cleared.');
 }
 function pasteScope(event:ClipboardEvent<HTMLInputElement>){
  const raw=event.clipboardData.getData('text/plain');
  if(/^[a-z0-9-]{1,87}$/.test(raw)){return;} // Native editing for individual values.
  event.preventDefault();
  if(client.current||submittedScope){resetWorkspace();}
  const pair=parseDashboardPair(raw);
  setGroup(pair?.groupId??'');setWorkspace(pair?.workspaceId??'');
  setNotice(pair?'Review both fields and choose Open workspace.':'Paste only the tenant namespace and workspace UUID, separated by a space.');
 }
 function closeWorkspace(){
  resetWorkspace();setGroup('');setWorkspace('');
  setNotice('Workspace closed. Your identity provider may still be signed in.');tenantInput.current?.focus();
 }
 function cancelPreparation(reason:string){
  closeWorkspace();
  setNotice(reason+' No proposal was sent. Open the workspace again.');
  setRecovery({id:generation.current,target:'tenant'});
 }
 function lostSession(){
  flushSync(()=>{
   if(pendingRef.current?.phase==='preparing'){cancelPreparation('Sign-in or permissions could not be verified.');return;}
   closeWorkspace();
   setNotice('Workspace closed. Sign-in or permissions could not be verified. Check any pending action before retrying.');
  });
 }
 const failure=(error:unknown)=>{const code=error instanceof DashboardError?error.code:'unknown';setNotice(({denied:'Access denied. Sign in again or ask for an explicit workspace grant.',conflict:'Conflict. This version changed. Reload before a new decision.',unknown:'Outcome unknown. No success or rollback is inferred.',stale:'The previous view was discarded.',invalid:'Invalid request. Check the supplied values.',unavailable:'Unavailable. Try again explicitly later.',not_found:'Not found in this authorized scope.'} as Record<string,string>)[code]??'Outcome unknown.');};
 // A callback from an unmounted panel must never use its successor's transport.
 const active=client.current;
 function createTransport(scope:Session['scope']){
  const transport=new DashboardTransport(window.location.origin,scope,reason=>{
   if(client.current!==transport){return;}
   if(reason!=='denied'){resetWorkspace();return;}
   flushSync(()=>{
    if(pendingRef.current?.phase==='preparing'){cancelPreparation('Access denied.');return;}
    resetWorkspace({keepSubmittedScope:true});
    failure(new DashboardError('denied'));
   });
  });
  return transport;
 }
 function changedAccess(current:Session,manual=false){
  if(!session||sameDashboardAccess(session,current)){return false;}
  if(pendingRef.current?.phase==='preparing'){
   cancelPreparation(current.principalId!==session.principalId?'Sign-in changed.':'Access denied. Permissions changed.');
   return true;
  }
  if(current.principalId!==session.principalId){
   resetWorkspace();setNotice('Sign-in changed. Open the workspace again.');return true;
  }
  // Only an explicit refresh may display reduced access in a new Home view.
  // Unmount the entire previous view before installing a new transport. Do
  // not follow its link, load records, or reuse a cursor, history or draft.
  if(manual&&current.workspaceName===session.workspaceName&&current.actions.every(action=>session.actions.includes(action))){
   flushSync(()=>{
    resetWorkspace({keepLink:true});
    window.history.replaceState(null,'','/dashboard');
    setLocation({path:'/dashboard',search:''});
   });
   const fresh=createTransport(current.scope);
   client.current=fresh;skipHomeLoad.current=fresh;opening.current=crypto.randomUUID();
   window.history.replaceState({opening:opening.current},'','/dashboard');
   setSession(current);setSubmittedScope(current.scope);setVerified(true);
   setNotice('Permissions changed. Previous content cleared. Refresh Home to load current records.');
  }else{
   resetWorkspace();setNotice('Access denied. Permissions changed. Open the workspace again.');
  }
  return true;
 }
 // Recheck the whole access snapshot before sending a protected request.
 // The original principal remains pinned at server admission and disclosure.
 async function authorize(manual=false,prepareProposal=false){
  if(!session||!active||active!==client.current){throw new DashboardError('stale');}
  const id=generation.current;
  let current:Session,revision:string|undefined;
  try{
   const result=prepareProposal
    ?await active.request('/api/dashboard/context',undefined,session.principalId,value=>{revision=value;}).catch(error=>{
      if(error instanceof UnpreparedProposal){return error.context;}
      throw error;
     })
    :await active.request('/api/dashboard/context');
   current=readDashboardContext(result,session.scope);
  }
  catch(error){
   if(id===generation.current&&client.current===active){lostSession();}
   throw error;
  }
  if(id!==generation.current||client.current!==active||changedAccess(current,manual)){throw new DashboardError('stale');}
  const request=(path:string,body?:Row)=>{
   if(id!==generation.current||client.current!==active){throw new DashboardError('stale');}
   return active.request(path,body,current.principalId,revision);
  };
  return {current,request,prepared:!prepareProposal||revision!==undefined};
 }
 const invoke=async(path:string,body?:Row)=>(await authorize()).request(path,body);
 async function checkSource(reference:string){
  const id=generation.current,{current,request}=await authorize();
  const access=current.actions.includes('evidence:read')?'workspace':'limited';
  const result=await request('/api/dashboard/source',{reference,access});
  if(id!==generation.current||active!==client.current){throw new DashboardError('stale');}
  // A cookie or grant can change while a verified reply is in flight.
  const verified=await authorize();
  return readDashboardSource(result,verified.current,reference);
 }
 async function load(target=page,cursor?:string,manual=false){
  if(!active||active!==client.current||!session){return false;}clear();const id=generation.current;setBusy(true);setNotice('Loading…');
  try{const {current,request}=await authorize(manual);if(id!==generation.current){return false;}
   setSession(current);setVerified(true);let result:unknown;
   if(target==='overview'||target==='memories'){result=query.trim()?await request('/api/memory/search',knowledgeQuery(query,history)):await request('/api/memory/list',{limit:20,history,...(cursor?{cursor}:{})});}
   else if(target==='curator'){result=await request('/api/dashboard/proposals',{limit:20,...(cursor?{cursor}:{})});}
   else if(target==='audit'){result=await request('/api/operations',{limit:100});}
   else if(target==='embeddings'){result=await request('/api/health');}
   else if(target==='devices'){result=await request('/api/devices/command',{kind:'list'});}
   else{result=null;}
   if(id!==generation.current){return false;}const fetchedRows=result===null?[]:dashboardRows(target,result);setRecords(fetchedRows);setModel(result===null?null:Array.isArray(result)?rows(result):object(result));setNotice(dashboardNotice(result));return true;
  }catch(error){if(id===generation.current){failure(error);}return false;}finally{if(id===generation.current){setBusy(false);}}
 }
 async function connect(){
  // An entry from a previous page lifetime is not a fresh explicit link.
  // Its opaque opening marker cannot prove the scope after a reload.
  const navigation=performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming|undefined;
  const direct=!window.history.state?.opening&&navigation?.type==='navigate';
  const sameScope=session?.scope.groupId===group&&session.scope.workspaceId===workspace;
  if(sameScope&&pendingRef.current){await load(page,undefined,true);return;}
  resetWorkspace({keepLink:client.current?sameScope:direct});
  const id=generation.current;setBusy(true);setNotice('Checking current access…');
  try{
   const transport=createTransport({groupId:group,workspaceId:workspace});
   client.current=transport;setSubmittedScope({groupId:group,workspaceId:workspace});
   const value=await transport.request('/api/dashboard/context');
   if(client.current!==transport){return;}
   const current=readDashboardContext(value,{groupId:group,workspaceId:workspace});
   if(changedAccess(current)){return;}
   opening.current=crypto.randomUUID();
   window.history.replaceState({opening:opening.current},'',window.location.href);
   setSession(current);setNotice('Current access verified.');
  }catch(error){if(id===generation.current){resetWorkspace();failure(error);}}finally{if(id===generation.current){setBusy(false);}}
 }
 useEffect(()=>{
  const pop=(event:PopStateEvent)=>{
   clear();
   // Back/forward can revisit an older entry even after the visible URL was scrubbed.
   if(!opening.current||event.state?.opening!==opening.current){removeFocus();}
   setLocation({path:window.location.pathname,search:window.location.search});
  };
  // Another tab can change the browser identity without notifying this one.
  // Unmount protected views before the document is frozen or cached.
  const discard=()=>flushSync(closeWorkspace);
  const visibility=()=>{if(document.visibilityState==='hidden'){discard();}};
  const restore=(event:PageTransitionEvent)=>{if(event.persisted){discard();}};
  window.addEventListener('popstate',pop);
  window.addEventListener('pagehide',discard);
  window.addEventListener('pageshow',restore);
  document.addEventListener('visibilitychange',visibility);
  return()=>{
   window.removeEventListener('popstate',pop);
   window.removeEventListener('pagehide',discard);
   window.removeEventListener('pageshow',restore);
   document.removeEventListener('visibilitychange',visibility);
   client.current?.close();
  };
 },[]);
 useEffect(()=>{
  if(session&&active){
   return watchSession(session,()=>{if(client.current===active){lostSession();}});
  }
 },[session,active]);
 useEffect(()=>{if(session&&active&&skipHomeLoad.current===active){skipHomeLoad.current=null;}else if(session&&!invalid){void load().then(current=>{if(current&&focus&&['memories','curator'].includes(page)){void inspect({id:focus});}});}if(menu.current){menu.current.open=false;}},[location,session?.principalId,session?.scope.groupId,session?.scope.workspaceId,history]);
 const navigate=(path:string)=>{clear();window.history.pushState({opening:opening.current},'',path);setLocation({path:window.location.pathname,search:window.location.search});document.getElementById('content')?.focus();};
 async function inspect(row:Row){
  setDetail(null);setEvidence([]);setReceipt(null);setReceiptNote(null);setRetry(null);setRationale('');const id=++generation.current;setBusy(true);
  try{const value=object(await invoke(page==='curator'?'/api/review/proposal':'/api/memory/get',page==='curator'?{proposalId:row.id}:{id:row.id,history}));if(id!==generation.current){return;}const linked:Row[]=[];
   if(value.id!==row.id){throw new DashboardError('unknown');}
   if(page==='curator'){
    for(const eventId of proposalSources(value,row.id)){
     const item=object(await invoke('/api/review/evidence',{proposalId:value.id,version:value.version,eventId}));
     if(id!==generation.current){return;}
     if(item.id!==eventId||typeof item.actorId!=='string'){throw new DashboardError('unknown');}
     linked.push(item);
    }
    await authorize();
   }
   if(id!==generation.current){return;}setDetail(value);setEvidence(linked);setNotice('Exact service version loaded for inspection.');
  }catch(error){if(id===generation.current){failure(error);}}finally{if(id===generation.current){setBusy(false);}}
 }
 async function checkSubmission(original:ReviewRequest){
  if(original!==pendingRef.current||original.phase!=='unknown'||original.path!=='/api/review/submit'){return;}
  const id=generation.current;setBusy(true);setMatches(null);setNotice('Checking your initial submissions…');
  try{
   const {current,request}=await authorize();
   if(original!==pendingRef.current){return;}
   const result=await request('/api/dashboard/submission-check',{...current.scope,...original.payload});
   if(id!==generation.current||original!==pendingRef.current){return;}
   const access=await authorize();
   if(id!==generation.current||original!==pendingRef.current){return;}
   setMatches(readSubmissionCheck(result,access.current));setNotice('Read-only check complete. The original outcome still needs verification.');
  }catch(error){if(id===generation.current){failure(error);}}
  finally{if(id===generation.current){setBusy(false);}}
 }
 async function mutate(path:string,payload:Row,replay?:ReviewRequest){
  const review=path.startsWith('/api/review/');
  // Revocation remains available. It has a separate receipt and cannot
  // clear the original review, even after a successful service response.
  const revoke=path==='/api/devices/command'&&payload.kind==='revoke';
  if(!revoke&&(pendingRef.current!==(replay??null)||(replay&&(!review||replay.phase!=='unknown'||replay.path!==path||
    replay.payload!==payload||typeof replay.payload.operationKey!=='string')))){
   setNotice('Check the uncertain review operation before making a new request.');return;
  }
  const prepare=path==='/api/review/submit'&&payload.proposalId===undefined;
  const composer=prepare||path==='/api/review/correction';
  if(composer){setRecovery(null);}
  let original:ReviewRequest|null=review?{path,payload:structuredClone(payload),phase:prepare?'preparing':'sending'}:null;
  if(original){holdReview(original);}
  const id=generation.current;let dispatched=false;
  setBusy(true);setReceipt(null);setReceiptNote(null);
  try{
   const {request,prepared}=await authorize(false,prepare);
   if(id!==generation.current||(original&&original!==pendingRef.current)){return;}
   if(!prepared){
    holdReview(null);
    setNotice('No proposal was sent. Check the submission instructions in your draft.');
    setRecovery({id,target:'draft',message:'No proposal was sent. Your access was verified, but the submission check was missing or invalid. Your draft is still editable here. Ask the operator to check the proposal revision header before confirming again.'});
    return;
   }
   if(original?.phase==='preparing'){original={...original,phase:'sending'};holdReview(original);}
   dispatched=true;
   const result=object(await request(path,payload));
   if(id!==generation.current){return;}
   const note=review?reviewOutcome(path,payload,result,(await authorize()).current):null;
   if(id!==generation.current){return;}
   if(original){holdReview(null);}
   setReceipt(result);setReceiptNote(note);setRetry(null);
   setNotice(note?'Review response received. Check the recorded outcome below.':'Server receipt received. Inspect its outcome below.');
  }catch(error){
   if(id===generation.current){
    if(original&&!replay&&error instanceof DashboardError&&
      (error.code==='conflict'||error.code==='invalid'||error.code==='not_found'||error.code==='unavailable')){
     // Only a definite refusal can reopen the original form. Keep the
     // request held until a fresh check confirms the same access.
     if(composer&&dispatched){
      try{await authorize();}catch{return;}
      if(id!==generation.current||original!==pendingRef.current){return;}
      const help={
       conflict:'Check the current version before submitting again.',
       invalid:'Check the text and evidence before confirming again.',
       not_found:'Check that the linked records are available in this workspace.',
       unavailable:'The service is busy. Review and confirm again later.',
      };
      setRecovery({id,target:'draft',message:'Proposal not accepted. Your draft is still editable here. '+help[error.code]});
     }
     holdReview(null);
    }
    if(typeof payload.operationKey==='string'&&['/api/memory/delete','/api/devices/command'].includes(path)&&error instanceof DashboardError&&error.code==='unknown'){
     setRetry({path,payload:structuredClone(payload)});
    }
    failure(error);
   }
  }finally{
   // Never carry a late reply, draft or retry into a different session.
   if(original&&pendingRef.current===original){
    holdReview(dispatched?{...original,phase:'unknown'}:replay??null);
    if(dispatched&&id===generation.current){setRecovery({id,target:'review'});}
   }
   if(id===generation.current){setBusy(false);}
  }
 }
 const nav=<nav aria-label="Workspace navigation">{DASHBOARD_ROUTES.map(route=><a key={route.page} href={route.path} aria-current={page===route.page?'page':undefined} onClick={e=>{e.preventDefault();navigate(route.path);}}>{route.label}</a>)}</nav>;

 const reviewing=session&&page==='curator'&&detail;
 const barrier=session&&reviewing?decisionBarrier(session,reviewing,evidence,decision):null;
 const base=reviewing&&reviewing.correction&&typeof reviewing.correction==='object'?reviewing.correction as Row:null;
 const can=(action:string)=>session?.actions.includes(action)===true;
 return <div className="shell"><a className="skip" href="#content">Skip to content</a><aside className="sidebar"><a href="/dashboard" aria-label="Allura Home" onClick={e=>{e.preventDefault();navigate('/dashboard');}}><img src="/assets/allura-lettermark.png" alt="Allura AL icon" width="64" height="64"/></a><p>A space for shared knowledge</p>{nav}<p className="muted">Evidence first.<br/>Independent human decisions.</p></aside><div className="column"><header><strong>Allura Memory</strong><details className="mobile-menu" ref={menu}><summary>Menu</summary>{nav}</details><span>{session?`Current role: ${session.role}`:'No workspace access verified'}</span></header><main id="content" tabIndex={-1}><h1>{currentRoute.label}</h1><p className="muted">Tenant and workspace → source → evidence → allowed action → receipt.</p>
  <p id="scope-help">Enter both fields or paste the tenant namespace and workspace UUID together in either field, separated by a space. Review both before choosing Open workspace.</p>
  <p id="scope-warning"><strong>Switching tabs or hiding this page closes the workspace and clears both fields and all unsaved changes.</strong> The workspace also closes if access changes or cannot be verified.</p>
  <form className="scope" onSubmit={e=>{e.preventDefault();void connect();}}><label>Tenant namespace<input ref={tenantInput} aria-describedby="scope-help scope-warning" onPaste={pasteScope} value={group} onChange={e=>{if(client.current||submittedScope){resetWorkspace();}setGroup(e.target.value);}} autoComplete="off" required/></label><label>Workspace UUID<input aria-describedby="scope-help scope-warning" onPaste={pasteScope} value={workspace} onChange={e=>{if(client.current||submittedScope){resetWorkspace();}setWorkspace(e.target.value);}} autoComplete="off" required/></label><button disabled={busy}>Open workspace</button>
   {(group||workspace||focus)&&<button type="button" onClick={closeWorkspace}>Close workspace</button>}
  </form>
  {session&&<p className="scope-read"><strong>Active scope</strong>
   {session.workspaceName&&<> · <bdi>{session.workspaceName}</bdi></>} <code>{session.scope.groupId} / {session.scope.workspaceId}</code>
   <br/><span>Identity: <code>{session.principalId}</code> · checked {session.observedAt}</span></p>}
  {invalid?<section role="alert"><h2>Invalid navigation</h2><p>No record was selected. Fractional, malformed or ambiguous identifiers are rejected.</p><a href="/dashboard" onClick={e=>{e.preventDefault();navigate('/dashboard');}}>Return Home</a></section>:<Boundary key={page}>
   <p role={notice.startsWith('Access denied')?'alert':'status'} aria-label="Workspace status" aria-live="polite" aria-atomic="true">{notice}</p>
   {page==='settings'&&(session?verified:!busy)&&<AccessPanel key={accessEpoch} scope={submittedScope} principalId={session?.principalId} authorize={authorize} onLost={()=>{if(!client.current){lostSession();}}} onChanged={()=>resetWorkspace({keepAccessOutcome:true,keepSubmittedScope:true})}/>}
   {session&&verified&&pendingReview?.phase==='unknown'&&<section aria-label="Unresolved review" className="composer">
    <h2 ref={reviewHeading} className="recovery-focus" tabIndex={-1}>Review outcome unknown</h2>
    <p>Further review submissions are paused. This workspace session holds the original request. Closing or hiding the page clears that local information.</p>
    {pendingReview.path==='/api/review/submit'?<>
     <p>Initial proposals have no replay key. Check the same first version, text and evidence, including proposals that already left the queue. Do not submit another copy.</p>
     <button ref={lookup} className="recovery-focus" disabled={busy} onClick={()=>void checkSubmission(pendingReview)}>Check matching submissions</button>
     {matches&&<section aria-label="Possible submissions" aria-live="polite">
      <p>{matches.matches.length===0?'No matching record was found. This cannot prove rollback.':
       matches.matches.length===1?'One possible match. Check its ID and state with the authorized operator.':'Multiple matches. Ask the authorized operator to reconcile the original request.'}</p>
      {matches.matches.map(item=><p key={item.id}>Proposal <code>{item.id}</code> · initial version 1 · current version {item.currentVersion} · {item.state}</p>)}
      {matches.hasMore&&<p>Only two candidates shown. Additional matches exist.</p>}
      <p>Matches do not prove which request produced a record. Verify the original outcome before opening another session to submit work.</p>
     </section>}
    </>:<>
     <p>Check the original {pendingReview.path==='/api/review/decision'?'decision':'correction'} before retrying. An exact retry reuses the original operation key and payload. It may complete the original write. A returned receipt records its original outcome.</p>
     <details><summary>Original review request</summary><Json value={pendingReview.payload}/></details>
     <button disabled={busy} onClick={()=>void mutate(pendingReview.path,pendingReview.payload,pendingReview)}>
      {pendingReview.path==='/api/review/decision'?'Retry exact decision':'Retry exact operation'}
     </button>
    </>}
   </section>}
   {session&&<><div className="toolbar"><button disabled={busy} onClick={()=>void load(page,undefined,true)}>Refresh current view</button>{busy&&<span>Loading…</span>}</div>
    {(page==='overview'||page==='memories')&&<><form className="toolbar" onSubmit={e=>{e.preventDefault();void load();}}><label>Search company knowledge<input value={query} onChange={e=>setQuery(e.target.value)} maxLength={2000}/></label><button disabled={busy}>Search</button><label className="check"><input type="checkbox" checked={history} onChange={e=>setHistory(e.target.checked)}/>Include immutable history</label></form><p>Capture evidence with an enrolled device or agent. Saving evidence does not approve knowledge.</p></>}
    {['overview','memories','curator'].includes(page)&&<div className="split"><section tabIndex={-1} aria-busy={busy} aria-label={page==='curator'?'Pending proposals':'Memory results'}>
     {page==='curator'&&<p>Proposals are listed by record ID. New proposals can appear on any page. Refresh starts at the first page.</p>}
     {records.length===0&&!busy&&model!==null&&(!('outcome' in model)||model.outcome!=='failed')&&<p>No records returned in this bounded result.</p>}
     <ul className="records">{records.map(row=><li key={text(row.id)}><button aria-pressed={detail?.id===row.id} onClick={()=>void inspect(row)}>{text(row.summary??row.content)}</button><span className="muted">Version {text(row.version)} · {text(row.state??row.lifecycle)}{detail?.id===row.id?' · Selected':''}</span>{(row.summaryTruncated===true||row.contentTruncated===true)&&<span>Excerpt — open full details</span>}</li>)}</ul>
     {model&&!Array.isArray(model)&&model.hasMore===true&&<p>More records are available. {typeof model.nextCursor==='string'?<button disabled={busy} onClick={event=>{
       event.currentTarget.closest('section')?.focus();void load(page,text(model.nextCursor));
     }}>Next page</button>:'This server did not provide the next page. Ask the operator for help.'}</p>}
     {model&&!Array.isArray(model)&&model.paths!==undefined&&<details><summary>Search execution evidence</summary><Json value={{outcome:model.outcome,degraded:model.degraded,paths:model.paths,storesUsed:model.storesUsed,candidateTruncated:model.candidateTruncated}}/></details>}
    </section>
     <aside className="inspector" aria-label="Record inspector">{detail?<><h2>{page==='curator'?'Proposal details':'Memory details'}</h2>
      <p>{text(detail.summary??detail.content)}</p>
      <dl><dt>Exact version</dt><dd>{text(detail.version)}</dd><dt>Record</dt><dd><code>{text(detail.id)}</code></dd><dt>State</dt><dd>{text(detail.state??detail.lifecycle)}</dd></dl>
      {page==='curator'?<>
       {base&&<section aria-label="Change under review">
        <h3>Base version {text(base.expectedBaseVersion)}</h3>
        <p>{text(base.baseContent)}</p><p>Reason for change</p><p>{text(base.rationale)}</p>
        <p>Base record <code>{text(base.baseMemoryId)}</code></p>
        <p>Head at inspection <code>{text(base.currentHeadId)}</code> · {text(base.headLifecycle)}</p>
       </section>}
       <h3>Linked evidence</h3>
       {evidence.map(item=><section key={text(item.id)}><p>{text(object(item.payload).content)}</p>
        <p>Source event <code>{text(item.id)}</code> · {text(item.createdAt)}</p>
        <details><summary>Source technical details</summary><Json value={item}/></details></section>)}
       <h3>Next action</h3>
       <p>{barrier??'Review each source and the exact version.'}</p>
       <p>The service checks source actor IDs. It cannot tell whether you controlled a contributing device. If you did, ask a different eligible reviewer to decide.</p>
       <p>Everyone with review:read in this workspace, including ordinary curators, can already see linked captures and metadata. Approval makes the proposed knowledge available to authorized workspace readers.</p>
       <label>Decision<select aria-label="Decision" value={decision} onChange={e=>setDecision(e.target.value)}><option value="approve">Approve exact version</option><option value="request_evidence">Request evidence</option><option value="reject">Reject</option></select></label>
       <label>Decision reason<textarea value={rationale} onChange={e=>setRationale(e.target.value)} maxLength={4000}/></label>
       <Confirm title="Confirm independent human decision" disabled={busy||!!pendingReview||!!barrier||!!retry||receipt?.version==='decision-v1'||!rationale.trim()||!evidence.length}
        confirm={()=>mutate('/api/review/decision',{proposalId:detail.id,reviewedProposalVersion:detail.version,evidenceIds:detail.evidenceIds,decision,rationale,operationKey:crypto.randomUUID()})}>
        <p>{decision} · proposal version {text(detail.version)}</p>
        {base&&<><p>Approved base version {text(base.expectedBaseVersion)} · <code>{text(base.baseMemoryId)}</code></p>
         <p>Proposed change</p><p>{text(detail.summary)}</p><p>Reason for change</p><p>{text(base.rationale)}</p></>}
        <p>Decision reason</p><p>{rationale}</p>
        <p>Workspace {session.workspaceName&&<bdi>{session.workspaceName} </bdi>}<code>{session.scope.groupId} / {session.scope.workspaceId}</code></p>
        <p>Proposal <code>{text(detail.id)}</code> · {evidence.length} linked sources</p>
        <p>The server rechecks independence, entitlement and the reviewed version. A stale decision writes nothing.</p>
        <p>If you controlled a contributing device, cancel and ask a different eligible reviewer. Source actor IDs do not establish device ownership.</p>
       </Confirm>
      </>:<p>Recorded {text(detail.createdAt)}. Verify current knowledge after any new review decision.</p>}
      <details><summary>Technical details</summary><Json value={detail}/></details></>:<p>Select a record to inspect its source and exact version.</p>}</aside></div>}
    {page==='governance'&&<section><h2>Evidence and access have different jobs</h2><p>Organization administration does not grant content access. Workspace grants are explicit. Semantic approval requires a separately entitled independent human.</p><p>Events and receipts are append-only. Corrections create immutable versions. No compliance certification is claimed.</p><h3>Current allowed actions</h3><ul>{session.actions.map(a=><li key={a}><code>{a}</code></li>)}</ul></section>}
    {page==='settings'&&<section><h2>Current workspace access</h2><p>No role switch or browser control can grant access. Access changes require the governed consent and independent-administrator workflow.</p><Json value={session}/><p>Work Board, runs and resource telemetry are unavailable; their deferred backends are not adopted.</p></section>}
    {verified&&page==='graph'&&<MemoryMap key={`${session.scope.groupId}/${session.scope.workspaceId}/${generation.current}`} invoke={invoke} canEvidence={can('evidence:read')} focus={focus}/>}
    {verified&&['apps','settings','curator'].includes(page)&&<AppsPanel key={`apps-${session.scope.groupId}/${session.scope.workspaceId}/${generation.current}/${appId??'all'}`} invoke={invoke} navigate={navigate} scope={session.scope} actorId={session.principalId} selected={appId} manage={page==='settings'} admin={can('workspace:grants:manage')}/>}
    {page==='curator'&&can('proposal:write')&&<ProposalComposer key={`proposal-${generation.current}`} disabled={busy||!!pendingReview} mutate={mutate} session={session} checkSource={checkSource}
     notice={draftNotice}/>}
    {page==='memories'&&detail&&can('proposal:write')&&<ProposalComposer key={`correction-${generation.current}-${detail.id}-${detail.version}`} disabled={busy||!!pendingReview||detail.lifecycle!=='current'} memory={detail} mutate={mutate} session={session} checkSource={checkSource} notice={draftNotice}/>}
    {page==='audit'&&<section><h2>Authorized operation observations</h2><p>At most100 recent scope-bound observations. This is not the entire audit history.</p>{records.length?<Json value={records}/>:<p>{model===null?'Observations not loaded.':'No observations returned.'}</p>}<button disabled={busy||!records.length} onClick={()=>{const id=generation.current;void invoke('/api/operations',{limit:100}).then(value=>{if(id!==generation.current){return;}const snapshot=dashboardRows('audit',value),url=URL.createObjectURL(new Blob([JSON.stringify({scope:session.scope,observations:snapshot},null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='allura-observations.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}).catch(error=>{if(id===generation.current){failure(error);}});}}>Export visible observations</button></section>}
    {verified&&page==='audit'&&can('audit:read')&&<ProjectionPanel key={`projection-${session.scope.workspaceId}-${generation.current}`} invoke={invoke} admin={can('workspace:grants:manage')}/>}
    {page==='embeddings'&&<section><h2>Observed search readiness</h2>{model?<Json value={model}/>:<p>Health unknown until a successful authorized probe.</p>}<Confirm title="Run one bounded indexing job" label="Review indexing action" disabled={busy||!!pendingReview||!can('proposal:write')} confirm={()=>mutate('/api/index/drain',{})}><p>Run at most one queued job. An empty result is not proof that all content is searchable.</p></Confirm></section>}
    {page==='devices'&&<section><h2>Your scoped devices</h2><p>Enrollment and rotation use the Linux secure-store SDK. This browser never receives a device secret. Last seen and connection state are not observed by this service.</p>{records.length?records.map(row=><article key={text(row.deviceId)}><Json value={row}/><Confirm title="Revoke this device" label="Review revocation" disabled={busy||row.revoked===true} confirm={()=>mutate('/api/devices/command',{kind:'revoke',deviceId:row.deviceId,operationKey:crypto.randomUUID()})}><p>Revoke <code>{text(row.deviceId)}</code>. Existing device credentials will be denied.</p></Confirm></article>):model&&!Array.isArray(model)&&Array.isArray(model.devices)&&model.truncated===false&&!model.degraded&&(!model.outcome||model.outcome==='succeeded')&&<p>No devices returned for this owner.</p>}</section>}
    {page==='devices'&&can('workspace:grants:manage')&&<DeviceApproval key={`${session.scope.workspaceId}-${generation.current}`} invoke={invoke} mutate={mutate} disabled={busy} scopeLabel={`${session.scope.groupId} / ${session.scope.workspaceId}`}/>}
    {retry&&<button disabled={busy} onClick={()=>void mutate(retry.path,retry.payload)}>Retry exact operation</button>}{receipt&&<section aria-label="Decision outcome"><h2>Server receipt</h2>{receiptNote&&<p>{receiptNote}</p>}<Json value={receipt}/></section>}
   </>}
  </Boundary>}
 </main><footer>Allura · Governed memory · No synthetic records in this interface. Deployed and actual-human acceptance remain separate.</footer></div></div>;
}
const root=document.getElementById('root');if(root){createRoot(root).render(window.location.pathname==='/dashboard/oauth/selected-consent'?<SelectedConsent/>:window.location.pathname==='/dashboard/oauth/consent'?<OAuthConsent/>:<App/>);}
