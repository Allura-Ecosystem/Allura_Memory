"""Apply to a disposable export of the pinned 052 dashboard only."""
import hashlib
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASE = '747e54d519cc9215c7e8088e3c02ee75c3356e25'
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
    ('import {createLocalMachineHandler}',"import {desktopPath,desktopAccess} from './desktop-access.ts';\nimport {createLocalMachineHandler}"),
    ("     return wire(session as unknown", """     if(!trustedCookie&&session.state==='ready'&&process.env.ALLURA_DESKTOP_ISSUER==='enabled'&&process.env.ALLURA_DESKTOP_OWNER_ACCOUNT){
       const owner=await service.desktopOwner(context,session.csrfToken,undefined);
       if(owner.accountId===process.env.ALLURA_DESKTOP_OWNER_ACCOUNT&&owner.installationId===config.installationId){
         return wire({...session,desktopAccess:true},200,headers);}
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
 'src/core-release.ts': [
    ("'src/local-identity-api.ts',", "'src/local-identity-api.ts','src/desktop-access.ts',")],
}

def prepare(root):
    pins = dict(line.split() for line in (HERE/'pilot.sha256').read_text().splitlines())
    result = {}
    for file, edits in EDITS.items():
        path = root / file
        if path.resolve() != path or hashlib.sha256(path.read_bytes()).hexdigest()!=pins[file]:
            raise SystemExit('Unrecognized input. Expected '+BASE+' '+file)
        value = path.read_text()
        for old, new in edits:
            if value.count(old)!=1:
                raise SystemExit('Unrecognized integration point in '+file+' '+old)
            value = value.replace(old,new)
        result[path] = value
    for extra in ['src/desktop-access.ts','ui/desktop-access.tsx']:
        path=root/extra
        if path.exists() or path.is_symlink() or path.resolve()!=path:
            raise SystemExit('Unexpected existing target')
        result[path]=(HERE/path.name).read_text()
    for path,text in result.items():
        path.write_text(text)

if __name__=='__main__':
    prepare(Path(sys.argv[1]).resolve())
