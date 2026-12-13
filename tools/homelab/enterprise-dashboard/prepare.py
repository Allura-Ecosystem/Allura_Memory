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
 useWorkspaceStyles(profile.workspaceSearch===true);""")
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
    return source + "\n" + navigation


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


def prepare(root):
    if fingerprint(root) != (HERE / "pilot.sha256").read_text().strip():
        raise SystemExit("Unrecognized pilot input. Export a fresh copy of " + REVISION)
    ui = root / "ui"
    main = (ui / "main.tsx").read_text()
    # The account owns the signed-in frame. Keep RetainedShell for other profiles.
    main = once(main, "return profile.mode==='identity-only'?",
                "if(profile.mode==='identity-only'&&profile.workspaceSearch){return <LocalAccount profile={profile}/>;}return profile.mode==='identity-only'?")
    explorer = compose_explorer((ui / "local-memories.tsx").read_text())
    results = {
        "main.tsx": main,
        "local-account.tsx": compose_account((ui / "local-account.tsx").read_text(), explorer),
    }
    # All input and integration checks complete before the first write.
    for name, text in results.items():
        (ui / name).write_text(text)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 prepare.py /private/export/foundation")
    prepare(Path(sys.argv[1]).absolute())
