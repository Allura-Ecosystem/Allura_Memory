import {useEffect,useId,useRef,useState,type RefObject} from 'react';
import {Confirm} from './controls.tsx';
import {type DashboardRow,type DashboardSession,type readDashboardSource} from '../src/dashboard-view.ts';
import {evidenceReference} from '../src/dashboard-contract.ts';
import {DashboardError} from '../src/dashboard-transport.ts';
import './forms.css';
type Source=ReturnType<typeof readDashboardSource>;
const audience='On submission, everyone with review:read in this workspace, including ordinary curators, can see the full linked captures, metadata and source authors before approval.';
type Props={disabled:boolean;mutate:(path:string,body:DashboardRow)=>Promise<void>;memory?:DashboardRow;session:DashboardSession;checkSource:(reference:string)=>Promise<Source>;unsent?:RefObject<HTMLParagraphElement|null>|null};
export function ProposalComposer({disabled,mutate,memory,session,checkSource,unsent}:Props){
 const [content,setContent]=useState(''),[evidence,setEvidence]=useState(''),[reason,setReason]=useState(''),[kind,setKind]=useState('observation'),[attempted,setAttempted]=useState(false);
 const submitted=attempted&&!unsent;
 const [reference,setReference]=useState(''),[source,setSource]=useState<Source|null>(null),[checking,setChecking]=useState(false),[message,setMessage]=useState('');
 const epoch=useRef(0),scopeLabel=`${session.scope.groupId} / ${session.scope.workspaceId}`;
 const contentLabel=useId(),evidenceLabel=useId();
 useEffect(()=>()=>{epoch.current++;},[]);
 const prefix=memory?'Correction':'Proposal',ids=evidence.trim().split(/[\s,]+/).filter(Boolean),validIds=ids.length>0&&ids.length<=(memory?31:32)&&new Set(ids).size===ids.length&&ids.every(id=>/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id));
 const valid=validIds&&content.trim().length>0&&new TextEncoder().encode(content).length<=12000&&(!memory||(reason.trim().length>0&&new TextEncoder().encode(reason).length<=4000));
 const eventId=evidenceReference(reference,session.scope);
 const canAdd=!!eventId&&(ids.length===0||validIds)&&ids.length<(memory?31:32)&&!ids.includes(eventId);
 function editReference(value:string,paste=false){
  epoch.current++;setChecking(false);setSource(null);
  const start=`allura-evidence-v1 ${session.scope.groupId} ${session.scope.workspaceId} `;
  if(evidenceReference(value,session.scope)||(!paste&&(start.startsWith(value)||(value.startsWith(start)&&/^[0-9a-f-]{0,36}$/.test(value.slice(start.length)))))){
   setReference(value);setMessage('');
  }else{
   setReference('');setMessage('Use only a single evidence reference for this workspace. Nothing was sent.');
  }
 }
 async function read(add:boolean){
  if(!eventId||disabled||submitted||checking||(add&&(!source||!canAdd))){return;}
  const current=++epoch.current;
  setChecking(true);setMessage('Checking this event and your current access…');
  try{
   const checked=await checkSource(reference);
   if(current!==epoch.current){return;}
   if(add&&source&&checked.eventId===source.eventId&&checked.preview===source.preview&&checked.truncated===source.truncated){
    setEvidence([...ids,checked.eventId].join('\n'));setSource(null);setReference('');
    setMessage('Event selected. Check the evidence and audience before submitting.');
   }else{
    setSource(checked);setMessage('Eligible event. Verify the source before selecting it.');
   }
  }catch(error){
   if(current!==epoch.current){return;}
   setSource(null);
   setMessage(error instanceof DashboardError&&error.code==='not_found'?
    'This event is unavailable to you. Ask an authorized workspace administrator to verify the source.':
    'The source could not be verified. Check your access before trying again.');
  }finally{if(current===epoch.current){setChecking(false);}}
 }
 async function submit(){setAttempted(true);await mutate(memory?'/api/review/correction':'/api/review/submit',memory?{baseMemoryId:memory.id,expectedBaseVersion:String(memory.version),content,rationale:reason,evidenceIds:ids,operationKey:crypto.randomUUID()}:{summary:content,assertionKind:kind,evidenceIds:ids});}
 return <section aria-label={`${prefix} composer`} className="composer"><h2>{memory?'Propose a correction':'Draft a proposal'}</h2><p>{memory?'The selected immutable version remains current until a separately entitled independent human approves a valid correction.':'Use evidence already captured by a paired device or agent. Draft submission is not approval.'}</p>
  <p>{audience} A different eligible human must decide. Workspace readers see approved knowledge.</p>
  {unsent&&<p ref={unsent} role="status" tabIndex={-1} className="recovery-focus">No proposal was sent. Your access was verified, but the submission check was missing or invalid. Your draft is still editable here. Ask the operator to check the proposal revision header before confirming again.</p>}
  {memory&&<p>Correcting version {String(memory.version)} of <code>{String(memory.id)}</code>.</p>}
  <label><span id={contentLabel}>{prefix} {memory?'text':'summary'}</span><textarea aria-labelledby={contentLabel} value={content} disabled={submitted} onChange={e=>setContent(e.target.value)} maxLength={12000}/></label>
  <section aria-label="Choose evidence">
   <h3>Choose evidence</h3>
   <p id="reference-help">Use the single-line <code>allura-evidence-v1</code> reference from the authorized capture operator. Never paste a receipt, token or raw evidence.</p>
   <p>The preview omits metadata. Verify the full evidence and metadata with the authorized operator before submission. Stop if you cannot verify them.</p>
   <p>{session.actions.includes('evidence:read')?'You can check a handed-off capture in this workspace.':'You can check your own or already linked evidence. A paired device has a separate identity. Ask the workspace administrator to submit a new device capture.'}</p>
   <label>Evidence reference<input value={reference} disabled={disabled||submitted} aria-describedby="reference-help" maxLength={192} autoComplete="off" spellCheck={false}
    onChange={e=>editReference(e.target.value)} onPaste={e=>{e.preventDefault();editReference(e.clipboardData.getData('text/plain'),true);}}/></label>
   <button type="button" disabled={disabled||submitted||checking||!eventId} onClick={()=>void read(false)}>Check evidence</button>
   <p role="status" aria-label="Evidence check">{message}</p>
   {source&&<section aria-label="Eligible evidence"><p><bdi>{source.preview}</bdi></p>
    {source.truncated&&<p>Excerpt only. Verify the full source through an authorized channel.</p>}
    <p>Event <code>{source.eventId}</code></p>
    <button type="button" disabled={disabled||submitted||checking||!canAdd} onClick={()=>void read(true)}>Use this event</button>
    {!canAdd&&<p>Check for duplicate or invalid entries and the evidence limit below.</p>}
   </section>}
  </section>
  <label><span id={evidenceLabel}>{prefix} evidence UUIDs</span><textarea aria-labelledby={evidenceLabel} value={evidence} disabled={checking||submitted} onChange={e=>{setEvidence(e.target.value);setMessage('');}} maxLength={1216}/></label>
  <p>For manual entry, separate up to {memory?31:32} event UUIDs with commas or whitespace. A receipt ID cannot link evidence. The server checks current access on submission.</p>
  {memory?<label>Correction reason<textarea value={reason} disabled={submitted} onChange={e=>setReason(e.target.value)} maxLength={4000}/></label>:<label>Assertion kind<select value={kind} disabled={submitted} onChange={e=>setKind(e.target.value)}><option value="observation">Observation</option><option value="inference">Inference</option></select></label>}
  <Confirm title={memory?'Submit exact-base correction':'Submit pending proposal'} label={memory?'Review correction':'Review proposal'} disabled={disabled||submitted||checking||!valid} confirm={submit}
   attestation="I verified the full evidence and metadata for this review audience">
   <p>Workspace {session.workspaceName&&<bdi>{session.workspaceName} </bdi>}<code>{scopeLabel}</code></p>
   {memory&&<><p>Base <code>{String(memory.id)}</code> · version {String(memory.version)}</p><p>{String(memory.content)}</p><p>Reason for change</p><p>{reason}</p></>}
   <p>Proposal version 1</p><p>{content}</p>
   <p>Evidence events</p><p>{ids.join(', ')}</p>
   <p>{audience} A different eligible reviewer must decide. Submission does not publish knowledge.</p>
  </Confirm>
  {submitted&&<p>Check the outcome below. {memory?'After an uncertain response, reconcile only the original correction.':'Initial proposals have no replay key. Check for an existing submission before creating another.'}</p>}
 </section>;
}
