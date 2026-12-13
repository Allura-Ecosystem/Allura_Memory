"""Apply to a disposable export of the pinned 052 dashboard only."""
import hashlib
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASE = '747e54d519cc9215c7e8088e3c02ee75c3356e25'
QUOTA = 'deac3861d2ece454913775004e8055ccea900a09'
OWNER = """
 async desktopOwner(context:LocalRequestContext,csrf:string|null,passphrase:unknown){
   localAssert(context.sessionDigest,'unauthorized');
   const session=await this.session(context);
   localAssert(session.state==='ready'&&equalLocalToken(csrf,session.csrfToken),'denied');
   const name=session.self.loginName;
   const identity=passphrase===undefined?await this.store.snapshot(name):await this.verify(name,passphrase,context);
   localAssert(identity?.active&&identity.loginName===name&&identity.accountRevision===session.accountRevision,'denied');
   const fresh=await this.session(context);
   localAssert(fresh.state==='ready'&&fresh.self.loginName===name&&fresh.accountRevision===identity.accountRevision&&
     equalLocalToken(csrf,fresh.csrfToken),'denied');
   return {installationId:identity.installationId,accountId:identity.accountId,principalId:identity.principalId};
 }
"""
ROUTE = """
   if(url.pathname===desktopPath){
     localAssert(request.method==='POST'&&!url.search&&!trustedCookie&&request.headers.get('Origin')===config.origin,'denied');
     const input=await body(request,controller.signal);
     return json(await desktopAccess(service,context,config.installationId,request.headers.get('X-Allura-CSRF'),input,controller.signal));
   }
"""
EDITS = {
 'src/local-identity.ts': [
    ('LOCAL_LIMITS,LOCAL_ACTION_LABELS,','equalLocalToken,LOCAL_LIMITS,LOCAL_ACTION_LABELS,'),
    (' async session(context:', OWNER+' async session(context:')],
 'src/local-identity-api.ts': [
    ("     return wire(session as unknown", """     if(!trustedCookie&&session.state==='ready'&&process.env.ALLURA_DESKTOP_ISSUER==='enabled'&&process.env.ALLURA_DESKTOP_OWNER_ACCOUNT){
       const owner=await service.desktopOwner(context,session.csrfToken,undefined);
       if(owner.accountId===process.env.ALLURA_DESKTOP_OWNER_ACCOUNT&&owner.installationId===config.installationId){
         return json({...session,desktopAccess:true},200,headers);}
     }
     return wire(session as unknown"""),
    ("request.method==='POST'&&['bootstrap'", "url.pathname===desktopPath||request.method==='POST'&&['bootstrap'"),
    ('   if(service.profilesReady &&', ROUTE+'   if(service.profilesReady &&')],
 'src/local-account-transport.ts': [
    ('const LOCAL_ACCOUNT_PATHS=new Set([','const LOCAL_ACCOUNT_PATHS=new Set(["/auth/local/machines/desktop",')],
 'src/local-identity-contract.ts': [
    ('export type LocalSessionView={','export type LocalSessionView={desktopAccess?:boolean;')],
 'ui/local-account.tsx': [
    ('import {DeviceWorkspaces,', "import {DesktopAccess} from './desktop-access.tsx';\nimport {DeviceWorkspaces,"),
    ('<button onClick={()=>setSettings(false)}>Back to memories', '<button disabled={busy} onClick={()=>setSettings(false)}>Back to memories'),
    (' <LocalMachines workspaceGrants=',""" {session.desktopAccess&&session.state==='ready'&&<DesktopAccess key={sessionEpoch.current} transport={transport.current} busy={busy} run={run}/>}
 <LocalMachines workspaceGrants=""")],
}

def pins(name):
    return dict(line.split() for line in (HERE/name).read_text().splitlines())

def prepare(root):
    # Pin complete input sets, including both quota runtime files we do not edit.
    baseline, quota = pins('pilot.sha256'), pins('pilot-quota.sha256')
    required = set(EDITS) | {'src/core-release.ts','src/core-server.ts','src/local-machine-api.ts'}
    if set(baseline) != required or set(quota) != required:
        raise SystemExit('Incomplete pilot input manifest')
    inputs = {}
    for file in baseline:
        path = root / file
        if path.resolve() != path or not path.is_file():
            raise SystemExit('Unrecognized input '+file)
        inputs[file] = path.read_bytes()
    digests = {file:hashlib.sha256(data).hexdigest() for file,data in inputs.items()}
    if digests not in (baseline,quota):
        raise SystemExit('Unrecognized input. Expected '+BASE+' or '+QUOTA)
    # Keep the route in the already mandatory, integrity-checked API module.
    # Its host supplies the contract imports and types used by the adapter.
    source = (HERE/'desktop-access.ts').read_text()
    imports, marker, body = source.partition('const socket = ')
    if not marker or not all(line.startswith('import ') for line in imports.strip().splitlines()):
        raise SystemExit('Unrecognized desktop adapter preamble')
    adapter = marker + body
    result = {}
    for file, edits in EDITS.items():
        path = root / file
        value = inputs[file].decode()
        for old, new in edits:
            if value.count(old)!=1:
                raise SystemExit('Unrecognized integration point in '+file+' '+old)
            value = value.replace(old,new)
        if file == 'src/local-identity-api.ts':
            value += '\n'+adapter
        result[path] = value
    for extra in ['src/desktop-access.ts','ui/desktop-access.tsx']:
        path=root/extra
        if path.exists() or path.is_symlink() or path.resolve()!=path:
            raise SystemExit('Unexpected existing target')
    result[root/'ui/desktop-access.tsx'] = (HERE/'desktop-access.tsx').read_text()
    for path,text in result.items():
        path.write_text(text)

if __name__=='__main__':
    prepare(Path(sys.argv[1]).resolve())
