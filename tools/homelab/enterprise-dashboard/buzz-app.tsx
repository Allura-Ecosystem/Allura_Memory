// Only the isolated development fixture provides this same-origin endpoint.
type BuzzAction='read'|'enable'|'disable'|'prepare'|'open';
type BuzzView={enabled:boolean;available:boolean;manage:boolean;ticket:string;checkedAt:string};
type BuzzState=BuzzView|'loading'|'unavailable'|'uncertain'|'stale'|'denied'|'client';

function WorkspaceApps({scope,session,busy,recheckAccess,unconfirmed}:{
  scope:LocalScope;session:LocalSessionView;busy:boolean;recheckAccess:()=>void;unconfirmed:{current:Set<string>};
}){
  const marker=JSON.stringify([scope.groupId,scope.workspaceId]);
  const [view,setView]=useState<BuzzState>('loading');
  const [notice,setNotice]=useState('');
  const [change,setChange]=useState<'enable'|'disable'|null>(null);
  const active=useRef<AbortController|null>(null);
  const expires=useRef<number|undefined>(undefined);
  const target=useRef<HTMLParagraphElement>(null);
  const focus=useRef(false);
  const confirm=useRef<HTMLButtonElement>(null);
  const messages={
    loading:'Checking Buzz…',
    stale:'This check is out of date. Check Buzz again.',
    client:'Buzz couldn’t verify this launch. Check Buzz and try again.',
    denied:'We couldn’t verify access. Check your sign-in and contact your workspace manager.',
    unavailable:'Workspace apps are unavailable. Ask your administrator to verify the Buzz app and workspace setup.',
    uncertain:'The outcome is unconfirmed. Check Buzz and refresh the workspace status before trying again.',
  };
  function clear(){
    active.current?.abort();
    active.current=null;
    clearTimeout(expires.current);
  }
  function invalidate(){
    clear();
    setChange(null);
    setNotice('');
    setView(previous=>unconfirmed.current.has(marker)?'uncertain':previous==='denied'?'denied':'stale');
  }
  async function run(action:Exclude<BuzzAction,'open'>,prior?:BuzzView){
    if(active.current||document.hidden){return;}
    clear();
    setChange(null);
    setNotice('');
    setView('loading');
    focus.current=!!prior||view!=='loading';
    const controller=new AbortController();
    active.current=controller;
    const timeout=setTimeout(()=>controller.abort(),15_000);
    const {groupId,workspaceId}=scope;
    async function send(step:BuzzAction,ticket?:string):Promise<BuzzView>{
      if(controller.signal.aborted||document.hidden){throw new Error('stale');}
      if(step==='enable'||step==='disable'||step==='open'){unconfirmed.current.add(marker);}
      const requestId=crypto.randomUUID();
      const response=await fetch('/auth/local/workspace/buzz',{
        method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal:controller.signal,
        headers:{'content-type':'application/json','x-allura-csrf':session.csrfToken},
        body:JSON.stringify({groupId,workspaceId,requestId,action:step,...(ticket?{ticket}:{})}),
      });
      if(response.status===401||response.status===403){throw new Error('denied');}
      if(response.status===409){throw new Error('precondition');}
      if(response.status===424){throw new Error('client');}
      if(!response.ok){throw new Error('unavailable');}
      const data=await response.json();
      const now=Date.now(),checked=Date.parse(data?.checkedAt);
      if(!data||Object.keys(data).sort().join(',')!==
          'accountRevision,action,available,checkedAt,enabled,groupId,installationId,manage,requestId,ticket,workspaceId'||
         data.action!==step||data.requestId!==requestId||data.groupId!==groupId||data.workspaceId!==workspaceId||
         !session.installation||data.installationId!==session.installation.installationId||
         data.accountRevision!==session.accountRevision||typeof data.ticket!=='string'||
         !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(data.ticket)||
         ![data.enabled,data.available,data.manage].every(flag=>typeof flag==='boolean')||
         !(checked<=now&&checked>now-60_000)||new Date(checked).toISOString()!==data.checkedAt||
         (step!=='read'&&data.enabled!==(step!=='disable'))||
         ((step==='prepare'||step==='open')&&!data.available)||controller.signal.aborted){
        throw new Error('stale');
      }
      return data;
    }
    try{
      let next=await send(action,prior?.ticket);
      if(action==='prepare'){
        if(active.current!==controller){return;}
        next=await send('open',next.ticket);
      }
      if(active.current!==controller){return;}
      if(controller.signal.aborted||document.hidden){throw new Error('stale');}
      unconfirmed.current.delete(marker);
      setView(next);
      if(action==='prepare'){setNotice('Buzz opened in the verified community.');}
      expires.current=window.setTimeout(invalidate,Date.parse(next.checkedAt)+60_000-Date.now());
    }catch(error){
      if(active.current!==controller){return;}
      const code=error instanceof Error?error.message:'';
      if(code==='denied'||code==='client'||code==='precondition'){
        unconfirmed.current.delete(marker);
        setView(code==='precondition'?'stale':code);
      }else{
        setView(unconfirmed.current.has(marker)?'uncertain':code==='stale'?'stale':'unavailable');
      }
    }finally{
      clearTimeout(timeout);
      if(active.current===controller){active.current=null;}
    }
  }
  useLayoutEffect(()=>{
    if(unconfirmed.current.has(marker)){setView('uncertain');}
    else if(!document.hidden){void run('read');}else{invalidate();}
    function hidden(){if(document.hidden){invalidate();}}
    document.addEventListener('visibilitychange',hidden);
    window.addEventListener('pagehide',invalidate);
    return ()=>{
      clear();
      document.removeEventListener('visibilitychange',hidden);
      window.removeEventListener('pagehide',invalidate);
    };
  },[scope,session]);
  useLayoutEffect(()=>{
    if(focus.current&&view!=='loading'){focus.current=false;target.current?.focus();}
  },[view]);
  useLayoutEffect(()=>{if(change){confirm.current?.focus();}},[change]);
  function cancel(){setChange(null);target.current?.focus();}
  const ready=typeof view==='object';
  return <section aria-label="Buzz" className="ux-buzz" onKeyDown={event=>{
    if(change&&event.key==='Escape'){event.preventDefault();cancel();}
  }}>
    <p className="ux-eyebrow">{scope.label} · Optional app</p>
    <h2>Buzz</h2>
    <p role="status" ref={target} tabIndex={-1}>
      {ready?<><strong>{view.enabled?'On':'Off'}</strong> · {view.available?
        notice||'Opening Buzz requires separate community access.':
        'Buzz is unavailable. Ask your administrator to verify the app and workspace setup.'}</>:messages[view]}
    </p>
    <p>Allura works without Buzz. Opening it shares no memories, messages or sign-in details.</p>
    <div aria-busy={view==='loading'}>
      {ready&&change?<div role="group" aria-label="Confirm Buzz change">
        <p>{change==='enable'?'Allow members with separate Buzz access to open it from this workspace?':
          'Stop everyone in this workspace from opening Buzz through Allura?'}</p>
        <button ref={confirm} className="ux-primary" disabled={busy} onClick={()=>void run(change,view)}>
          {change==='enable'?'Confirm enable':'Confirm disable'}
        </button>
        <button onClick={cancel}>Cancel</button>
      </div>:<>
        {ready&&view.enabled&&view.available&&<button className="ux-primary" disabled={busy}
          onClick={()=>void run('prepare',view)}>Open Buzz</button>}
        {ready&&view.manage&&(view.available||view.enabled)&&<button disabled={busy}
          onClick={()=>setChange(view.enabled?'disable':'enable')}>{view.enabled?'Disable Buzz':'Enable Buzz'}</button>}
        <button disabled={busy||view==='loading'} onClick={view==='denied'?recheckAccess:()=>void run('read')}>
          {view==='denied'?'Recheck access':'Check Buzz status'}
        </button>
      </>}
    </div>
  </section>;
}
