"""Compose UX1 only into a disposable private archive of the pinned pilot."""
import hashlib
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
REVISION = "81f339ed98309b9dbed24c97c271aadb5ea7202a"


def fingerprint(root):
    """Hash names and contents, excluding the separate frozen install."""
    export = root.parent
    brand = export / "public" / "brand"
    if (root.name != "foundation" or root.resolve() != root or brand.resolve() != brand
            or any((parent / ".git").exists() for parent in [root, *root.parents])):
        raise SystemExit("Expected a disposable foundation export outside any checkout")
    return export_digest(root)


def export_digest(root):
    """Read-only integrity check, also used on the private generated test tree."""
    export = root.parent
    brand = export / "public" / "brand"
    digest = hashlib.sha256()
    for tree in (root, brand):
        for child in sorted(tree.iterdir()):
            if child == root / "node_modules" and not child.is_symlink():
                continue
            for path in [child, *sorted(child.rglob("*"))]:
                if path.is_symlink():
                    raise SystemExit("Unexpected link in pilot input")
                if path.is_dir():
                    continue
                if not path.is_file() or path.stat().st_nlink != 1:
                    raise SystemExit("Unexpected pilot input")
                digest.update(path.relative_to(export).as_posix().encode() + b"\0")
                digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def once(source, anchor, replacement):
    if source.count(anchor) != 1:
        raise SystemExit("Unrecognized integration point: " + anchor[:50])
    return source.replace(anchor, replacement)


def between(source, start, end):
    if source.count(start) != 1 or source.count(end) != 1:
        raise SystemExit("Unrecognized pilot section: " + start)
    return source[source.index(start):source.index(end)]


def compose_account(source, explorer):
    source = once(source, "import {LocalMemories} from './local-memories.tsx';", explorer)
    source = once(source, "export function LocalAccount({profile}:{profile:LocalProfile}){",
                  """export function LocalAccount({profile}:{profile:LocalProfile}){
 useWorkspaceStyles(profile.workspaceSearch===true);
 const pendingApp=useRef(new Set<string>());""")
    # Preserve native pagehide sign-out. Only an anonymous, transient notice
    # can outlive an uncertain in-flight application action.
    source = once(source, "const hide=()=>{clearDOM();flushSync(",
                  "const hide=()=>{const pending=pendingApp.current.size>0;clearDOM();flushSync(")
    source = once(source, "setNotice('Private account details cleared. Sign in again.')",
                  "setNotice(pending?'Private details cleared. An action is unconfirmed. Sign in and check its status before trying again.':'Private account details cleared. Sign in again.')")
    # A refresh can replace the session object while a change is unresolved.
    source = once(source, "setSession(value);setPage('account');", """
    const changes=!sessionAlreadyCleared&&session&&sameInventoryOwner(session,value)&&appChanges.get(session);
    if(changes){appChanges.set(value,changes);}
    setSession(value);setPage('account');""")
    # Keep the authenticated form, reset, enrollment, policy and grant handlers.
    members = between(source, "{profile.workspaceAccess&&scope&&selectedManager&&",
                      "    {home&&scope&&workspaceKey(scope)")
    original = between(source, " if(profile.workspaceSearch&&session?.state==='ready'",
                       '<section aria-label="Installation account">')
    source = once(source, original, """ const account=<div ref={profile.workspaceSearch&&session?.state==='ready'?null:accountRoot}>""")
    state = between(source, " const [settings,setSettings]", " const [roleFormRevision,")
    source = once(source, state, "")
    source = source.replace("setGovernance(false);setSettings(false);", "")
    selection = between(source, " const currentScope=", " const selectedManager=")
    source = once(source, selection, """
 const choices=session?.scopes.filter(s=>s.capabilities.includes('memory:read')||
   (s.kind!=='personal'&&s.capabilities.includes('workspace:grants:manage')))??[];
 const readable=choices.filter(s=>s.capabilities.includes('memory:read'));
 const currentScope=choices.find(s=>workspaceKey(s)===workspaceChoice)??(readable.length===1?readable[0]:undefined);
""")
    source = once(source, "profile.workspaceAccess&&governance&&!settings?selectedManager:",
                  "profile.workspaceSearch?(selectedManager?.kind==='home'||profile.workspaceAccess?selectedManager:undefined):")
    # Issuing needs a delegable action. Status and confirmation belong to the
    # already-issued operation, independently of the new invitation form.
    source = once(source, "const invitePanel=home&&<section>",
                  """const canInvite=!profile.workspaceSearch||home&&capabilities.some(([key])=>!key.startsWith('workspace:')&&home.capabilities.includes(key));
 const invitePanel=home&&<section>{canInvite&&<>""")
    source = once(source, "</form>{showIssued&&invitation", "</form></>}{showIssued&&invitation")
    source = once(source, "form.reset();void run(async()=>{await issueAccess(",
                  """if(profile.workspaceSearch&&!chosen.length){setNotice('Choose at least one permission to issue this invitation.');return;}
    form.reset();void run(async()=>{await issueAccess(""")
    # The workspace picker and sign-out action now belong to the shared shell.
    # Preserve the server-checked scope and permission details, including
    # capture-only scopes that are absent from the navigation picker.
    picker = between(source, "{session.scopes.length?<form", "<ul>{session.scopes.map(scope=>")
    source = once(source, picker, picker.replace("length?<form", "length?(!profile.workspaceSearch&&<form")
                  .replace("</form>:<p>", "</form>):<p>"))
    source = once(source, '<h1>Your account and workspaces</h1>',
                  "{profile.workspaceSearch&&session?.state==='ready'?<h2>Account settings</h2>:<h1>Your account and workspaces</h1>}")
    signout = '<button disabled={busy} onClick={()=>void run(()=>signOut())}>Sign out</button>'
    source = once(source, signout + "</section>",
                  "{(!profile.workspaceSearch||session.state!=='ready')&&" + signout + "}</section>")
    source = once(source, "\n {invitePanel}\n", "\n {!profile.workspaceSearch&&invitePanel}\n")
    integration = once((HERE / "account.tsx").read_text(), "{/* Existing membership controls */}", members.strip())
    end = "\n}\n\nconst path="
    source = once(source, end, "\n" + integration + end)
    navigation = once((HERE / "navigation.tsx").read_text(), "WORKSPACE_STYLES",
                      json.dumps((HERE / "navigation.css").read_text()))
    contract = (HERE / "resume-contract.ts").read_text()
    home = (HERE / "resume-home.tsx").read_text()
    cards = (HERE / "resume-cards.tsx").read_text()
    connections = (HERE / "connections.tsx").read_text()
    apps = (HERE / "buzz-app.tsx").read_text()
    return "\n".join((source, navigation, contract, home, cards, connections, apps))


def compose_explorer(memories):
    # Use the verified pilot explorer in a private closure. Its hooks, scope
    # and transport imports are shared with the account and navigation.
    preamble, body = memories.split("\n\n", 1)
    imports = [line for line in preamble.splitlines()
               if any(module in line for module in ("local-memory-links.ts", "local-memory-graph.tsx",
                                                     "local-review.tsx", "local-memories.css"))]
    if len(imports) != 4:
        raise SystemExit("Unrecognized explorer imports")
    imports.append("import type {WorkspaceNote} from '../src/local-account-transport.ts';")
    memories = once(body, "export function LocalMemories(", "function LocalMemories(")
    memories = once(memories, "type Props={scope:",
                    "type Props={initialView?:Place['view'];placeHistory?:Map<string,Place>;scope:")
    memories = once(memories, "function Explorer({scope,", "function Explorer({initialView,placeHistory,scope,")
    # Restore only in-memory positions, never cached note contents or results.
    memories = once(memories, "useState<Place>(initialPlace),[draft,setDraft]=useState('')",
                    """useState<Place>(()=>placeHistory?.get(history.state?.localMemoryEntry)??{
    ...initialPlace,view:initialView??'cards'}),[draft,setDraft]=useState(place.query)""")
    memories = once(memories, "places=useRef(new Map<string,Place>())",
                    "places=useRef(placeHistory??new Map<string,Place>())")
    memories = once(memories, "const id=crypto.randomUUID();entry.current=id;",
                    """const owner=history.state?.workspacePage,prior=history.state?.localMemoryEntry;
  const id=placeHistory?.has(prior)?prior:crypto.randomUUID();entry.current=id;""")
    memories = once(memories, "function restore(event:PopStateEvent){",
                    """function restore(event:PopStateEvent){
   if(placeHistory&&event.state?.workspacePage!==owner){return;}""")
    memories = once(memories, "entries.clear();", "if(!placeHistory){entries.clear();}")
    # Revalidate on nested Back/Forward. A missing note must not be reopened
    # by Retry, but its originating search should remain available.
    memories = once(memories, "closing.current=false;update(next);", "closing.current=false;setRefresh(n=>n+1);update(next);")
    memories = once(memories, "onClick={()=>setLost('')}", """onClick={()=>{
    const entry=history.state?.localMemoryEntry;
    const failed=props.placeHistory?.get(entry);
    if(failed){props.placeHistory?.set(entry,{...failed,selected:'',depth:0,opener:''});}
    setLost('');
  }}""")
    # The saved-note relationship map is distinct from the workspace graph.
    heading = '<h1>Memories</h1>\n   <div'
    memories = once(memories, heading, '{!initialView&&<h1>Memories</h1>}\n   <div')
    return "\n".join(imports) + "\nconst SavedNotes=(()=>{\n" + memories + """
 return {LocalMemories,createHistory:()=>new Map<string,Place>()};
})();
"""


def compose_workspace_graph(graph):
    # Keep the original component and motion/camera behavior. Only this
    # overlay narrows the transport and labels the empty notes result.
    _, body = graph.split("\n\n", 1)
    body = once(body, "export function WorkspaceKnowledge(", "function WorkspaceKnowledge(")
    body = once(body, "transport:LocalAccountTransport;", "transport:ReadTransport;")
    body = once(body, "No memories are visible in this workspace. Choose another workspace above.",
                "No saved notes or imported history are visible to you here.")
    body = once(body, "No memories match this search.", "No saved notes or imported history match this search.")
    return """import {useMemo} from 'react';
import {noteTitle} from '../src/local-memory-links.ts';
import './workspace-knowledge.css';
const WorkspaceKnowledge=(()=>{
""" + body + """
 return WorkspaceKnowledge;
})();
"""


def compose_inventory(source):
    """Use the native successor contract only in its private, verified export."""
    source = once(source, "readLocalSession,readLocalMachines,", "readLocalSession,readLocalMachineList,deviceActions,")
    source = once(source, "const nativeInventory=false;", "const nativeInventory=true;")
    source = once(source, "return {rows:readLocalMachines(raw,true)};", "return readLocalMachineList(raw,true,true);")
    source = once(source, "setSession(value);setPage('account');", """
    const refs=!sessionAlreadyCleared&&session&&sameInventoryOwner(session,value)&&registrationRefs.get(session);
    if(refs){registrationRefs.set(value,refs);}
    setSession(value);setPage('account');""")
    refresh = between(source, " async function refresh(){reset();const current=generation.current;",
                      " useEffect(()=>{const hide=()=>{generation.current++;")
    source = once(source, refresh, (HERE / "inventory-recovery.tsx").read_text())
    rows = between(source, " {rows.map(row=><div key={row.machineId}>", " {confirmation&&<form key={confirmation.row.machineId")
    source = once(source, rows, " {rows.map(device)}\n")
    source = once(source, "{confirmation&&<form key={confirmation.row.machineId",
                  "{confirmation&&<form ref={confirmationTarget} tabIndex={-1} aria-label=\"Confirm device action\" key={confirmation.row.machineId")
    source = once(source, "{confirmation.row.label} ({confirmation.row.machineId})", "{reference(confirmation.row)}")
    source = once(source, "Refresh device list</button>", """Refresh device list</button>
    {uncertain&&<p role="alert">Device change unconfirmed. Refresh the device list before trying again.</p>}
    {(state==='current'||state==='empty')&&capacity&&<Capacity value={capacity}/>}
    {rows.some(row=>row.grantCount!==undefined)&&<p>Partial list. Workspace details were omitted. Workspace changes are unavailable.</p>}""")
    source = once(source, "disabled={busy||!consent||!scopeId||state===",
                  "disabled={busy||capacity?.full||!consent||!scopeId||state===")
    # Clear stale controls immediately when a mutation starts, including
    # when the response is lost. The existing handler checks the exact target.
    source = once(source, "){reset();const current=generation.current;try{const raw=await transport.request('/auth/local/machines/'+action",
                  "){invalidate();const current=generation.current;try{const raw=await deviceWrite('/auth/local/machines/'+action")
    source = once(source, "reset();const current=generation.current;\n  setRows([]);setState('unverified');",
                  "invalidate();const current=generation.current;")
    source = once(source, "const result=await transport.request('/auth/local/machines/workspace/'+action,payload)",
                  "const result=await deviceWrite('/auth/local/machines/workspace/'+action,payload)")
    return source


def compose_ui(root, *, inventory=False):
    ui = root / "ui"
    main = (ui / "main.tsx").read_text()
    # The account owns the signed-in frame. Keep RetainedShell for other profiles.
    main = once(main, "return profile.mode==='identity-only'?",
                "if(profile.mode==='identity-only'&&profile.workspaceSearch){return <LocalAccount profile={profile}/>;}return profile.mode==='identity-only'?")
    explorer = compose_explorer((ui / "local-memories.tsx").read_text())
    graph = compose_workspace_graph((ui / "workspace-knowledge.tsx").read_text())
    account = once((ui / "local-account.tsx").read_text(), "import {WorkspaceKnowledge} from './workspace-knowledge.tsx';", graph)
    results = {
        "main.tsx": main,
        "local-account.tsx": compose_account(account, explorer),
    }
    if inventory:
        results["local-account.tsx"] = compose_inventory(results["local-account.tsx"])
    return results


def prepare_browser(root):
    # The pilot requires its canonical HTTPS origin. Map it to the ephemeral
    # listener only inside this isolated Chromium process, with no DNS fallback.
    runtime = once((root / "tests/browser-runtime.ts").read_text(),
                   "browser=await chromium.launch({headless:true})",
                   "browser=await (await import('./tests/resume-loopback.mjs')).launchLoopback(chromium,data)")
    runtime = once(runtime, "ignoreHTTPSErrors:true", "ignoreHTTPSErrors:false")
    # Do not print page content, request URLs, cookies or raw errors on failure.
    runtime = once(runtime, "page.on('response',r=>{if(r.status()>=400)console.error('Fixture HTTP failure:',new URL(r.url()).pathname,r.status())});page.on('requestfailed',r=>console.error('Fixture request failure:',new URL(r.url()).pathname,r.failure()?.errorText));", "")
    runtime = once(runtime, "catch(error){console.error('Synthetic fixture failure view:',await page?.locator('main').innerText().catch(()=>''));throw error;}",
                   "catch{console.error('safe-stage: browser-'+checks);process.exitCode=1;}")
    with (root / "tests/resume-browser-runtime.ts").open("x") as destination:
        destination.write(runtime)


def prepare(root):
    if fingerprint(root) != (HERE / "pilot.sha256").read_text().strip():
        raise SystemExit("Unrecognized pilot input. Export a fresh copy of " + REVISION)
    ui = root / "ui"
    results = compose_ui(root)
    # All input and integration checks complete before the first write.
    for name, text in results.items():
        (ui / name).write_text(text)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 prepare.py /private/export/foundation")
    prepare(Path(sys.argv[1]).absolute())
