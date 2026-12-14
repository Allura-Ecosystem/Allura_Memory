// Server-only simulation. No URLs, invitations, messages or real app launch.
import {randomUUID,timingSafeEqual} from 'node:crypto';

type Workspace={groupId:string;workspaceId:string};
type Project=Workspace&{installationId:string};
export type BuzzSession=Project&{
  principal:string;account:string;accountRevision:number;sessionId:string;generation:number;
  read:boolean;manageBuzz:boolean;csrf:string;viewer:string;
};
export type Mapping=Project&{community:string;revision:number;verified:boolean;compatible:boolean};
export type LocalClient={
  // The client resolves its own selection, viewer and current membership.
  // It receives no Allura values. A local open is synchronous and atomic.
  current:()=>{community:string;viewer:string;member:boolean;generation:number;verified:boolean};
  open:()=>boolean;
};
type Dependencies={
  resolve:(request:Request,scope:Workspace)=>BuzzSession|undefined;
  mapping:(scope:Project)=>Mapping|undefined;
  prepare:()=>Promise<LocalClient>;
  now?:()=>number;
};
type Action='read'|'enable'|'disable'|'prepare'|'open';
type Input=Workspace&{requestId:string;action:Action;ticket?:string};
type Configuration={mapping:string;mappingRevision:number|null;revision:number;enabled:boolean};
type Ticket={binding:string;expires:number;launch?:{client:LocalClient;generation:number}};
type Change=Project&{requestId:string;at:string;actor:string;revision:number;enabled:boolean;mappingRevision:number|null};
export const buzzPath='/auth/local/workspace/buzz';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const valid=(s:unknown)=>typeof s==='string'&&s.trim().length>0&&s.length<=200;
const positive=(n:number)=>Number.isSafeInteger(n)&&n>0;
function parse(text:string){
  const input=JSON.parse(text) as Input;
  if(!input||JSON.stringify(input)!==text||!['read','enable','disable','prepare','open'].includes(input.action)||
      !valid(input.groupId)||!/^allura-[a-z0-9][a-z0-9-]{0,79}$/.test(input.groupId)||
      !valid(input.workspaceId)||!uuid.test(input.workspaceId)||!valid(input.requestId)||!uuid.test(input.requestId)||
      !Object.keys(input).every(key=>['groupId','workspaceId','requestId','action','ticket'].includes(key))||
      (input.action==='read'?input.ticket!==undefined:!valid(input.ticket)||!uuid.test(input.ticket!))){
    throw new Error('invalid');
  }
  return input;
}
class Refusal extends Error{
  readonly status:number;
  constructor(status:number){super('Buzz request refused');this.status=status;}
}
function ensure(condition:unknown,status=403):asserts condition{
  if(!condition){throw new Refusal(status);}
}

export function createBuzz(origin:string,dependencies:Dependencies){
  const now=dependencies.now??Date.now;
  const configurations=new Map<string,Configuration>();
  const tickets=new Map<string,Ticket>();
  const changes:Change[]=[];
  const headers={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'};
  const refuse=(status:number)=>new Response(null,{status,headers});
  function current(request:Request,{groupId,workspaceId}:Workspace){
    const session=dependencies.resolve(request,{groupId,workspaceId});
    const token=request.headers.get('x-allura-csrf');
    ensure(session&&session.groupId===groupId&&session.workspaceId===workspaceId&&session.read===true&&
      [session.principal,session.account,session.sessionId,session.installationId].every(valid)&&
      positive(session.accountRevision)&&positive(session.generation)&&
      token&&/^[A-Za-z0-9_-]{43}$/.test(token)&&/^[A-Za-z0-9_-]{43}$/.test(session.csrf)&&
      timingSafeEqual(Buffer.from(session.csrf),Buffer.from(token))&&!request.signal.aborted);
    const {installationId,principal,account,accountRevision,sessionId,generation,viewer}=session;
    const project={installationId,groupId,workspaceId};
    const key=JSON.stringify(project);
    const config=configurations.get(key)??{revision:0,enabled:false,mapping:'',mappingRevision:null};
    const map=dependencies.mapping(project);
    const supported=!!map&&map.installationId===installationId&&map.groupId===groupId&&map.workspaceId===workspaceId&&
      map.verified===true&&map.compatible===true&&positive(map.revision)&&valid(map.community);
    const identity=supported?JSON.stringify([map.community,map.revision]):'';
    const manage=session.manageBuzz===true;
    const binding=JSON.stringify([key,principal,account,sessionId,generation,viewer,accountRevision,manage,config.revision,identity]);
    return {project,key,config,identity,manage,binding,viewer,accountRevision,principal,
      available:supported&&(!config.enabled||config.mapping===identity),
      community:supported?map.community:'',mappingRevision:supported?map.revision:null};
  }
  function verify(client:LocalClient,frame:ReturnType<typeof current>){
    const claim=client.current();
    ensure(claim&&claim.verified===true&&claim.member===true&&positive(claim.generation)&&
      valid(frame.viewer)&&claim.viewer===frame.viewer&&claim.community===frame.community,424);
    return claim.generation;
  }
  async function prepareUntil(signal:AbortSignal,deadline:number){
    const remaining=deadline-now();
    ensure(!signal.aborted&&remaining>0,409);
    let timeout:ReturnType<typeof setTimeout>|undefined;
    let cancel:()=>void=()=>{};
    const stopped=new Promise<never>((_,reject)=>{
      cancel=()=>reject(new Refusal(409));
      signal.addEventListener('abort',cancel,{once:true});
      timeout=setTimeout(cancel,Math.min(remaining,15_000));
    });
    try{return await Promise.race([stopped,dependencies.prepare()]);}
    finally{
      clearTimeout(timeout);
      signal.removeEventListener('abort',cancel);
    }
  }
  async function handle(request:Request){
    if(request.url!==origin+buzzPath||request.method!=='POST'||request.headers.get('origin')!==origin||
       request.headers.get('sec-fetch-site')!=='same-origin'||request.headers.has('authorization')||
       request.headers.has('cf-access-jwt-assertion')||request.headers.get('content-type')!=='application/json'){
      return refuse(403);
    }
    let input:Input;
    try{
      const length=Number(request.headers.get('content-length'));
      if(!Number.isSafeInteger(length)||length<1||length>2048){return refuse(400);}
      const bytes=await request.arrayBuffer();
      if(bytes.byteLength!==length){return refuse(400);}
      input=parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    }catch{return refuse(400);}
    let started=false;
    try{
      const {requestId,action}=input;
      let frame=current(request,input);
      for(const [key,ticket] of tickets){if(ticket.expires<=now()){tickets.delete(key);}}
      let launch:Ticket['launch'];
      if(action!=='read'){
        const prior=tickets.get(input.ticket!);
        ensure(prior&&prior.binding===frame.binding&&prior.expires>now(),409);
        tickets.delete(input.ticket!);
        ensure((action==='open')===!!prior.launch,409);
        if(action==='enable'||action==='disable'){
          const enabled=action==='enable';
          ensure(frame.manage);
          ensure(frame.config.enabled!==enabled&&(!enabled||frame.available)&&
            !changes.some(change=>change.requestId===requestId&&change.installationId===frame.project.installationId&&
              change.groupId===frame.project.groupId&&change.workspaceId===frame.project.workspaceId),409);
          const revision=frame.config.revision+1;
          const mappingRevision=enabled?frame.mappingRevision:frame.config.mappingRevision;
          started=true;
          changes.push({...frame.project,requestId,at:new Date(now()).toISOString(),actor:frame.principal,
            revision,enabled,mappingRevision});
          configurations.set(frame.key,{enabled,revision,mappingRevision,mapping:enabled?frame.identity:''});
          frame=current(request,input);
        }else{
          ensure(frame.available&&frame.config.enabled);
          if(action==='prepare'){
            const client=await prepareUntil(request.signal,prior.expires);
            const fresh=current(request,input);
            ensure(fresh.binding===frame.binding&&prior.expires>now(),409);
            launch={client,generation:verify(client,fresh)};
          }else{
            const target=prior.launch!;
            ensure(verify(target.client,frame)===target.generation,424);
            ensure(!request.signal.aborted&&prior.expires>now(),409);
            started=true;
            ensure(target.client.open()===true,503);
          }
        }
      }
      const ticket=randomUUID();
      tickets.set(ticket,{binding:frame.binding,expires:now()+(launch?5000:60_000),...(launch?{launch}:{})});
      return Response.json({...frame.project,requestId,action,ticket,accountRevision:frame.accountRevision,
        enabled:frame.config.enabled,available:frame.available,manage:frame.manage,checkedAt:new Date(now()).toISOString()},{headers});
    }catch(error){
      return refuse(!started&&error instanceof Refusal?error.status:503);
    }
  }
  return {handle,audit:()=>structuredClone(changes)};
}
