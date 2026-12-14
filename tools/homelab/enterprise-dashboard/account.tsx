// Inserted inside LocalAccount. Keep the original account forms in their owner.
const scope=currentScope;
// Anonymous pending markers survive tab navigation only in this account
// epoch. They never include a ticket, actor, recipient or operation payload.
const pendingOwner=JSON.stringify([sessionEpoch.current,session?.installation?.installationId,
  session?.self.loginName,session?.accountRevision,session?.state]);
useLayoutEffect(()=>{
  const markers=pendingApp.current;
  return ()=>{markers.clear();};
},[pendingOwner]);
const boundary=JSON.stringify([sessionEpoch.current,session?.installation,session?.self.loginName,session?.accountRevision,
  session?.state,scope&&workspaceKey(scope),scope?.kind,scope?.capabilities]);
// Hide a one-time proof on navigation. Keep the operation for status and
// confirmation only while its authenticated workspace boundary is unchanged.
useLayoutEffect(()=>{
  if(profile.workspaceSearch){
    setInvitation(null);
    setIssuerStatus(null);
    issuedOperation.current=null;
    pollWindow.current={id:'',until:0};
  }
},[boundary,profile.workspaceSearch]);

if(!profile.workspaceSearch){return account;}
if(!session || session.state!=='ready' || signoutUnknown){
  return <div className="ux-auth"><a className="skip" href="#content">Skip to content</a>
    <header><AlluraBrand/></header><main id="content" tabIndex={-1}>{account}</main></div>;
}

function clearPrivate(){
  setSelected('');
  setKit(null);
  setInvitation(null);
  setPreview(null);
  proof.current='';
  setNotice('');
  setPage('account');
}

const ownerEpoch=sessionEpoch.current;
function recheckAccess(){
  if(ownerEpoch!==sessionEpoch.current){return;}
  clearSession();
  setNotice('Checking workspace access…');
  const current=sessionEpoch.current;
  void run(async()=>{
    await refresh(true);
    if(current===sessionEpoch.current){setNotice('Your workspace request was denied. Check your current permissions in Settings.');}
  });
}

return <div ref={accountRoot}>
  <WorkspaceNavigation key={boundary} pendingApp={pendingApp} profile={profile} session={session} scope={scope} choices={choices}
    keyFor={workspaceKey} choose={key=>{clearPrivate();chooseWorkspace(key);}} busy={busy}
    signOut={()=>void run(()=>signOut())} transport={transport.current} claims={ownerClaim}
    notice={notice} clearPrivate={clearPrivate} recheckAccess={recheckAccess}
    account={<>{account}
      {profile.captureContract&&scope?.capabilities.includes('memory:read')&&<InspectCapture key={session.checkedAt+scope.workspaceId} scope={scope} transport={transport.current} busy={busy} run={run}/>}
    </>}
    profiles={profile.agentProfiles&&selectedManager&&<AgentProfiles scope={selectedManager} transport={transport.current}/>}
    access={<>
      {scope&&<WorkspaceAccess scope={scope}/>}
      {/* Existing membership controls */}
      {invitePanel}
      <PolicyRegistry/>
    </>}/>
</div>;
