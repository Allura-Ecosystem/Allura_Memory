// Development-only authorization. The server supplies all adapters. A browser
// request cannot supply a verifier, a clock, a session or a machine proof.
import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import type {SQL} from 'bun';
import {appRights,type AppRequest,type AppRow,type AppSummary,type ResumeScope} from './resume-contract.ts';
import {localGroup,localUUID,parseLocalJSON,publicDigest} from '../src/local-identity-contract.ts';
import {readLocalMachines} from '../src/local-account-view.ts';
import type {Session} from './resume-session.ts';

type Account={installationId:string;accountId:string};
type Action='read'|'capture'|'search';
export type Access=ResumeScope&{action:Action};
type Binding={deviceId:string;applicationId:string;instanceId:string;kind:'application'|'agent';issuer:string};
type Legacy={kind:'legacy';issuer:string;legacyId:string};
type Target={registrationId:string;generation:number};
export type Registration=Target&{
  binding:Binding|Legacy;expiresAt:number|null;grants:Access[];revoked:boolean;
};
export type Change=({action:'enroll';registrationId:string;binding:Binding;grants:Access[];expiresAt:number|null}
  |Target&({action:'replace';scope:ResumeScope;rights:Action[]}|{action:'rotate'|'revoke'}|{action:'grant'|'remove';grant:Access}))&{operationKey:string};
type Receipt=Target&{receiptId:string;at:number;action:Change['action']|'legacy';revoked:boolean};
type Event={receipt:Receipt;payload:string;registration:Registration};
type Policy=Account&{provisionedOwner:string;system:ResumeScope};
export type ConsentAuthority={
  now:()=>number;
  recheck?:()=>Promise<void>;
  // Separate verified server channels. Missing or ambiguous evidence denies.
  account:()=>Account&{revision:number;projects:Access[];system:Action[]}|undefined;
  owner:()=>Account|undefined;
  consent:()=>Account&{at:number;change:Change}|undefined;
  // Synthetic issuer verification only, fresh on each call. No credential
  // bytes or transport artifacts enter the ledger.
  issuer:()=>Account&Target&{binding:Binding|Legacy;at:number}|undefined;
};
const json=JSON.stringify;
const hash=(body:string)=>createHash('sha256').update(body).digest('hex');
function requireValue(value:unknown,message='denied'):asserts value{if(!value){throw new Error(message);}}
function token(value:string){
  requireValue(typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value),'invalid');
  return value;
}
function exact(value:object,keys:string){
  requireValue(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===keys,'invalid');
}
function scopeOf({groupId,workspaceId}:ResumeScope){return {groupId:token(groupId),workspaceId:token(workspaceId)};}
function same(a:ResumeScope,b:ResumeScope){return a.groupId===b.groupId&&a.workspaceId===b.workspaceId;}
function access(input:Access):Access{
  exact(input,'action,groupId,workspaceId');
  requireValue(['read','capture','search'].includes(input.action),'invalid');
  return {...scopeOf(input),action:input.action};
}
function grants(items:Access[],item:Access){return items.some(candidate=>same(candidate,item)&&candidate.action===item.action);}
function bindingOf(input:Binding|Legacy):Binding|Legacy{
  const issuer=token(input.issuer);
  if(input.kind==='legacy'){return {kind:'legacy',issuer,legacyId:token(input.legacyId)};}
  requireValue(input.kind==='application'||input.kind==='agent','invalid');
  return {deviceId:token(input.deviceId),applicationId:token(input.applicationId),
    instanceId:token(input.instanceId),kind:input.kind,issuer};
}
function normalize(raw:Change):Change{
  const {action}=raw,base={operationKey:token(raw.operationKey),registrationId:token(raw.registrationId)};
  if(action==='enroll'){
    exact(raw,'action,binding,expiresAt,grants,operationKey,registrationId');
    exact(raw.binding,'applicationId,deviceId,instanceId,issuer,kind');
    const binding=bindingOf(raw.binding),expiresAt=raw.expiresAt;
    requireValue(binding.kind!=='legacy'&&(expiresAt===null||Number.isSafeInteger(expiresAt)),'invalid');
    requireValue(Array.isArray(raw.grants)&&raw.grants.length>0&&raw.grants.length<=128,'invalid');
    const list=raw.grants.map(access);
    requireValue(new Set(list.map(entry=>json(entry))).size===list.length,'invalid');
    return {...base,action,binding,expiresAt,grants:list};
  }
  const generation=raw.generation;
  requireValue(Number.isSafeInteger(generation)&&generation>0,'invalid');
  if(action==='replace'){
    exact(raw,'action,generation,operationKey,registrationId,rights,scope');
    exact(raw.scope,'groupId,workspaceId');
    requireValue(Array.isArray(raw.rights)&&raw.rights.every(right=>appRights.includes(right))&&
      new Set(raw.rights).size===raw.rights.length,'invalid');
    return {...base,generation,action,scope:scopeOf(raw.scope),rights:[...raw.rights]};
  }
  if(action==='grant'||action==='remove'){
    exact(raw,'action,generation,grant,operationKey,registrationId');
    return {...base,generation,action,grant:access(raw.grant)};
  }
  exact(raw,'action,generation,operationKey,registrationId');
  requireValue(action==='rotate'||action==='revoke','invalid');
  return {...base,generation,action};
}
export const clientPartition=({installationId,accountId}:Account)=>json(['clients-v1',token(installationId),token(accountId)]);
export function clientMac(key:Uint8Array,project:string,seq:number,previous:string,operation:string,body:string){
  requireValue(key.byteLength===32);
  return createHmac('sha256',key).update(json([project,seq,previous,operation,body])).digest('hex');
}

export function clientConsent(db:SQL,key:Uint8Array,policy:Policy,authority:ConsentAuthority){
  const project=clientPartition(policy),limit=policy.accountId===token(policy.provisionedOwner)?25:8;
  const system=scopeOf(policy.system);
  const matches=(value:Account|undefined)=>!!value&&clientPartition(value)===project;
  const now=()=>{const time=authority.now();requireValue(Number.isSafeInteger(time)&&time>0);return time;};
  const fresh=(at:number)=>{const age=now()-at;return Number.isSafeInteger(at)&&age>=0&&age<=60_000;};
  function account(human:boolean){
    const current=authority.account();
    requireValue(current&&matches(current)&&Number.isSafeInteger(current.revision)&&current.revision>0);
    if(human){requireValue(matches(authority.owner()));}
    return current;
  }
  function assigned(current:ReturnType<typeof account>,item:Access){
    if(item.groupId===system.groupId||item.workspaceId===system.workspaceId){
      return same(item,system)&&current.system.includes(item.action);
    }
    return grants(current.projects,item);
  }
  const expired=(entry:Registration,at=now())=>entry.expiresAt!==null&&entry.expiresAt<=at;
  function verifyMachine(entry:Registration){
    const evidence=authority.issuer();
    requireValue(evidence&&matches(evidence)&&fresh(evidence.at)&&evidence.generation===entry.generation&&
      evidence.registrationId===entry.registrationId&&json(bindingOf(evidence.binding))===json(entry.binding));
  }
  type Ledger={clients:Map<string,Registration>;events:Map<string,Event>;append:(operation:string,event:Event)=>void};
  async function transact<T>(check:()=>void,work:(ledger:Ledger)=>T|Promise<T>){
    check();
    const result=await db.begin(async tx=>{
      await tx`SELECT set_config('statement_timeout','3s',true)`;
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${project},0))`;
      const rows=await tx`SELECT seq,operation,body,mac FROM resume.events WHERE project=${project} ORDER BY seq`;
      let previous='',count=0;
      const clients=new Map<string,Registration>(),events=new Map<string,Event>();
      for(const {seq,operation,body,mac} of rows){
        const expected=clientMac(key,project,++count,previous,operation,body);
        requireValue(count===seq&&/^[a-f0-9]{64}$/.test(mac)&&timingSafeEqual(Buffer.from(expected),Buffer.from(mac)));
        const event=JSON.parse(body) as Event;
        clients.set(event.registration.registrationId,event.registration);
        events.set(operation,event);
        previous=mac;
      }
      check();
      await authority.recheck?.();
      check();
      let pending:{operation:string;event:Event}|undefined;
      const result=await work({clients,events,append:(operation,event)=>{requireValue(!pending);pending={operation,event};}});
      if(pending){
        const {operation,event}=pending,seq=count+1,body=json(event);
        const mac=clientMac(key,project,seq,previous,operation,body);
        await tx`INSERT INTO resume.events(project,seq,operation,body,mac)
          VALUES(${project},${seq},${operation},${body},${mac})`;
      }
      await authority.recheck?.();
      check();
      return result;
    });
    check();
    return result;
  }
  const occupied=(clients:Map<string,Registration>)=>[...clients.values()].filter(item=>!item.revoked);
  async function change(input:Change,expectedVersion?:number){
    const request=normalize(input),operation=hash(request.operationKey),payload=hash(json(request));
    const revision=account(true).revision;
    let proposed:Registration|undefined;
    function check(){
      const current=account(true);
      requireValue(current.revision===revision);
      if(!proposed){return;}
      const approval=authority.consent();
      requireValue(approval&&matches(approval)&&fresh(approval.at)&&hash(json(normalize(approval.change)))===payload);
      if(request.action==='enroll'){verifyMachine(proposed);}
      if(request.action==='replace'){
        for(const action of request.rights){requireValue(!expired(proposed)&&assigned(current,{...request.scope,action}));}
      }else if(request.action!=='revoke'&&request.action!=='remove'){
        requireValue(!expired(proposed)&&proposed.grants.every(grant=>assigned(current,grant)));
      }
    }
    return transact(check,({clients,events,append})=>{
      if(expectedVersion!==undefined){requireValue(events.size===expectedVersion,'stale');}
      const prior=events.get(operation);
      if(prior){requireValue(prior.payload===payload,'conflict');return prior.receipt;}
      const {registrationId,action}=request,entry=clients.get(registrationId);
      if(action==='enroll'){
        requireValue(!entry,'conflict');
        const active=occupied(clients);
        requireValue(active.length<limit,'capacity');
        requireValue(!active.some(item=>item.binding.kind!=='legacy'&&item.binding.instanceId===request.binding.instanceId),'conflict');
        proposed={registrationId,generation:1,revoked:false,binding:request.binding,grants:request.grants,expiresAt:request.expiresAt};
      }else{
        requireValue(entry&&!entry.revoked&&entry.generation===request.generation,'stale');
        proposed={...entry,generation:entry.generation+1,revoked:action==='revoke'};
        if(action==='replace'){
          requireValue(entry.binding.kind!=='legacy');
          const other=entry.grants.filter(item=>!same(item,request.scope));
          requireValue(other.length+request.rights.length<=128);
          proposed.grants=[...other,...request.rights.map(action=>({...request.scope,action}))];
        }
        if(action==='remove'||action==='grant'){
          const grant=request.grant,adding=action==='grant';
          requireValue(grants(entry.grants,grant)!==adding,'conflict');
          if(adding){requireValue(entry.binding.kind!=='legacy'&&entry.grants.length<128);}
          proposed.grants=adding?[...entry.grants,grant]:entry.grants.filter(item=>!grants([item],grant));
        }
      }
      check();
      const receipt={action,registrationId,generation:proposed.generation,revoked:proposed.revoked,receiptId:randomUUID(),at:now()};
      append(operation,{payload,registration:proposed,receipt});
      return receipt;
    });
  }
  function describe({registrationId,generation,expiresAt,binding}:Registration){
    return {registrationId,generation,expiresAt,
      client:binding.kind==='legacy'?null:{deviceId:binding.deviceId,applicationId:binding.applicationId,
        instanceId:binding.instanceId,kind:binding.kind}};
  }
  async function ownerView<T>(scope:ResumeScope|undefined,
    projectView:(clients:Map<string,Registration>,owner:ReturnType<typeof account>,at:number)=>T){
    function current(){
      const owner=account(true);
      if(scope){requireValue(assigned(owner,{...scope,action:'read'}));}
      return owner;
    }
    const revision=current().revision;
    const clients=await transact(()=>requireValue(current().revision===revision),ledger=>ledger.clients);
    const owner=current();
    requireValue(owner.revision===revision);
    return projectView(clients,owner,now());
  }
  // The authenticated owner can recover a slot even after losing every
  // workspace assignment. Never include grants or workspace information.
  function recoveryInventory(){
    return ownerView(undefined,(clients,_,at)=>{
      const registrations=occupied(clients).map(entry=>({...describe(entry),expired:expired(entry,at)}));
      return {occupied:registrations.length,limit,registrations};
    });
  }
  async function inventory(input:ResumeScope){
    exact(input,'groupId,workspaceId');
    const scope=scopeOf(input);
    return ownerView(scope,(clients,owner,at)=>{
      const registrations=[];
      for(const entry of clients.values()){
        const selected=entry.grants.filter(item=>same(item,scope));
        if(!selected.length){continue;}
        const ended=expired(entry,at);
        const actions=entry.revoked||ended?[]:selected.filter(item=>assigned(owner,item)).map(item=>item.action);
        registrations.push({...describe(entry),actions,health:'unknown' as const,
          state:entry.revoked?'revoked':ended?'expired':actions.length?'granted':'unavailable'});
      }
      return {occupied:occupied(clients).length,limit,registrations};
    });
  }
  // Read-only lookup. Capture checks report eligibility only. Never execute
  // a save here, since delivery can still be denied after the lookup.
  async function read<T>(input:Access,lookup:(registrationId:string)=>Promise<T>){
    const target=access(input),revision=account(false).revision;
    const evidence=authority.issuer();
    requireValue(evidence&&matches(evidence)&&fresh(evidence.at));
    const {registrationId,generation}=evidence,binding=json(bindingOf(evidence.binding));
    let selected:Registration|undefined;
    function check(){
      const current=account(false);
      requireValue(current.revision===revision&&assigned(current,target));
      if(selected){verifyMachine(selected);requireValue(!expired(selected));}
    }
    async function authorize(){
      await transact(check,({clients})=>{
        const item=clients.get(registrationId);
        requireValue(item&&!item.revoked&&item.generation===generation&&json(item.binding)===binding&&grants(item.grants,target));
        selected=item;
        check();
      });
    }
    await authorize();
    const result=await lookup(registrationId);
    await authorize();
    return result;
  }
  // A save holds the account lock through the native operation. Never run it
  // through read(), whose callback is deliberately outside the transaction.
  function capture<T>(scope:ResumeScope,save:()=>Promise<T>){
    const target=access({...scopeOf(scope),action:'capture'}),revision=account(false).revision;
    let entry:Registration|undefined;
    function check(){
      const owner=account(false);
      requireValue(revision===owner.revision&&assigned(owner,target));
      if(entry){verifyMachine(entry);requireValue(!expired(entry));}
    }
    return transact(check,async({clients})=>{
      const evidence=authority.issuer();
      requireValue(evidence);
      entry=clients.get(evidence.registrationId);
      requireValue(entry&&!entry.revoked&&grants(entry.grants,target));
      check();
      return save();
    });
  }
  // Presence, including tombstones, cannot be inferred from a negotiation
  // offer or a currently available issuer. Preserve it across restarts.
  function managed(id:string){return transact(()=>{},({clients})=>{
    const row=clients.get(id);return !!row&&row.binding.kind!=='legacy';
  });}
  function snapshot(scope:ResumeScope|undefined,key?:string){
    const revision=account(true).revision;
    function check(){
      const owner=account(true);
      requireValue(revision===owner.revision&&(!scope||assigned(owner,{...scope,action:'read'})));
    }
    return transact(check,({clients,events})=>{
      const at=now(),active=occupied(clients);
      const records=active.map(entry=>({...describe(entry),expired:expired(entry,at),
        legacyId:entry.binding.kind==='legacy'?entry.binding.legacyId:null,
        rights:scope?entry.grants.filter(item=>same(item,scope)).map(item=>item.action):[]}));
      const owner=account(true);
      return {records,observedAt:at,limit,version:events.size,known:new Set(clients.keys()),occupied:active.length,
        saved:!!key&&events.has(hash(key)),allowed:scope?appRights.filter(action=>assigned(owner,{...scope,action})):[]};
    });
  }
  return {change,read,inventory,recoveryInventory,capture,managed,snapshot};
}

// The trusted directory and observations have different jobs. The former
// selects managed native identities even while the issuer is unavailable.
// An observation must concern the exact incoming request and native proof.
export type VerifiedClient=Account&Target&{binding:Binding;at:number;nativeGeneration:number};
// Use the same canonical tuple as native-lifetime.instanceDigest. Timed
// registrations keep their existing opaque labels on both profiles.
export function matchesInstance(installation:string,client:Pick<Binding,'deviceId'|'applicationId'|'instanceId'>|null,digest:unknown){
  if(!client||typeof digest!=='string'){return false;}
  try{
    return digest===publicDigest('native-instance-v1',[installation,client.deviceId,client.applicationId,client.instanceId].map(localUUID));
  }catch{return false;}
}
export type ClientProvision={
  db:SQL;key:Uint8Array;policy:Policy;now:()=>number;account:ConsentAuthority['account'];
  managedIds:readonly string[];
  permanentReady?:boolean;
  // Trusted directory labels are presentation only. Never infer identity,
  // enrollment, or authority from the strings displayed in the browser.
  display?:(registrationId:string)=>{device:string;app:string}|undefined;
  candidates:(scope:ResumeScope)=>VerifiedClient[];
  observe:(request:Request)=>VerifiedClient|undefined;
};
export function parseApps(text:string,recovery:boolean):AppRequest{
  const raw=parseLocalJSON(text) as AppRequest;
  requireValue(raw&&Object.keys(raw).every(k=>['requestId','operationKey','choice','approval',...(recovery?[]:['groupId','workspaceId'])].includes(k)));
  localUUID(raw.requestId);
  if(!recovery){localGroup(raw.groupId);localUUID(raw.workspaceId);}
  if(raw.operationKey!==undefined){localUUID(raw.operationKey);}
  if(raw.choice!==undefined){
    const c=raw.choice;
    exact(c,'action,duration,handle,rights');
    requireValue(raw.operationKey&&/^[a-f0-9]{64}$/.test(c.handle)&&
      (recovery?c.action==='revoke':['connect','replace','rotate','revoke'].includes(c.action))&&
      Array.isArray(c.rights)&&new Set(c.rights).size===c.rights.length&&c.rights.every(a=>appRights.includes(a))&&
      (c.action==='connect'?['day','until-revoked'].includes(c.duration):c.duration==='unchanged')&&
      (c.action==='replace'||(c.action==='connect'?c.rights.length>0:!c.rights.length))&&
      (!c.rights.length||c.rights.includes('read')));
  }
  if(raw.approval!==undefined){
    exact(raw.approval,'confirmation,issued');
    requireValue(raw.choice&&Number.isSafeInteger(raw.approval.issued)&&/^[a-f0-9]{64}$/.test(raw.approval.confirmation));
  }
  return recovery?{...raw,groupId:'',workspaceId:''}:raw;
}

class InventoryMismatch extends Error{}

export async function ownerApps(p:ClientProvision,input:AppRequest,session:Session,signal:AbortSignal,
  authorize:(signal:AbortSignal)=>Promise<void>,inventory:()=>Promise<unknown>){
  const attempt=()=>ownerAppsAttempt(p,input,session,signal,authorize,inventory);
  // Only an unconfirmed preview can start over. Keep the original handle
  // and deadline, and rebuild the entire projection and its authority checks.
  if(!input.choice||!input.operationKey||input.approval){return attempt();}
  try{return await attempt();}
  catch(error){
    if(!(error instanceof InventoryMismatch)){throw error;}
    signal.throwIfAborted();
    return attempt();
  }
}

async function ownerAppsAttempt(p:ClientProvision,input:AppRequest,session:Session,signal:AbortSignal,
  authorize:(signal:AbortSignal)=>Promise<void>,inventory:()=>Promise<unknown>){
  const {accountId,accountRevision,principalId}=session,{installationId}=session.installation;
  const owner={installationId,accountId},scope=input.workspaceId?scopeOf(input):undefined;
  requireValue(clientPartition(owner)===clientPartition(p.policy));
  const selected=scope&&session.scopes.find(s=>same(s,scope));
  const mac=(message:unknown)=>createHmac('sha256',p.key).update(json(['apps-v1',owner,principalId,
    session.csrfToken,accountRevision,scope,message])).digest('hex');
  const operation=input.operationKey&&mac(['operation',input.operationKey]);
  let change:Change|undefined,candidate:VerifiedClient|undefined;
  const account=()=>{
    signal.throwIfAborted();
    const current=p.account();
    requireValue(current?.revision===accountRevision);
    return current;
  };
  const native=async()=>readLocalMachines(await inventory(),true);
  const machines=await native();
  function uniqueMachine(id:string){
    const matches=machines.filter(row=>row.machineId===id);
    return matches.length===1?matches[0]:undefined;
  }
  function candidates(){
    if(!scope){return [];}
    const list=p.candidates(scope);
    requireValue(list.length<=25&&new Set(list.map(item=>item.registrationId)).size===list.length);
    return list.filter(item=>{
      const row=uniqueMachine(item.registrationId);
      return row&&row.status==='current'&&row.generation===item.nativeGeneration&&p.managedIds.includes(row.machineId)&&
        clientPartition(item)===clientPartition(owner)&&['application','agent'].includes(item.binding.kind)&&
        Number.isSafeInteger(item.at)&&item.at<=p.now()&&p.now()-item.at<=60_000;
    });
  }
  async function recheck(){
    signal.throwIfAborted();
    if(json(await native())!==json(machines)){throw new InventoryMismatch('stale');}
    if(scope){
      if(candidate){
        const fresh=candidates().find(item=>item.registrationId===candidate!.registrationId);
        requireValue(fresh&&json({...fresh,at:0})===json({...candidate,at:0}),'stale');
      }
    }
    await authorize(signal);
    signal.throwIfAborted();
    account();
  }
  const ledger=clientConsent(p.db,p.key,p.policy,{account,now:p.now,owner:()=>owner,
    consent:()=>change&&input.approval?{...owner,at:input.approval.issued,change}:undefined,
    issuer:()=>candidate,recheck});
  async function view(){
    const snapshot=await ledger.snapshot(scope,operation);
    const rows:AppRow[]=[],targets=new Map<string,Target&{candidate?:VerifiedClient}>();
    const available=candidates().filter(item=>!snapshot.known.has(item.registrationId)&&item.generation===1);
    function add(entry:typeof snapshot.records[number],pending?:VerifiedClient){
      const {registrationId,generation,client,expiresAt,rights}=entry;
      const machine=uniqueMachine(registrationId);
      const canRetire=!!(!scope&&!client&&entry.legacyId===registrationId&&!p.managedIds.includes(registrationId)&&
        machine&&machine.generation===generation&&Date.parse(machine.expiresAt)===expiresAt&&
        (machine.status==='revoked'||machine.status==='expired'&&Date.parse(machine.expiresAt)<=Date.now()));
      const primary=!!(scope&&machine&&same(machine,scope));
      const additional=scope&&machine?.grants?.find(g=>same(g,scope));
      const ceiling=primary?machine?.ceiling:additional?.ceiling;
      const live=machine?.expiresAt==='until-revoked'?
        p.permanentReady===true&&p.managedIds.includes(registrationId)&&'instanceDigest' in machine&&matchesInstance(installationId,client,machine.instanceDigest):
        !!machine&&Date.parse(machine.expiresAt)>Date.now();
      const valid=machine?.status==='current'&&live&&ceiling?.includes('memory:read');
      const allowed=valid&&!entry.expired?snapshot.allowed.filter(action=>{
        if(action==='search'){return primary||additional?.approvedSearch===true;}
        if(action==='capture'){return selected?.capabilities.includes('memory:capture')&&ceiling?.includes('memory:capture');}
        return true;
      }):[];
      if(scope&&!rights.length&&!valid){return;}
      let display=client;
      if(client&&(machine?.expiresAt==='until-revoked'||/^[a-f0-9]{8}-[a-f0-9]{4}-/i.test(client.instanceId))){
        const labels=p.display?.(registrationId);
        const safe=(value:string|undefined,fallback:string)=>value&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(value)?value:fallback;
        display={kind:client.kind,applicationId:safe(labels?.app,client.kind==='agent'?'Agent':'App'),
          deviceId:safe(labels?.device,'Device'),instanceId:'Ref-'+mac(['ref',registrationId]).slice(0,10)};
      }
      const handle=mac(['target',snapshot.version,entry,pending&&{...pending,at:0},machine,allowed,display]);
      targets.set(handle,{registrationId,generation,...(pending?{candidate:pending}:{})});
      rows.push({handle,client:display,rights,expiresAt,allowed,canRetire,searchUnverified:primary&&allowed.includes('search'),
        nativeUntil:valid?machine.expiresAt:null,
        state:!scope?'occupied':pending?'pending':entry.expired?'expired':!valid?'unavailable':rights.length?'connected':'disconnected'});
    }
    for(const item of available){
      if(snapshot.records.some(row=>row.client?.instanceId===item.binding.instanceId)||
        available.some(other=>other!==item&&other.binding.instanceId===item.binding.instanceId)){continue;}
      const {deviceId,applicationId,instanceId,kind}=bindingOf(item.binding) as Binding;
      add({registrationId:item.registrationId,generation:1,rights:[],expired:false,expiresAt:null,legacyId:null,
        client:{deviceId,applicationId,instanceId,kind}},item);
    }
    for(const row of snapshot.records){add(row);}
    const summary:AppSummary={requestId:input.requestId,installationId,accountRevision,observedAt:snapshot.observedAt,
      groupId:input.groupId,workspaceId:input.workspaceId,verifiedAt:new Date().toISOString(),
      system:!!scope&&same(scope,p.policy.system),occupied:snapshot.occupied,limit:snapshot.limit,rows};
    return {summary,targets,snapshot};
  }
  const initial=await view();
  let {summary,snapshot}=initial;
  const {choice,approval}=input;
  if(choice&&operation){
    const target=initial.targets.get(choice.handle),row=summary.rows.find(r=>r.handle===choice.handle);
    requireValue(target&&row,'stale');
    const {registrationId,generation}=target;
    candidate=target.candidate;
    const base={operationKey:operation,registrationId},issued=approval?.issued??p.now();
    requireValue(issued<=p.now()&&p.now()-issued<=60000,'stale');
    requireValue(choice.rights.every(action=>row.allowed.includes(action)));
    if(choice.action==='connect'){
      requireValue(scope&&candidate&&snapshot.occupied<snapshot.limit);
      change={...base,action:'enroll',binding:candidate.binding,expiresAt:choice.duration==='day'?issued+86400000:null,
        grants:choice.rights.map(action=>({...scope,action}))};
    }else{
      requireValue(!candidate&&(row.client||row.canRetire&&choice.action==='revoke'));
      if(choice.action==='replace'){
        requireValue(scope);
        change={...base,generation,action:'replace',scope,rights:choice.rights};
      }else{change={...base,generation,action:choice.action};}
    }
    const confirmation=mac(['preview',choice.handle,issued,normalize(change)]);
    if(!approval){summary.approval={issued,confirmation};}
    else{
      requireValue(confirmation===approval.confirmation,'stale');
      await ledger.change(change,snapshot.version);
      ({summary,snapshot}=await view());
    }
  }
  if(operation&&!summary.approval){summary.outcome=snapshot.saved?'saved':'unconfirmed';}
  await recheck();
  if(summary.approval){
    // The first transaction released its lock before the final session
    // check. A second session may have revoked the target in between.
    const delivery=clientConsent(p.db,p.key,p.policy,{account,now:p.now,owner:()=>owner,
      consent:()=>undefined,issuer:()=>undefined});
    const latest=await delivery.snapshot(scope,operation);
    requireValue(latest.version===snapshot.version&&json(latest.records)===json(snapshot.records)&&
      json(latest.allowed)===json(snapshot.allowed),'stale');
    await authorize(signal);
    signal.throwIfAborted();
    account();
  }
  return summary;
}
