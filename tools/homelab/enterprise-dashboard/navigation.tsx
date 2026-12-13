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

type ReadTransport=Pick<LocalAccountTransport,'searchWorkspace'|'relationships'|'readPending'|'historicalNotes'|'historicalNote'|'review'>;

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
      review:transport.review.bind(transport),
    };
  });
  return <><SavedNotes.LocalMemories placeHistory={places} scope={scope} transport={reads} initialView={section==='Graph'?'graph':'cards'}
    reviewActions={profile.workspaceReview&&scope.kind!=='personal'?scope.capabilities.filter(action=>action==='proposal:write'):undefined}/>
    {section==='Knowledge'&&profile.workspaceHistory&&<LocalHistory scope={scope} transport={reads}/>}</>;
}

function WorkspaceNavigation({profile,session,scope,choices,keyFor,choose,busy,signOut,
  transport,account,access,profiles,claims,notice,clearPrivate,recheckAccess}:WorkspaceProps){
  const [visit,setVisit]=useState(()=>crypto.randomUUID());
  const [section,setSection]=useState<Destination>('Home');
  const [panel,setPanel]=useState<'Account'|'Policies and roles'|'Agent profiles'>('Account');
  const [expanded,setExpanded]=useState(false);
  const menu=useRef<HTMLButtonElement>(null);
  const heading=useRef<HTMLHeadingElement>(null);
  const links=useRef<HTMLElement>(null);
  const readable=scope?.capabilities.includes('memory:read');
  const canReview=profile.workspaceReview && readable && scope?.kind!=='personal' && scope?.capabilities.includes('review:read');
  const canRead=choices.some(item=>item.capabilities.includes('memory:read'));
  const pick=canRead?'Choose a workspace to open your knowledge.':'You have no workspace with read access. Ask a workspace manager for access.';

  // Store only an opaque entry in history. Switching scope destroys the map.
  // Nested note history retains the enclosing entry and its own Back behavior.
  const places=useRef(SavedNotes.createHistory());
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
  function go(next:Destination){
    if(busy){return;}
    if(section!==next){
      const entry=crypto.randomUUID();
      pages.current.set(entry,next);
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

  function homePage(){
    return <>
      <section className="ux-welcome">
        <p>{profile.installationLabel}</p>
        <h2>{scope?.label??(canRead?'Choose a workspace':'Workspace access')}</h2>
        {readable?<><p>Find a saved note or explore connections between memories in this workspace.</p>
          <button className="ux-primary" disabled={busy} onClick={()=>go('Knowledge')}>Browse knowledge <span aria-hidden="true">→</span></button>
        </>:<p>{scope?'You can manage this workspace in Settings. Reading its memories requires separate access.':pick}</p>}
      </section>
      <div className="ux-actions">
        {readable&&<button disabled={busy} onClick={()=>go('Graph')}>Explore graph<small>See how workspace notes connect.</small></button>}
        {canReview&&<button disabled={busy} onClick={()=>go('Review')}>Check review queue<small>Inspect submissions for independent review.</small></button>}
        <button disabled={busy} onClick={()=>go('Settings')}>Account settings<small>Manage access, devices and recovery codes.</small></button>
      </div>
      {claims}
      {notice&&<p role="status">{notice}</p>}
    </>;
  }

  function content(){
    if(section==='Home'){return homePage();}
    if(section==='Settings'){
      return <>
        <div role="group" aria-label="Settings sections" className="ux-tabs">
          {(['Account','Policies and roles','Agent profiles'] as const).map(name=>
            (name!=='Agent profiles'||profiles)&&<button key={name} aria-pressed={panel===name} disabled={busy}
              onClick={()=>{if(name!==panel){clearPrivate();setPanel(name);}}}>{name}</button>)}
        </div>
        {panel==='Account'?account:<><p role="status">{notice}</p>{panel==='Agent profiles'?profiles:access}</>}
      </>;
    }
    if(section==='Connections'){
      return <section className="ux-info"><h2>Connected devices</h2>
        <p>Open Settings to check enrolled devices, review permissions or connect a device. Live connection diagnostics are unavailable.</p>
        <button disabled={busy} onClick={()=>go('Settings')}>Open account settings</button>
      </section>;
    }
    if(!scope||!readable){return <p role="status">{scope?'You do not have read access in this workspace.':pick}</p>;}
    if(section==='Apps'){return <p className="ux-info">Workspace apps are unavailable on this installation. You can still use Knowledge and Graph.</p>;}
    if(section==='Review'){
      return canReview?<LocalReviewQueue scope={scope} review={transport.review.bind(transport)}
        canApprove={scope.capabilities.includes('review:approve')}/>:<p role="status">The review queue is unavailable with your current access in this workspace.</p>;
    }
    if(section==='Graph'&&profile.workspaceHistory){
      return <div className="ux-graph">
        <WorkspaceKnowledge scope={scope} transport={transport}>{null}</WorkspaceKnowledge>
      </div>;
    }
    return <WorkspaceReader key={visit} scope={scope} profile={profile} section={section}
      places={places.current} transport={transport} recheckAccess={recheckAccess}/>;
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
        <button disabled={busy} onClick={signOut}>Sign out</button>
      </header>
      <main id="content" tabIndex={-1}>
        <h1 ref={heading} tabIndex={-1}>{section}</h1>
        {content()}
      </main>
    </div>
  </div>;
}
