// Inserted in the successor's LocalMachines only. The original generation,
// confirmation and mutation handlers remain responsible for actual changes.
const [capacity,setCapacity]=useState<Inventory['capacity']>();
const staleAt=useRef<number|undefined>(undefined);
const [uncertain,setUncertain]=useState(false);
const writing=useRef(false);
const confirmationTarget=useRef<HTMLFormElement>(null);
useLayoutEffect(()=>{if(confirmation){confirmationTarget.current?.focus();}},[confirmation]);
async function deviceWrite(path:string,payload:Row){
  const current=generation.current;
  writing.current=true;
  notice('');
  try{return await transport.request(path,payload);}
  catch(error){
    if(current!==generation.current){return;}
    throw error;
  }finally{writing.current=false;}
}
function invalidate(){
  reset();
  clearTimeout(staleAt.current);
  setCapacity(undefined);
  setRows([]);
  setState('unverified');
}
useLayoutEffect(()=>{
  invalidate();
  setScopeId('');
  setCapture(false);
  setUncertain(false);
  function hide(){
    if(document.hidden){
      if(writing.current){setUncertain(true);}
      invalidate();
    }
  }
  document.addEventListener('visibilitychange',hide);
  return ()=>{
    generation.current++;
    clearTimeout(staleAt.current);
    document.removeEventListener('visibilitychange',hide);
  };
},[session]);
async function refresh(){
  invalidate();
  const current=generation.current;
  setState('loading');
  try{
    const list=await readInventory(session,transport,()=>generation.current===current);
    if(current!==generation.current){return;}
    const checked=list.rows.map(row=>({...row,label:registrationLabel(row,session)}));
    setUncertain(false);
    setCapacity(list.capacity);
    setRows(checked);
    setState(checked.length?'current':'empty');
    staleAt.current=window.setTimeout(invalidate,list.until-Date.now());
  }catch(error){
    if(current===generation.current){setState('unverified');throw error;}
  }
}
function reference(row:LocalMachineRow){
  return row.label+' · Ref '+registrationRef(session,row.machineId);
}
function device(row:LocalMachineRow){
  const scope=session.scopes.find(item=>item.groupId===row.groupId&&item.workspaceId===row.workspaceId);
  const permanent=row.expiresAt==='until-revoked';
  const additional=permanent&&row.status==='current'?row.grants?.flatMap(grant=>{
    const matches=session.scopes.filter(s=>s.groupId===grant.groupId&&s.workspaceId===grant.workspaceId);
    const match=matches[0];
    return matches.length===1&&match?.capabilities.includes('memory:read')&&grant.ceiling.includes('memory:read')?[match.label]:[];
  }):undefined;
  // DeviceWorkspaces uses workspace IDs for its picker. Never give it an
  // ambiguous choice or let it interpret an omitted list as an empty one.
  const canManage=workspaceGrants&&!permanent&&row.grants&&row.status==='current'&&
    new Set(session.scopes.map(item=>item.workspaceId)).size===session.scopes.length&&
    [row,...row.grants].every(item=>session.scopes.some(s=>s.groupId===item.groupId&&
      s.workspaceId===item.workspaceId&&s.capabilities.includes('memory:read')));
  return <article key={row.machineId}>
    <h3><bdi>{reference(row)}</bdi></h3>
    <p>{scope?.label??'Workspace label unavailable'} · Generation {row.generation} · {row.status}
      {row.occupiesSlot?' · Slot occupied':' · Slot released'}</p>
    <p>{permanent?'Until revoked':<>Expiry <CheckedTime value={row.expiresAt}/></>}</p>
    <p>Enrollment workspace permissions · {row.ceiling.join(', ')||'none'}</p>
    {row.grantCount!==undefined?<GrantCount count={row.grantCount}/>:
      canManage?<DeviceWorkspaces key={row.generation} row={{...row,label:reference(row)}} scopes={session.scopes} busy={busy}
        reviewReady={reviewReady} change={change=>void run(()=>changeWorkspace(row,change),'changing device workspace access')}/>:
        <p>{row.grants?.length} additional workspace grants · Workspace changes unavailable</p>}
    {!!additional?.length&&<p>Additional workspace access · {additional.join(' · ')}</p>}
    {row.occupiesSlot&&deviceActions(row,false).filter(action=>action==='revoke'||row.status==='current').map(action=>
      <button key={action} disabled={busy||state!=='current'}
        aria-label={(action==='rotate'?'Rotate ':'Revoke ')+reference(row)+' generation '+row.generation}
        onClick={()=>{reset();setConfirmation({row,action});}}>{action==='rotate'?'Rotate':'Revoke'}</button>)}
  </article>;
}
