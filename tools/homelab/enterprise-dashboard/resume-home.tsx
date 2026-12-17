import {useCallback} from 'react';

// Development transport. Only a server with an authenticated provider and
// decision reader can serve this contract. Unsupported pilots fail closed.
function fetchDecision(request:ResumeRequest,csrf:string,signal:AbortSignal){
  return fetch('/auth/local/workspace/decision',{method:'POST',credentials:'same-origin',cache:'no-store',
    redirect:'error',headers:{'content-type':'application/json','x-allura-csrf':csrf},body:JSON.stringify(request),signal});
}

type DecisionIssue='unavailable'|'offline'|'denied'|'stale'|'mismatch';
const decisionMessages:Record<DecisionIssue,string>={
    unavailable:'Decision lookup is unavailable on this installation.',
    offline:'We couldn’t reach this workspace. Check your connection.',
    denied:'Access could not be verified. Check your permissions or sign in again.',
    stale:'We couldn’t verify a current decision. Check this workspace again.',
    mismatch:'We couldn’t verify this workspace. Check your selection.',
  };
function useDecisionRead(session:LocalSessionView,scope:LocalScope,
  request:Pick<ResumeRequest,'evidence'|'overview'>,beforeExpiry?:()=>void){
  const [view,setView]=useState<ResumeResult|DecisionIssue|'loading'>('loading');
  const installationId=session.installation?.installationId;
  const {groupId,workspaceId}=scope;
  useLayoutEffect(()=>{
    if(!installationId){setView('unavailable');return;}
    if(document.hidden){setView('stale');return;}
    let active=true;
    let expiry:number|undefined;
    const controller=new AbortController();
    const input={groupId,workspaceId,requestId:crypto.randomUUID(),...request};
    setView('loading');
    function invalidate(){
      beforeExpiry?.();
      active=false;
      controller.abort();
      setView('stale');
    }
    function hide(){if(document.hidden){invalidate();}}
    document.addEventListener('visibilitychange',hide);
    const timeout=setTimeout(()=>controller.abort(),15000);
    async function load(installation:string){
      const response=await fetchDecision(input,session.csrfToken,controller.signal);
      if(response.status===403||response.status===401){return 'denied';}
      if(response.status===404){return 'unavailable';}
      if(response.status===409){return 'stale';}
      if(!response.ok){return 'offline';}
      try{
        const raw=await response.json();
        if(raw?.groupId!==groupId||raw?.workspaceId!==workspaceId||
           raw?.installationId!==installation||raw?.accountRevision!==session.accountRevision){return 'mismatch';}
        return validateResume(raw,{...input,installationId:installation,accountRevision:session.accountRevision});
      }catch{return 'stale';}
    }
    void load(installationId).then(result=>{
      if(!active){return;}
      if(controller.signal.aborted){throw new Error('offline');}
      if(typeof result==='string'){document.removeEventListener('visibilitychange',hide);}
      else{
        expiry=window.setTimeout(invalidate,Math.min(60_000,Date.parse(result.verifiedAt)+60_000-Date.now()));
      }
      setView(result);
    }).catch(()=>{
      document.removeEventListener('visibilitychange',hide);
      if(active){setView('offline');}
    }).finally(()=>clearTimeout(timeout));
    return ()=>{
      active=false;
      document.removeEventListener('visibilitychange',hide);
      clearTimeout(timeout);
      clearTimeout(expiry);
      controller.abort();
    };
  },[groupId,workspaceId,installationId,session,request,beforeExpiry]);
  return view;
}
function citation({sourceId,version,receiptId}:ResumeCitation){return {sourceId,version,receiptId};}

function DecisionHome({session,scope,busy,browse,recheckAccess,actions}:{
  session:LocalSessionView;scope:LocalScope;busy:boolean;browse:(selected?:ResumeCitation)=>void;recheckAccess:()=>void;
  actions:(showReview:boolean)=>ReactNode;
}){
  const [request,setRequest]=useState<{evidence?:ResumeCitation}>({});
  const opener=useRef<HTMLButtonElement>(null);
  const source=useRef<HTMLHeadingElement>(null);
  const status=useRef<HTMLParagraphElement>(null);
  const receipt=useRef<HTMLDetailsElement>(null);
  const focus=useRef(false);
  const beforeExpiry=useCallback(()=>{
    const active=document.activeElement;
    focus.current=!document.hidden&&!!active&&
      (active===source.current||active===opener.current||!!receipt.current?.contains(active));
  },[]);
  const view=useDecisionRead(session,scope,request,beforeExpiry);
  useLayoutEffect(()=>{
    if(view!=='loading'&&focus.current){
      focus.current=false;
      (source.current??opener.current??status.current)?.focus();
    }
  },[view]);
  function check(evidence?:ResumeCitation){
    focus.current=true;
    setRequest(evidence?{evidence}:{});
  }
  const result=typeof view==='object'?view:null;
  const item=result?.item;
  const missing=(field:string,value?:string)=><div><dt>{field}</dt><dd>{value??'Not recorded'}</dd></div>;
  // Keep the original shortcut for older installations without the decision endpoint.
  const showReview=view==='unavailable'||result?.requested==='SOC 2';
  return <><section className="ux-resume" aria-label="Project decision">
    <p className="ux-eyebrow">{scope.label} · {item?.content?'Selected decision':result?.coverage==='partial'?'Available decisions':'Latest decision'}</p>
    {typeof view==='string'&&<>
      <p role="status" tabIndex={-1} ref={status}>{view==='loading'?'Checking this workspace…':decisionMessages[view]}</p>
      {view==='denied'?<button disabled={busy} onClick={recheckAccess}>Recheck access</button>:
        view!=='loading'&&view!=='unavailable'&&<button disabled={busy} onClick={()=>check(request.evidence)}>Retry</button>}
    </>}
    {result?.coverage==='partial'&&<p role="status" tabIndex={-1} ref={status}>
      Some decisions could not be verified.
    </p>}
    {result?.coverage==='complete'&&!item&&<p role="status" tabIndex={-1} ref={status}>No approved decisions available to you.</p>}
    {item&&<>
      <h2>{item.decision}</h2>
      <p className="ux-why"><strong>Why</strong> {item.why}</p>
      <dl>
        {missing('Owner',item.owner)}
        {missing('Next action',item.next)}
        {missing('What changed',item.change)}
        {missing('Blocker',item.blocker)}
      </dl>
      <div className="ux-source">
        <div><strong>{item.title}</strong><br/>Version {item.version} · Decided <CheckedTime value={item.decidedAt}/></div>
        {item.content?<button ref={opener} disabled={busy} onClick={()=>check()}>Close source</button>:
          <button className="ux-primary" ref={opener} disabled={busy}
            onClick={()=>check({sourceId:item.sourceId,version:item.version,receiptId:item.receiptId})}>Open source</button>}
      </div>
      {item.content&&<article onKeyDown={event=>{if(event.key==='Escape'){check();}}}>
        <h3 tabIndex={-1} ref={source}>Source evidence</h3><p>{item.content}</p>
      </article>}
      <details ref={receipt}><summary>{item.actor==='policy'?'Automated decision':'Independent human review'} · Receipt</summary>
        <code>Receipt {item.receiptId}<br/>Source {item.sourceId}<br/>Policy revision {item.policyRevision}</code>
      </details>
    </>}
    {result&&<p className="ux-verified">Verified <CheckedTime value={result.verifiedAt}/> · Requested {result.requested} · Effective {result.effective}</p>}
    <button disabled={busy} onClick={()=>browse(item?citation(item):undefined)}>Browse knowledge <span aria-hidden="true">→</span></button>
  </section>{actions(showReview)}</>;
}
