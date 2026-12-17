// The composer selects exactly one wire contract. An abbreviated or malformed
// successor reply must never switch the client back to the pilot reader.
const nativeInventory=false;
type InventoryRow=LocalMachineRow&{occupiesSlot?:boolean;grantCount?:number};
type Inventory={rows:InventoryRow[];grantDetails?:'omitted-size';capacity?:{occupied:number;allowed:number;full:boolean}};
function inventoryReader(raw:unknown):Inventory{
  return {rows:readLocalMachines(raw,true)};
}

// A short, random display reference follows the exact device across refresh
// and account recovery in this session. It never selects a mutation target.
const registrationRefs=new WeakMap<LocalSessionView,Map<string,string>>();
function sameInventoryOwner(session:LocalSessionView,current:LocalSessionView){
  return session.state==='ready'&&current.state==='ready'&&session.csrfToken===current.csrfToken&&
    session.self.loginName===current.self.loginName&&session.accountRevision===current.accountRevision&&
    !!session.installation&&session.installation.installationId===current.installation?.installationId&&
    session.installation.profileDigest===current.installation.profileDigest;
}
function registrationRef(session:LocalSessionView,id:string){
  if(!nativeInventory){return '';}
  const refs=registrationRefs.get(session)??new Map<string,string>();
  if(!registrationRefs.has(session)){registrationRefs.set(session,refs);}
  const existing=refs.get(id);
  if(existing){return existing;}
  const used=new Set(refs.values());
  let ref:string;
  do{ref=String(100000+crypto.getRandomValues(new Uint32Array(1))[0]!%900000);}while(used.has(ref));
  refs.set(id,ref);
  return ref;
}

function registrationLabel(row:InventoryRow,session:LocalSessionView){
  const {label}=row;
  if(!label.trim()||label.includes(session.csrfToken)||label.includes(row.groupId)||
     session.scopes.some(scope=>label.includes(scope.groupId))||
     /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|[a-f0-9]{64}/i.test(label)||
     /(?:^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/u.test(label)||
     new TextEncoder().encode(label).length>80||/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(label)){
    throw new Error('invalid registration label');
  }
  return /\ballura-[a-z0-9-]+/i.test(label)?'Device':label;
}

async function readInventory(session:LocalSessionView,transport:LocalAccountTransport,active:()=>boolean){
  const started=Date.now();
  const check=()=>{if(!active()||document.hidden){throw new LocalAccountError('stale');}};
  // No principal is returned on the inventory itself. Bracket every read
  // with a fresh identity, scope and session comparison.
  async function currentSession(){
    check();
    const fresh=readLocalSession(await transport.request('/auth/local/session'),'allura-local-display-v1');
    check();
    if(!sameInventoryOwner(session,fresh)||JSON.stringify(fresh.scopes)!==JSON.stringify(session.scopes)){
      throw new LocalAccountError('denied');
    }
    const now=Date.now(),checked=Date.parse(fresh.checkedAt!);
    const expires=Math.min(Date.parse(fresh.idleExpiresAt),Date.parse(fresh.absoluteExpiresAt));
    if(!(checked<=now&&checked>now-60_000&&expires>now)){throw new LocalAccountError('stale');}
    return {checkedAt:fresh.checkedAt!,until:Math.min(expires,checked+60_000)};
  }
  const before=await currentSession();
  const raw=await transport.request('/auth/local/machines');
  const after=await currentSession();
  const inventory=inventoryReader(raw);
  const now=Date.now();
  let until=Math.min(before.until,after.until,started+60_000);
  const seen=new Set<string>();
  const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  for(const row of inventory.rows){
    const {machineId,credentialCeiling,grants,status,expiresAt}=row;
    const count=inventory.grantDetails?row.grantCount:grants?.length;
    if(!uuid.test(machineId)||seen.has(machineId)||!uuid.test(row.workspaceId)||
       !/^allura-[a-z0-9][a-z0-9-]{0,79}$/.test(row.groupId)||typeof status!=='string'||
       (status!=='current'&&row.ceiling.length)||(row.ceiling.length&&!row.ceiling.includes('memory:read'))||
       !credentialCeiling?.includes('memory:read')||count===undefined||row.generation<=count||
       [row,...grants??[]].some(item=>item.ceiling.some(action=>!credentialCeiling.includes(action)))){
      throw new Error('invalid registration');
    }
    seen.add(machineId);
    if(expiresAt!=='until-revoked'){
      const end=Date.parse(expiresAt);
      if(new Date(end).toISOString()!==expiresAt||(status==='expired'&&end>now)){throw new Error('invalid expiry');}
      if(nativeInventory&&status==='current'){until=Math.min(until,end);}
    }
  }
  if(now<started||until<=now||after.checkedAt<before.checkedAt){throw new LocalAccountError('stale');}
  return {...inventory,until,checkedAt:after.checkedAt};
}

type Registration={
  label:string;additional:boolean;status:'Granted'|'No current access'|'Expired'|'Revoked';
  actions:string[];expiresAt:string;reference:string;occupied:boolean|undefined;grantCount:number|undefined;
};
function registrations(inventory:Inventory,scope:LocalScope,session:LocalSessionView){
  const rows:Registration[]=[];
  const matches=(item:Pick<LocalScope,'groupId'|'workspaceId'>)=>
    item.groupId===scope.groupId&&item.workspaceId===scope.workspaceId;
  for(const row of inventory.rows){
    const extra=row.grants?.find(matches);
    if(!extra&&!matches(row)){continue;}
    const ceiling=extra?.ceiling??row.ceiling;
    const state=row.status==='revoked'?'Revoked':row.status==='expired'?'Expired':
      ceiling.includes('memory:read')?'Granted':'No current access';
    const actions=[];
    if(state==='Granted'){
      actions.push('Read memories');
      if(ceiling.includes('memory:capture')&&scope.capabilities.includes('memory:capture')){
        actions.push('Save for review if policy allows');
      }
      if(extra?.approvedSearch){actions.push('Search approved memories');}
    }
    rows.push({label:registrationLabel(row,session),expiresAt:row.expiresAt,status:state,actions,additional:!!extra,
      reference:registrationRef(session,row.machineId),occupied:row.occupiesSlot,grantCount:row.grantCount});
  }
  return rows;
}

function Capacity({value}:{value:NonNullable<Inventory['capacity']>}){
  return <p className="ux-capacity">
    <strong>{value.occupied} of {value.allowed} account slots used</strong> · {Math.max(0,value.allowed-value.occupied)} available
    {value.full&&<><br/><span className="ux-limit">Account full. {value.occupied>value.allowed?
      <>Revoke {value.occupied-value.allowed+1} unused devices in Settings to free a slot.</>:
      'Revoke an unused device in Settings to free a slot.'}</span></>}
  </p>;
}
function GrantCount({count}:{count:number}){
  return <p>{count} additional workspace {count===1?'grant':'grants'} · Details unavailable</p>;
}

function WorkspaceConnections({session,scope,transport,busy,recheckAccess,settings}:
  Pick<WorkspaceProps,'session'|'transport'|'busy'|'recheckAccess'>&{scope:LocalScope;settings:()=>void}){
  type State='loading'|'stale'|'denied'|'unavailable'|{rows:Registration[];checkedAt:string;capacity:Inventory['capacity'];partial:boolean};
  const [state,setState]=useState<State>('loading');
  const [attempt,setAttempt]=useState(0);
  const messages={
    loading:'Checking registrations…',
    denied:'Your access has changed. Check your workspace permissions again.',
    stale:'The previous check is out of date. Check registrations again.',
    unavailable:'We couldn’t verify registrations. Try again when the service is available.',
  };
  useLayoutEffect(()=>{
    let active=true,timer:number|undefined;
    setState('loading');
    function invalidate(){
      if(!active){return;}
      active=false;
      setState('stale');
    }
    function hide(){if(document.hidden){invalidate();}}
    async function load(){
      const inventory=await readInventory(session,transport,()=>active);
      if(!active){return;}
      const rows=registrations(inventory,scope,session);
      // Pilot registrations outside this workspace must not expire this view.
      const until=nativeInventory?inventory.until:Math.min(inventory.until,...rows
        .filter(row=>row.status==='Granted'||row.status==='No current access').map(row=>Date.parse(row.expiresAt)));
      const remaining=until-Date.now();
      if(remaining<=0){invalidate();return;}
      timer=window.setTimeout(invalidate,remaining);
      setState({rows,checkedAt:inventory.checkedAt,capacity:inventory.capacity,partial:!!inventory.grantDetails});
    }
    document.addEventListener('visibilitychange',hide);
    window.addEventListener('pagehide',invalidate);
    void load().catch(error=>{
      if(!active){return;}
      active=false;
      const outcome=error instanceof LocalAccountError?error.outcome:'';
      setState(outcome==='unauthorized'||outcome==='denied'?'denied':outcome==='stale'?'stale':'unavailable');
    });
    return ()=>{
      active=false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange',hide);
      window.removeEventListener('pagehide',invalidate);
    };
  },[scope,session,attempt,transport]);
  const ready=typeof state==='object';
  const recovery=<button className="ux-primary" disabled={busy} onClick={settings}>Open account settings</button>;
  return <section className="ux-connections" aria-label="Workspace registrations">
    <div className="ux-source">
      <div>
        <p className="ux-eyebrow">{scope.label} · Your registrations</p>
        <h2>{!nativeInventory&&document.documentElement.dataset.clientConsent==='v1'?'Native timed registrations':'Workspace access'}</h2>
      </div>
      <button aria-label={ready||state==='loading'?'Refresh registrations':undefined}
        disabled={busy||state==='loading'} onClick={state==='denied'?recheckAccess:()=>setAttempt(n=>n+1)}>
        {state==='denied'?'Recheck access':ready||state==='loading'?'Refresh':'Retry'}
      </button>
    </div>
    {ready&&state.capacity&&<Capacity value={state.capacity}/>}
    {nativeInventory?<div className="ux-source ux-recovery">
      <div>Names identify registrations only. Live activity is unknown.</div>{recovery}
    </div>:<p>This list includes your registrations and recent revocations.
      Live connection status and the last successful lookup are unavailable.</p>}
    {ready&&state.partial&&<p><strong>Partial list.</strong> Additional workspace details were omitted.
      Only direct registrations are shown. Other devices may have access.</p>}
    <p role="status" className="ux-verified">{ready?<>{!state.partial&&!state.rows.length&&'No registrations available to you here. '}
      Checked <CheckedTime value={state.checkedAt}/></>:messages[state]}</p>
    <div aria-busy={state==='loading'}>
      {ready&&state.rows.length>0&&<ul aria-label="Registrations">
        {state.rows.map((row,index)=><li key={row.reference||index}>
          <div><h3><bdi>{row.label}</bdi></h3>
            {row.reference&&<span>Ref {row.reference} · </span>}
            <span>{row.additional?'Additional workspace grant':'Enrollment workspace'}</span></div>
          <div><strong>{row.status}</strong>
            {row.occupied!==undefined&&<span> · {row.occupied?'Slot occupied':'Slot released'}</span>}
            {row.actions.length>0&&<p>{row.actions.join(' · ')}</p>}
            {row.status==='Granted'&&!row.additional&&<p>Approved search status unknown</p>}
            {row.grantCount!==undefined&&<GrantCount count={row.grantCount}/>}
            {row.expiresAt==='until-revoked'?<p>{row.status==='Revoked'?'Term was until revoked':'Until revoked'}</p>:
            row.status!=='Revoked'&&<span>{row.status!=='Expired'&&'Expires '}<CheckedTime value={row.expiresAt}/></span>}
          </div>
        </li>)}
      </ul>}
    </div>
    {!nativeInventory&&<div className="ux-source">
      <div><strong>Manage access</strong><br/>Choose “Refresh device list” in account settings to review permissions and find recovery options.</div>
      {recovery}
    </div>}
  </section>;
}

const rightLabels:Record<AppRight,string>={read:'Check saved items',capture:'Save for review',search:'Search approved memories'};
const appActions={connect:'Connect',replace:'Update access',rotate:'Rotate registration',revoke:'Revoke app'};
const appName=(row:AppRow,slot:number|undefined)=>row.client?
  row.client.instanceId.startsWith('Ref-')?
    row.client.applicationId+' on '+row.client.deviceId+' · '+row.client.instanceId:
    [row.client.applicationId,row.client.kind,row.client.instanceId,'on',row.client.deviceId].join(' '):
  'Legacy device · identity unresolved'+(slot===undefined?'':' · Slot '+slot);
function describeRights(rights:AppRight[]){return rights.map(action=>rightLabels[action]).join(' · ')||'No workspace access';}

function AppControls({row,slot,busy,recovery,review,full,restore,restoreRow}:{
  slot:number|undefined;restoreRow:{current:HTMLElement|null};
  row:AppRow;busy:boolean;recovery:boolean;review:(choice:AppChoice,form:AppChoice)=>void;full:boolean;restore:AppChoice|undefined}){
  const pending=row.state==='pending';
  const [compact,setCompact]=useState(()=>matchMedia('(max-width: 620px)').matches);
  useEffect(()=>{
    if(!pending){return;}
    const phone=matchMedia('(max-width: 620px)');
    const resize=()=>setCompact(phone.matches);
    phone.addEventListener('change',resize);
    return ()=>phone.removeEventListener('change',resize);
  },[pending]);
  const [rights,setRights]=useState(restore?.rights??row.rights.filter(a=>row.allowed.includes(a)));
  const [duration,setDuration]=useState<''|AppChoice['duration']>(restore?.duration??(pending?'':'unchanged'));
  const update=pending?'connect':'replace';
  function choose(action:AppChoice['action'],selected:AppRight[]=[],term:AppChoice['duration']='unchanged'){
    review({handle:row.handle,action,rights:selected,duration:term},
      {handle:row.handle,action:update,rights,duration:duration||'unchanged'});
  }
  const usable=row.rights.filter(a=>row.allowed.includes(a)&&!(a==='search'&&row.searchUnverified));
  const editable=!recovery&&row.state!=='expired'&&row.allowed.includes('read')&&!!row.client;
  return <article ref={restore?restoreRow:undefined}>
    <h3><bdi>{appName(row,slot)}</bdi></h3>
    <p>{pending?row.client?.kind==='agent'?'Verified agent request':'Verified app request':recovery?'Occupied slot':row.state==='expired'?'Consent expired':
      row.state==='unavailable'?'Device access unavailable':describeRights(usable)}</p>
    {!pending&&!recovery&&row.rights.length!==usable.length&&<p>Stored permissions · {describeRights(row.rights)}</p>}
    {row.searchUnverified&&<p>Search also needs device permission. Allura checks it when the app searches.</p>}
    {!row.client&&recovery&&(row.canRetire?
      <button disabled={busy} onClick={()=>choose('revoke')}>Retire inactive slot {slot}</button>:
      <p>Check the native device list. Only a verified expired or revoked match can be retired here.
        If no match appears, contact the operator.</p>)}
    {!pending&&<p>{row.expiresAt===null?'Consent until revoked':<>Consent ends <CheckedTime value={new Date(row.expiresAt).toISOString()}/></>}</p>}
    {!recovery&&row.state!=='unavailable'&&<p>{row.nativeUntil==='until-revoked'?'Device registered until revoked':
      row.nativeUntil?<>Separate native expiry <CheckedTime value={row.nativeUntil}/></>:'Device access unavailable'}</p>}
    {row.client&&<details open={pending&&!compact||!!restore}>
    <summary>Manage {row.client.applicationId}</summary>
    {editable&&<fieldset disabled={busy||pending&&full}>
      <legend>{pending?'Choose permissions':'Workspace permissions'}</legend>
      {row.allowed.map(action=><label key={action}>
        <input type="checkbox" checked={rights.includes(action)}
          onChange={event=>setRights(event.target.checked?[...rights,action]:rights.filter(a=>a!==action))}/>
        {rightLabels[action]}</label>)}
      {pending&&<label>Consent duration
        <select value={duration} onChange={e=>setDuration(e.target.value as AppChoice['duration'])}>
          <option value="" disabled>Choose duration</option>
          <option value="day">24 hours</option><option value="until-revoked">Until revoked</option>
        </select></label>}
      <button disabled={!duration||!rights.includes('read')||
        !pending&&rights.length===row.rights.length&&rights.every(a=>row.rights.includes(a))}
        onClick={()=>duration&&choose(update,rights,duration)}>
        {pending?'Review connection':row.rights.length?'Review changes':'Reconnect workspace'}</button>
      {!rights.includes('read')&&<p>Select “Check saved items” to continue.</p>}
    </fieldset>}
    {row.client&&!pending&&<div className="ux-policy-buttons">
      {!recovery&&row.rights.length>0&&<button disabled={busy} onClick={()=>choose('replace')}>Disconnect workspace</button>}
      {!recovery&&row.state!=='expired'&&<button disabled={busy} onClick={()=>choose('rotate')}>Rotate registration</button>}
      <button disabled={busy} onClick={()=>choose('revoke')}>Revoke app</button>
    </div>}
    </details>}
  </article>;
}

type PendingAppChange={key:string;expires:number;conflict:boolean};
type AppSession=Pick<WorkspaceProps,'session'|'busy'|'recheckAccess'>;
// Ephemeral operation key, approval cutoff and conflict status. No choice,
// confirmation or session credential is retained for replay.
const appChanges=new WeakMap<LocalSessionView,Map<string,PendingAppChange>>();
function AppRecovery(props:AppSession){
  const [expanded,setExpanded]=useState(false);
  return <details className="ux-slot-recovery" onToggle={event=>setExpanded(event.currentTarget.open)}>
    <summary>Recover app slots</summary>
    {expanded&&<ConnectedApps {...props}/>}
  </details>;
}

function ConnectedApps({scope,session,busy,recheckAccess}:AppSession&{scope?:LocalScope}){
  type Draft={operationKey:string;choice:AppChoice;approval?:NonNullable<AppRequest['approval']>};
  const [state,setState]=useState<AppSummary|'loading'|'checking'|'stale'|'unavailable'|'denied'|'unknown'>('loading');
  const [preview,setPreview]=useState<Draft>();
  const [restore,setRestore]=useState<AppChoice>();
  const restoreRow=useRef<HTMLElement|null>(null);
  const opener=useRef<HTMLButtonElement|null>(null),cancel=useRef<HTMLButtonElement>(null),status=useRef<HTMLParagraphElement>(null);
  const current=useRef<AbortController|null>(null),expiry=useRef<number|undefined>(undefined);
  const confirmation=useRef<HTMLElement>(null);
  const focus=useRef(false);
  const boundary=scope?JSON.stringify([scope.groupId,scope.workspaceId]):'account';
  const pending=appChanges.get(session)??new Map<string,PendingAppChange>();
  if(!appChanges.has(session)){appChanges.set(session,pending);}
  function clear(){
    current.current?.abort();current.current=null;
    clearTimeout(expiry.current);setPreview(undefined);
  }
  function expire(){
    focus.current=!document.hidden&&!!confirmation.current?.contains(document.activeElement);
    clear();
    setState(pending.has(boundary)?'unknown':'stale');
  }
  async function load(draft?:Draft,explicit=true){
    if(draft&&pending.has(boundary)){return;}
    clear();
    focus.current=explicit;
    if(!draft||draft.approval){setRestore(undefined);}
    if(!session.installation||document.hidden){expire();return;}
    if(draft?.approval){pending.set(boundary,{key:draft.operationKey,expires:draft.approval.issued+60_000,conflict:false});}
    const original=pending.get(boundary);
    const check=original&&!draft;
    const operationKey=draft?.operationKey??original?.key;
    const fields={requestId:crypto.randomUUID(),...(operationKey?{operationKey}:{}),...draft};
    const request={groupId:scope?.groupId??'',workspaceId:scope?.workspaceId??'',...fields};
    const controller=new AbortController();
    current.current=controller;
    setState(check?'checking':'loading');
    const timeout=setTimeout(()=>controller.abort(),12000);
    try{
      const response=await fetch(scope?appsPath:recoveryPath,{method:'POST',credentials:'same-origin',cache:'no-store',
        redirect:'error',headers:{'content-type':'application/json','x-allura-csrf':session.csrfToken},
        body:JSON.stringify(scope?request:fields),signal:controller.signal});
      if(current.current!==controller){return;}
      if(response.status===401||response.status===403){setState('denied');return;}
      if(response.status===409){
        if(!original){setState('stale');return;}
        if(draft?.approval){original.conflict=true;}
      }
      if(!response.ok){throw new Error('unknown');}
      const value=validateApps(await response.json(),request,session.installation.installationId,session.accountRevision);
      if(current.current!==controller){return;}
      if(controller.signal.aborted){throw new Error('unknown');}
      if(original){
        // Only the serialized ledger clock can close an absent operation.
        // At the exact cutoff the original approval is still valid.
        if(value.outcome==='saved'||check&&(original.conflict||value.observedAt>original.expires)){
          pending.delete(boundary);
        }else if(!check){throw new Error('unknown');}
      }
      const now=Date.now(),until=Math.min(Date.parse(value.verifiedAt)+60000,Date.parse(session.idleExpiresAt),
        Date.parse(session.absoluteExpiresAt),...value.rows.flatMap(row=>[
          row.state==='expired'||!scope?Infinity:row.expiresAt??Infinity,
          row.nativeUntil&&row.nativeUntil!=='until-revoked'?Date.parse(row.nativeUntil):Infinity]));
      if(until<=now){expire();return;}
      if(value.approval&&draft){setPreview({...draft,approval:value.approval});}
      setState(value);
      expiry.current=window.setTimeout(expire,until-now);
    }catch{
      if(current.current!==controller){return;}
      if(draft?.approval){void load();}
      else{setState(pending.has(boundary)?'unknown':'unavailable');}
    }finally{clearTimeout(timeout);}
  }
  useLayoutEffect(()=>{
    void load(undefined,false);
    function hidden(){if(document.hidden){expire();}}
    document.addEventListener('visibilitychange',hidden);
    window.addEventListener('pagehide',expire);
    return ()=>{clear();window.removeEventListener('pagehide',expire);document.removeEventListener('visibilitychange',hidden);};
  },[scope,session]);
  useLayoutEffect(()=>{
    if(!focus.current||state==='loading'||state==='checking'){return;}
    focus.current=false;
    if(preview){cancel.current?.focus();}
    else{status.current?.focus();}
  },[state,preview]);
  const messages={
    loading:'Checking apps…',checking:'Checking whether the original change was saved…',
    unknown:'The change is unconfirmed. Check the original request before trying again.',
    denied:'Owner access could not be verified. Check your permissions or sign in again.',
    stale:'This list is out of date. Check your apps again.',
    unavailable:'We couldn’t check your apps. Check your connection and try again.',
  };
  const summary=typeof state==='object'?state:undefined;
  const choice=preview?.choice,target=summary?.rows.find(row=>row.handle===choice?.handle);
  function dismiss(){
    setPreview(undefined);
    focus.current=false;
    requestAnimationFrame(()=>{
      // Only the row whose opaque handle matches the canceled choice owns this ref.
      const matches=restoreRow.current?.querySelectorAll('button');
      const next=Array.from(matches??[]).find(button=>button.textContent===opener.current?.textContent);
      (next instanceof HTMLElement?next:status.current)?.focus();
    });
  }
  const uncertain=pending.has(boundary);
  const requests=summary?.rows.filter(row=>row.state==='pending')??[];
  const occupied=summary?.rows.filter(row=>row.state!=='pending')??[];
  function controls(row:AppRow){
    const slot=scope||row.state==='pending'?undefined:occupied.indexOf(row)+1;
    return <AppControls key={row.handle} row={row} slot={slot} recovery={!scope} restoreRow={restoreRow}
      restore={restore?.handle===row.handle?restore:undefined} busy={busy||uncertain} full={summary?.occupied===summary?.limit} review={(choice,form)=>{
        setRestore(form);
        opener.current=document.activeElement as HTMLButtonElement;
        void load({operationKey:crypto.randomUUID(),choice});
      }}/>;
  }
  const heading=scope?'Connected apps':'Recover app slots';
  return <section className="ux-info ux-client-access" aria-label={heading} onKeyDown={event=>{
    if(preview&&event.key==='Escape'){event.preventDefault();dismiss();}
  }}>
    <p className="ux-eyebrow">{scope?.label??'Your account'}{summary?.system&&' · Separate system consent'}</p>
    <h2>{heading}</h2>
    <p role="status" tabIndex={-1} ref={status}>{typeof state==='string'?messages[state]:
      <>{uncertain?'The change is unconfirmed. You can view current permissions. Check again after one minute. ':
        state.outcome==='saved'?'Change verified. ':state.outcome==='unconfirmed'?'This change was not saved. Review current permissions. ':''}{state.occupied} of {state.limit} app slots used · {state.limit-state.occupied} available</>}</p>
    {state==='denied'?<button disabled={busy} onClick={recheckAccess}>Recheck app access</button>:
      !preview&&state!=='loading'&&state!=='checking'&&<button disabled={busy} onClick={()=>void load()}>
        {pending.has(boundary)?'Check original change':'Refresh apps'}</button>}
    {summary&&<>
      <p>{nativeInventory?'Each app or agent uses one slot. Revoking the app leaves your other connections in place.':
        'Each app or agent uses one slot. Consent cannot extend a device registration. Live status is unavailable.'}</p>
      {summary.occupied===summary.limit&&<p>Revoke an unused app to free a slot.</p>}
      {!summary.rows.length&&<p>{scope?'No verified apps here. Start a connection from your app and refresh.':'No occupied app slots.'}</p>}
      {choice&&preview&&target?<section aria-label="Confirm app access" ref={confirmation}>
        <h3>{target.canRetire?'Retire inactive slot':appActions[choice.action]} · <bdi>{appName(target,scope||target.state==='pending'?undefined:occupied.indexOf(target)+1)}</bdi></h3>
        {target.canRetire&&target.expiresAt!==null&&<p>Recorded expiry <CheckedTime value={new Date(target.expiresAt).toISOString()}/></p>}
        <p>{target.canRetire?'Free this slot without changing any native credential or workspace permissions.':choice.action==='revoke'?'Remove access in every workspace and free one slot. Other apps keep their access.':
          choice.action==='rotate'?'Invalidate the old generation in every workspace. Permissions and expiry stay the same.':
          !choice.rights.length?'Disconnect this workspace only. Other permissions and the occupied slot stay in place.':
          describeRights(choice.rights)+' · '+(choice.duration==='day'?'24 hours':choice.duration==='unchanged'?
            'Existing duration. Other workspace permissions stay the same.':'Until revoked')}</p>
        {choice.action==='replace'&&<p>The app will need fresh proof after this change.</p>}
        <div className="ux-policy-buttons">
          <button ref={cancel} disabled={busy} onClick={dismiss}>Cancel</button>
          <button disabled={busy} onClick={()=>void load(preview)}>Confirm change</button>
        </div>
      </section>:<>
        {requests.length>0&&<section aria-label="Connection requests" className="ux-requests">
          <h3>Connection requests · {requests.length}</h3>{requests.map(controls)}
        </section>}
        {occupied.length>0&&<section aria-label="Occupied slots">
          <h3>Occupied slots</h3>{occupied.map(controls)}
        </section>}
      </>}
    </>}
  </section>;
}
