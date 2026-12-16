// Embedded in the pilot's local-account module by prepare.py.
import {AlluraBrand} from './allura-brand.tsx';
import {useLayoutEffect,type ReactNode} from 'react';

// Preparation inserts the static stylesheet as a string literal.
function useWorkspaceStyles(enabled:boolean){
  useLayoutEffect(()=>{
    if(!enabled){return;}
    const styles=new CSSStyleSheet();
    styles.replaceSync(WORKSPACE_STYLES);
    document.adoptedStyleSheets=[...document.adoptedStyleSheets,styles];
    return ()=>{document.adoptedStyleSheets=document.adoptedStyleSheets.filter(sheet=>sheet!==styles);};
  },[enabled]);
}

const destinations = ['Home','Knowledge','Graph','Review','Apps','Connections','Settings'] as const;
type Destination = typeof destinations[number];
type WorkspaceProps = {
  profile:LocalProfile;
  pendingApp:{current:Set<string>};
  session:LocalSessionView;
  scope:LocalScope|undefined;
  choices:LocalScope[];
  keyFor:(scope:LocalScope)=>string;
  choose:(key:string)=>void;
  busy:boolean;
  signOut:()=>void;
  transport:LocalAccountTransport;
  account:ReactNode;
  access:ReactNode;
  profiles:ReactNode;
  claims:ReactNode;
  notice:string;
  clearPrivate:()=>void;
  recheckAccess:()=>void;
};

type ReadTransport=Pick<LocalAccountTransport,'searchWorkspace'|'relationships'|'readPending'|'historicalNotes'|'historicalNote'|'recordMeaning'|'review'>;

function WorkspaceReader({profile,scope,section,transport,places,recheckAccess}:
  Pick<WorkspaceProps,'profile'|'transport'|'recheckAccess'>&{
    scope:LocalScope;section:Destination;places:ReturnType<typeof SavedNotes.createHistory>;
  }){
  // Both panels share this visit. Only a denial in the mounted visit can
  // invalidate the workspace. Successful reads and mutations stay upstream.
  const generation=useRef(0);
  useLayoutEffect(()=>()=>{generation.current++;},[]);
  const [reads]=useState<ReadTransport>(():ReadTransport=>{
    async function guard<T,>(pending:Promise<T>){
      const started=generation.current;
      try{return await pending;}
      catch(error){
        if(started===generation.current&&error instanceof LocalAccountError&&['denied','unauthorized','stale'].includes(error.outcome)){
          generation.current++;
          places.clear();
          recheckAccess();
        }
        throw error;
      }
    }
    return {
      searchWorkspace:(...args)=>guard(transport.searchWorkspace(...args)),
      relationships:(...args)=>guard(transport.relationships(...args)),
      readPending:(...args)=>guard(transport.readPending(...args)),
      historicalNotes:(...args)=>guard(transport.historicalNotes(...args)),
      historicalNote:(...args)=>guard(transport.historicalNote(...args)),
      recordMeaning:(...args)=>guard(transport.recordMeaning(...args)),
      review:transport.review.bind(transport),
    };
  });
  if(section==='Graph'&&profile.workspaceHistory){
    return <div className="ux-graph">
      <p>The workspace explorer searches only saved notes and imported history.</p>
      <WorkspaceKnowledge scope={scope} transport={reads}>{null}</WorkspaceKnowledge>
    </div>;
  }
  return <><SavedNotes.LocalMemories placeHistory={places} scope={scope} transport={reads} initialView={section==='Graph'?'graph':'cards'}
    reviewActions={profile.workspaceReview&&scope.kind!=='personal'?scope.capabilities.filter(action=>action==='proposal:write'):undefined}/>
    {section==='Knowledge'&&profile.workspaceHistory&&<LocalHistory scope={scope} transport={reads}/>}</>;
}

function WorkspaceNavigation({profile,pendingApp,session,scope,choices,keyFor,choose,busy,signOut,
  transport,account,access,profiles,claims,notice,clearPrivate,recheckAccess}:WorkspaceProps){
  const [visit,setVisit]=useState(()=>crypto.randomUUID());
  const [section,setSection]=useState<Destination>('Home');
  const [panel,setPanel]=useState<'Account'|'Memory policy'|'Policies and roles'|'Agent profiles'>('Account');
  const [expanded,setExpanded]=useState(false);
  const [signingOut,setSigningOut]=useState(false);
  const menu=useRef<HTMLButtonElement>(null);
  const heading=useRef<HTMLHeadingElement>(null);
  const links=useRef<HTMLElement>(null);
  const readable=scope?.capabilities.includes('memory:read');
  const canReview=profile.workspaceReview && readable && scope?.kind!=='personal' && scope?.capabilities.includes('review:read');
  const appsEnabled=document.documentElement.dataset.clientConsent===(nativeInventory?'v2':'v1');
  const canRead=choices.some(item=>item.capabilities.includes('memory:read'));
  const pick=canRead?'Choose a workspace to open your knowledge.':'You have no workspace with read access. Ask a workspace manager for access.';

  // Store only an opaque entry in history. Switching scope destroys the map.
  // Nested note history retains the enclosing entry and its own Back behavior.
  const places=useRef(SavedNotes.createHistory());
  const selections=useRef(new Map<string,ResumeCitation>());
  const pages=useRef(new Map<string,Destination>());
  const deferred=useRef<Destination|null>(null);
  function show(next:Destination){
    setExpanded(false);
    const entry=history.state?.workspacePage;
    if(pages.current.has(entry)){setVisit(entry);}
    if(section!==next){
      clearPrivate();
      setSection(next);
      setPanel('Account');
    }else if(visit===entry){heading.current?.focus();}
  }
  function go(next:Destination,selected?:ResumeCitation){
    if(busy){return;}
    if(section!==next){
      const entry=crypto.randomUUID();
      pages.current.set(entry,next);
      const selectedItem=selected??(section==='Knowledge'||section==='Graph'?selections.current.get(visit):undefined);
      if(selectedItem&&(next==='Knowledge'||next==='Graph')){selections.current.set(entry,selectedItem);}
      history.pushState({workspacePage:entry},'');
    }
    show(next);
  }
  useLayoutEffect(()=>{
    pages.current.set(visit,'Home');
    history.replaceState({workspacePage:visit},'');
  },[]);
  useEffect(()=>{
    function back(event:PopStateEvent){
      const next=pages.current.get(event.state?.workspacePage)??'Home';
      deferred.current=busy?next:null;
      if(!busy && (next!==section||event.state?.workspacePage!==visit)){show(next);}
    }
    if(!busy && deferred.current){
      const next=deferred.current;
      deferred.current=null;
      // A one-time result may have appeared while Back was pending.
      // Stay here until the next explicit navigation, with no secret in history.
      const revealed=heading.current?.parentElement?.querySelector(
        'code[aria-label="Invitation proof"],code[aria-label="Device credential"],[aria-label="Desktop access"] > div > code,ol > li > code');
      if(next!==section && revealed){
        const entry=crypto.randomUUID();
        pages.current.set(entry,section);
        setVisit(entry);
        history.pushState({workspacePage:entry},'');
      }else if(next!==section){show(next);}
    }
    window.addEventListener('popstate',back);
    return ()=>window.removeEventListener('popstate',back);
  });
  useLayoutEffect(()=>{heading.current?.focus();},[section]);
  useLayoutEffect(()=>{
    if(expanded){links.current?.querySelector<HTMLButtonElement>('[aria-current]')?.focus();}
  },[expanded]);
  useEffect(()=>{
    const desktop=window.matchMedia('(min-width: 961px)');
    const resize=()=>{if(desktop.matches){setExpanded(false);}};
    desktop.addEventListener('change',resize);
    return ()=>desktop.removeEventListener('change',resize);
  },[]);

  const placeholder=choices.length?'Choose a workspace':'No readable workspace';
  const labels=choices.map(item=>{
    const peers=choices.filter(other=>other.label===item.label);
    const tenant=item.display?.tenantLabel??item.groupId;
    const suffix=item.capabilities.includes('memory:read')?'':' (management only)';
    return (item.label+(peers.length>1?' · '+tenant:'')+suffix).trim().replace(/\s+/g,' ');
  });
  // Reserve even literal labels that happen to look like generated ones.
  // Qualify every collision with its own immutable key, regardless of order.
  const reserved=new Set([placeholder,...labels]);
  const options=choices.map((item,index)=>{
    const base=labels[index]!;
    let name=base;
    if(base===placeholder||labels.indexOf(base)!==labels.lastIndexOf(base)){
      name=base+' · '+keyFor(item);
      while(reserved.has(name)){name+=' ·';}
    }
    return <option key={keyFor(item)} value={keyFor(item)}>{name}</option>;
  });

  function recheckWorkspace(){
    places.current.clear();
    selections.current.clear();
    try{sessionStorage.removeItem('allura.workspace.preference');}catch{/* Preference storage may be disabled. */}
    recheckAccess();
  }
  function homeActions(showReview:boolean){
    return <div className="ux-actions">
      {readable&&<button disabled={busy} onClick={()=>go('Graph')}>Explore graph<small>See how workspace notes connect.</small></button>}
      {canReview&&showReview&&<button disabled={busy} onClick={()=>go('Review')}>Check review queue<small>Inspect submissions for independent review.</small></button>}
      <button disabled={busy} onClick={()=>go('Settings')}>Account settings<small>Manage access, devices and recovery codes.</small></button>
    </div>;
  }
  function homePage(){
    return <>
      {scope&&readable?<DecisionHome key={visit} session={session} scope={scope} busy={busy} browse={selected=>go('Knowledge',selected)}
        recheckAccess={recheckWorkspace} actions={homeActions}/>:<>
        <section className="ux-welcome">
          <p>{profile.installationLabel}</p>
          <h2>{scope?.label??(canRead?'Choose a workspace':'Workspace access')}</h2>
          <p>{scope?'You can manage this workspace in Settings. Reading its memories requires separate access.':pick}</p>
        </section>
        {homeActions(false)}
      </>}
      {claims}
      {notice&&<p role="status">{notice}</p>}
    </>;
  }

  function content(){
    if(signingOut){return <p role="status">Signing out…</p>;}
    if(section==='Home'){return homePage();}
    if(section==='Settings'){
      return <>
        <div role="group" aria-label="Settings sections" className="ux-tabs">
          {(['Account','Memory policy','Policies and roles','Agent profiles'] as const).map(name=>
            (name!=='Agent profiles'||profiles)&&<button key={name} aria-pressed={panel===name} disabled={busy}
              onClick={()=>{if(name!==panel){clearPrivate();setPanel(name);}}}>{name}</button>)}
        </div>
        {panel==='Account'?<>
          {appsEnabled&&<AppRecovery key={visit} session={session} busy={busy} recheckAccess={recheckWorkspace}/>}
          {account}</>:panel==='Memory policy'?
          scope&&readable?<MemoryPolicy session={session} scope={scope} busy={busy} recheckAccess={recheckWorkspace}/>:
            <p role="status">{scope?'Read access is required. Ask the workspace owner.':pick}</p>:
          <><p role="status">{notice}</p>{panel==='Agent profiles'?profiles:access}</>}
      </>;
    }
    if(section==='Connections'){
      const unique=scope&&session.scopes.filter(item=>keyFor(item)===keyFor(scope)).length===1;
      if(scope&&readable&&unique&&profile.workspaceGrants){
        return <>
          {appsEnabled&&<ConnectedApps key={visit} scope={scope} session={session} busy={busy} recheckAccess={recheckWorkspace}/>}
          <WorkspaceConnections key={'native-'+visit} session={session} scope={scope} transport={transport}
          busy={busy} recheckAccess={recheckWorkspace} settings={()=>go('Settings')}/></>;
      }
      return <section className="ux-info">
        <p role="status">{!scope?pick:!readable?'You do not have read access in this workspace.':
          !unique?'Workspace access is ambiguous.':'Workspace registrations are unavailable on this installation.'}</p>
        {scope&&!unique&&<button disabled={busy} onClick={recheckWorkspace}>Recheck access</button>}
        <button disabled={busy} onClick={()=>go('Settings')}>Open account settings</button>
      </section>;
    }
    if(!scope||!readable){return <p role="status">{scope?'You do not have read access in this workspace.':pick}</p>;}
    if(section==='Apps'){
      if(!profile.workspaceGrants||session.scopes.filter(item=>keyFor(item)===keyFor(scope)).length!==1){
        return <p className="ux-info">Workspace apps are unavailable on this installation. You can still use Knowledge and Graph.</p>;
      }
      return <WorkspaceApps key={visit} unconfirmed={pendingApp} session={session} scope={scope} busy={busy} recheckAccess={recheckWorkspace}/>;
    }
    if(section==='Review'){
      return canReview?<LocalReviewQueue scope={scope} review={transport.review.bind(transport)}
        canApprove={scope.capabilities.includes('review:approve')}/>:<p role="status">The review queue is unavailable with your current access in this workspace.</p>;
    }
    return <>
      <DecisionCards key={visit} graph={section==='Graph'} session={session} scope={scope} busy={busy}
        selected={selections.current.get(visit)} remember={ref=>{if(ref){selections.current.set(visit,ref);}else{selections.current.delete(visit);}}}
        showGraph={ref=>go('Graph',ref)} recheckAccess={recheckWorkspace}/>
      <h2>Saved notes{profile.workspaceHistory?' and history':''}</h2>
      <WorkspaceReader key={'notes-'+visit} scope={scope} profile={profile} section={section}
        places={places.current} transport={transport} recheckAccess={recheckWorkspace}/>
    </>;
  }

  return <div className="ux-shell">
    <a className="skip" href="#content" onClick={event=>{
      event.preventDefault();
      document.getElementById('content')?.focus();
    }}>Skip to content</a>
    <div className="ux-rail" onKeyDown={event=>{
      if(expanded&&event.key==='Escape'){
        event.preventDefault();
        event.stopPropagation();
        setExpanded(false);
        requestAnimationFrame(()=>menu.current?.focus());
      }
    }}>
      <button className="ux-brand" disabled={busy} onClick={()=>go('Home')} aria-label="Allura Home"><AlluraBrand/></button>
      <button ref={menu} className="ux-menu" aria-expanded={expanded} aria-controls="workspace-links"
        onClick={()=>setExpanded(!expanded)}>Menu · {section}</button>
      <nav ref={links} id="workspace-links" aria-label="Workspace navigation" data-expanded={expanded}>
        {destinations.map(name=><button key={name} disabled={busy} onClick={()=>go(name)}
          aria-current={name===section?'page':undefined}>{name}</button>)}
      </nav>
    </div>
    <div className="ux-body">
      <header className="ux-bar">
        <label>Workspace<select aria-label="Workspace" value={scope?keyFor(scope):''} disabled={busy||!choices.length}
          onChange={event=>choose(event.target.value)}>
          {!scope&&<option value="" disabled>{placeholder}</option>}
          {options}
        </select></label>
        <strong>{session.self.displayName}</strong>
        <button disabled={busy} onClick={()=>{setSigningOut(true);signOut();}}>Sign out</button>
      </header>
      <main id="content" tabIndex={-1}>
        <h1 ref={heading} tabIndex={-1}>{section}</h1>
        {content()}
      </main>
    </div>
  </div>;
}

const policyGuidance:Record<typeof policyReasons[number],string>={
  'historical automation':'Earlier automatic approval. Kept in history. No action needed.',
  'awaiting submission':'Waiting privately. Submit only if you want reviewers to see this version.',
  'independent review':'Submitted. An independent reviewer decides next.',
  'unscored':'No score at capture. These saves stay on hold. If new saves also lack scores, ask the operator to check scoring.',
  'current score unavailable':'The current score could not be verified. Earlier approvals are hidden from results. Check scoring and try again.',
  'current score below threshold':'The current score is too low. Earlier approvals can return to results when eligible again under this policy.',
  'below threshold':'The score was too low at capture. These saves stay on hold even if scoring improves. Check the source before choosing review.',
  'needs evidence':'More evidence requested. Check the original source.',
  correction:'Correction held. Verify the new version before review.',
  ineligible:'Held for review. Check source permissions.',
  disabled:'Held. Check folder consent.',
};

function MemoryPolicy({session,scope,busy,recheckAccess}:Pick<WorkspaceProps,'session'|'busy'|'recheckAccess'>&{scope:LocalScope}){
  const [state,setState]=useState<PolicySummary|DecisionIssue|'loading'|'checking'|'unknown'>('loading');
  const [selection,select]=useState<ResumeMode>();
  const [preview,show]=useState(false);
  const [notice,setNotice]=useState('');
  const resultFocus=useRef(false);
  const status=useRef<HTMLParagraphElement>(null);
  useLayoutEffect(()=>{
    if(resultFocus.current&&state!=='loading'&&state!=='checking'){
      resultFocus.current=false;
      status.current?.focus();
    }
  },[state]);
  const changeButton=useRef<HTMLButtonElement>(null);
  const cancelButton=useRef<HTMLButtonElement>(null);
  const current=useRef<AbortController|null>(null);
  const expiry=useRef<number|undefined>(undefined);
  const {groupId,workspaceId}=scope;
  const installationId=session.installation?.installationId;
  function clear(){
    current.current?.abort();
    current.current=null;
    clearTimeout(expiry.current);
    setNotice('');
    show(false);
    select(undefined);
  }
  async function load(change?:PolicyRequest['change'],reconcile=false,explicit=true){
    resultFocus.current=explicit;
    clear();
    if(!installationId||document.hidden){setState('stale');return;}
    const controller=new AbortController();
    current.current=controller;
    setState(reconcile?'checking':'loading');
    const request={groupId,workspaceId,requestId:crypto.randomUUID(),...(!reconcile&&change?{change}:{})};
    const timer=setTimeout(()=>controller.abort(),15000);
    try{
      const response=await fetch('/auth/local/workspace/memory-policy',{method:'POST',credentials:'same-origin',cache:'no-store',
        redirect:'error',headers:{'content-type':'application/json','x-allura-csrf':session.csrfToken},
        body:JSON.stringify(request),signal:controller.signal});
      if(current.current!==controller){return;}
      if(response.status===401||response.status===403){setState('denied');return;}
      if(response.status===409){setState('stale');return;}
      if(response.status===404||response.status===405){setState('unavailable');return;}
      if(!response.ok){throw new Error('unknown');}
      const value=validatePolicy(await response.json(),{...request,installationId,accountRevision:session.accountRevision});
      if(current.current!==controller){return;}
      if(controller.signal.aborted){throw new Error('unknown');}
      if(change){
        const same=value.effective===change.mode&&(value.revision===change.revision+1||value.revision===change.revision);
        if(!same&&!reconcile){throw new Error('unknown');}
        setNotice(reconcile?'Current settings checked. No change was retried.':'Memory policy saved.');
      }
      select(value.requested);
      setState(value);
      expiry.current=window.setTimeout(()=>{clear();setState('stale');},Date.parse(value.verifiedAt)+60000-Date.now());
    }catch{
      if(current.current!==controller){return;}
      if(change&&!reconcile){void load(change,true);}
      else{setState(reconcile?'unknown':'offline');}
    }finally{clearTimeout(timer);}
  }
  useLayoutEffect(()=>{
    void load(undefined,false,false);
    function hide(){if(document.hidden){clear();setState('stale');}}
    document.addEventListener('visibilitychange',hide);
    return ()=>{clear();document.removeEventListener('visibilitychange',hide);};
  },[groupId,workspaceId,session]);
  useLayoutEffect(()=>{if(preview){cancelButton.current?.focus();}},[preview]);
  function cancel(){show(false);requestAnimationFrame(()=>changeButton.current?.focus());}
  const messages={
    loading:'Checking memory policy…',checking:'Checking whether this was saved…',
    unknown:'We couldn’t confirm the change. Check the current policy before trying again.',
    stale:'These settings may have changed. Check the current policy.',
    denied:'Owner access could not be verified. Check your permissions or sign in again.',
    unavailable:'Memory policy is unavailable here. Choose an enrolled workspace or contact the operator.',
    offline:'We couldn’t verify this workspace. Check your connection and try again.',mismatch:'Check your workspace selection.',
  };
  if(typeof state==='string'){
    return <section className="ux-info"><p role="status" ref={status} tabIndex={-1}>{messages[state]}</p>
      {state==='denied'?<button disabled={busy} onClick={recheckAccess}>Recheck access</button>:
        !['loading','checking'].includes(state)&&<button disabled={busy} onClick={()=>void load()}>Check current policy</button>}
    </section>;
  }
  const held=state.effective==='Held';
  const impact={
    Auto:'Allura can approve new routine memories that meet this folder’s scoring rule. Other saves stay on hold.',
    'SOC 2':'Submitting shares the exact version with authorized reviewers. It enters approved results only after a different authorized person approves it.',
  };
  return <section className="ux-policy ux-info" aria-label="Memory policy" onKeyDown={event=>{
    if(preview&&event.key==='Escape'){event.preventDefault();cancel();}
  }}>
    <h2>{scope.label}</h2>
    <p>Source folder · {state.folder}</p>
    <p role="status" ref={status} tabIndex={-1}>{notice} Requested {state.requested} · Effective {state.effective} · Revision {state.revision}</p>
    <p>{held?'Activation was interrupted. Confirm the current choice to finish.':impact[state.requested]}</p>
    {preview&&selection?<section aria-label="Confirm memory policy">
      <h3>Use {selection} for future saves?</h3>
      <p>{impact[selection]}</p>
      {selection==='SOC 2'&&<p>Earlier automated approvals leave approved results.</p>}
      <p>Older holds stay on hold. Previous automated approvals won’t return after a switch. Independent approvals keep their original attribution.</p>
      <div className="ux-policy-buttons">
        <button ref={cancelButton} disabled={busy} onClick={cancel}>Cancel</button>
        <button className="ux-primary" disabled={busy} onClick={()=>void load({mode:selection,revision:state.revision,
          confirmation:state.confirmation})}>Confirm {selection}</button>
      </div>
    </section>:<>
      <fieldset disabled={busy||held}>
        <legend>How should Allura handle new memories?</legend>
        {(['Auto','SOC 2'] as const).map(mode=><label key={mode}>
          <input type="radio" name="future-memory" value={mode} checked={selection===mode} onChange={()=>select(mode)}/>
          <span><strong>{mode}</strong> {impact[mode]}</span>
        </label>)}
      </fieldset>
      <div className="ux-policy-buttons">
        <button className="ux-primary" ref={changeButton} disabled={busy||!selection||(!held&&selection===state.requested)}
          onClick={()=>show(true)}>Review change</button>
        <button disabled={busy} onClick={()=>void load()}>Check current policy</button>
      </div>
    </>}
    <h3>Bahari · Private summary</h3>
    {held?<p>Finish activation to check exceptions.</p>:
      state.summary==='unavailable'?<p>Bahari is unavailable. Check again later. You can still change the policy.</p>:
      state.summary==='partial'?<p>Bahari couldn’t verify every item. Counts are hidden. Check again later.</p>:state.groups.length?
      <ul>{state.groups.map(group=><li key={group.reason}><strong>{group.count}</strong> · {policyGuidance[group.reason]}</li>)}</ul>:
      <p>No verified exceptions for this folder.</p>}
  </section>;
}
