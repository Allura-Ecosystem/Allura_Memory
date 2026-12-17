// A separate, opt-in command for the local profile. It never issues authority.
import {createHash,createPublicKey,randomBytes,verify} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';

const contract='allura-permanent-host-v1';
const origin='https://allura.home.arpa:8443';
const digest=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex');
const hash=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const id=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
type Scope={groupId:string;workspaceId:string;device:string};
type Head={scope:string;revision:number;digest:string};
type Plan={
 contract:typeof contract;
 application:{directory:string;sha256:string};
 provider:{module:string;sha256:string};
 identity:{installationId:string;accountId:string;profileDigest:string};
 scopes:Scope[];
 hosted?:{origin:string;issuer:string;audience:string};
 enrolled:{port:number;clientCaSha256:string;issuer:string;issuerKeySha256:string;limit:8|25;holder:string;floor:Head};
};
type Client={installationId:string;accountId:string;registrationId:string;generation:number;nativeGeneration:number};
type Project={options:{partition:Pick<Scope,'groupId'|'workspaceId'>&{installationId:string};device:string}};
type Host=Project&{
 additionalProjects?:Project[];
 config:{location:string;profileId:string;origin:string;installationId:string;profileDigest:string;port:number;tlsLeafSha256:string};
 clients:{policy:{installationId:string;accountId:string};managedIds:string[];observe:(r:Request)=>Client|undefined};
 observations:{requests:WeakMap<Request,unknown>;peer:string};
 peer:(r:Request)=>string|null;offer:(r:Request)=>unknown;
};
type Dispatch=(request:Request)=>Promise<Response>;
type Service={port:number;fetch:Dispatch;close:()=>Promise<void>};
type Endpoint={host:'127.0.0.1';port:number;origin:string;tlsLeafSha256:string;clientCaSha256:string};
type Channel={
 observations:Host['observations'];peer:Host['peer'];offer:Host['offer'];observe:Host['clients']['observe'];
 listen:(endpoint:Endpoint,dispatch:Dispatch)=>Promise<Endpoint&{close:Service['close'];exited:Promise<number>}>;
};
type Provider={
 host:Host;channel:Channel;head:()=>Head;
 confirm:(nonce:string)=>Promise<{message:string;signature:string}>;
 close:Service['close'];
};

function requireHost(ok:unknown):asserts ok {
 if(!ok){throw new Error('managed_host_unavailable');}
}
function exact(row:object,names:string){
 requireHost(row&&Object.getPrototypeOf(row)===Object.prototype&&Object.keys(row).sort().join(' ')===names);
}
function pathFor(name:string){
 requireHost(typeof name==='string'&&isAbsolute(name)&&resolve(name)===name&&realpathSync(name)===name);
}
function directory(name:string,privateOnly:boolean){
 pathFor(name);
 const stat=lstatSync(name);
 requireHost(stat.isDirectory()&&(stat.uid===process.getuid!()||!privateOnly&&stat.uid===0)&&
  (stat.mode&(privateOnly?0o077:0o022))===0);
}
function pinned(path:string,pin:string,privateOnly=false){
 requireHost(hash(pin));
 pathFor(path);
 directory(dirname(path),privateOnly);
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const stat=fstatSync(fd);
  requireHost(stat.isFile()&&stat.nlink===1&&stat.size>0&&stat.size<=2*1024*1024&&
    (stat.uid===process.getuid!()||!privateOnly&&stat.uid===0)&&(stat.mode&(privateOnly?0o077:0o022))===0);
  const bytes=readFileSync(fd);
  requireHost(bytes.length===stat.size&&digest(bytes)===pin);
  return bytes;
 }finally{closeSync(fd);}
}
function checkHead(head:Head,scope:string){
 exact(head,'digest revision scope');
 requireHost(head.scope===scope&&hash(head.digest)&&Number.isSafeInteger(head.revision)&&head.revision>=0);
 return {scope,revision:head.revision,digest:head.digest};
}
function selection(name:string,pin:string){
 const bytes=pinned(name,pin,true);
 const plan:Plan=JSON.parse(bytes.toString('utf8'));
 requireHost(bytes.equals(Buffer.from(JSON.stringify(plan)))&&plan.contract===contract);
 const {ALLURA_DASHBOARD_ORIGIN:publicOrigin,ALLURA_ACCESS_ISSUER:issuer,ALLURA_DASHBOARD_AUDIENCE:audience}=process.env;
 if(plan.hosted===undefined){
  exact(plan,'application contract enrolled identity provider scopes');
  requireHost(publicOrigin===undefined&&issuer===undefined&&audience===undefined);
 }else{
  exact(plan,'application contract enrolled hosted identity provider scopes');
  exact(plan.hosted,'audience issuer origin');
  requireHost(publicOrigin&&issuer&&audience&&publicOrigin===plan.hosted.origin&&
   issuer===plan.hosted.issuer&&audience===plan.hosted.audience);
 }
 exact(plan.application,'directory sha256');
 exact(plan.provider,'module sha256');
 exact(plan.identity,'accountId installationId profileDigest');
 const {installationId,accountId,profileDigest}=plan.identity;
 requireHost(id(installationId)&&id(accountId)&&hash(profileDigest));
 const e=plan.enrolled;
 exact(e,'clientCaSha256 floor holder issuer issuerKeySha256 limit port');
 requireHost(Number.isInteger(e.port)&&e.port>=1024&&e.port<=65535&&e.port!==8443&&hash(e.clientCaSha256)&&
  typeof e.issuer==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(e.issuer)&&
  hash(e.issuerKeySha256)&&(e.limit===8||e.limit===25));
 const scope=digest(JSON.stringify(['directory-v1',installationId,accountId,e.issuer,e.limit,e.issuerKeySha256]));
 const floor=checkHead(e.floor,scope);
 requireHost(floor.revision>0&&typeof e.holder==='string'&&e.holder.length<=128);
 const key=createPublicKey({key:Buffer.from(e.holder,'base64'),format:'der',type:'spki'});
 const encoded=key.export({format:'der',type:'spki'});
 requireHost(key.asymmetricKeyType==='ed25519'&&encoded.toString('base64')===e.holder&&digest(encoded)!==e.issuerKeySha256);
 const keys=new Set<string>();
 requireHost(Array.isArray(plan.scopes)&&plan.scopes.length>0&&plan.scopes.length<=256);
 for(const item of plan.scopes){
  exact(item,'device groupId workspaceId');
  requireHost(typeof item.groupId==='string'&&/^allura-[a-z0-9][a-z0-9-]{0,79}$/.test(item.groupId)&&
   id(item.workspaceId)&&id(item.device));
  keys.add(item.groupId+'/'+item.workspaceId);
 }
 requireHost(keys.size===plan.scopes.length);
 return {plan,floor,key};
}

// Verify the selected manifest and every referenced byte before importing the
// application. Its own release, migration, profile and lease checks still run.
function applicationSource({directory:root,sha256}:Plan['application']){
 directory(root,false);
 const manifest=JSON.parse(pinned(join(root,'release.json'),sha256).toString('utf8'));
 const entries=Object.entries(manifest.inputs);
 requireHost(manifest.contract==='allura-core-release-v1'&&entries.length===165);
 for(const file of ['src/core-server.ts','src/resume-app.ts','src/native-lifetime.ts','migrations/053-system-device-lifetime.sql']){
  requireHost(Object.hasOwn(manifest.inputs,file));
 }
 for(const [name,pin] of entries){
  requireHost(/^(?:(?:src|migrations|dashboard|scripts)\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)&&hash(pin));
  pinned(join(root,name),pin);
 }
 return pathToFileURL(join(root,'src/core-server.ts')).href;
}
// A holder that stops answering must not pin the ingress or the lease.
async function bounded<T>(work:Promise<T>,signal:AbortSignal){
 signal.throwIfAborted();
 let interrupt!:()=>void;
 const failed=new Promise<never>((_,reject)=>{interrupt=()=>reject(new Error('authority_unavailable'));});
 signal.addEventListener('abort',interrupt,{once:true});
 const deadline=setTimeout(interrupt,5000);
 try{return await Promise.race([work,failed]);}
 finally{clearTimeout(deadline);signal.removeEventListener('abort',interrupt);}
}
function checkpoint(input:ReturnType<typeof selection>,provider:Provider,signal:AbortSignal){
 let last=input.floor;
 return async()=>{
  const nonce=randomBytes(32).toString('hex'),begin=performance.now();
  signal.throwIfAborted();
  const proof=await bounded(provider.confirm(nonce),signal);
  exact(proof,'message signature');
  const head=checkHead(provider.head(),last.scope);
  const message=JSON.stringify({contract:'allura-directory-observation-v1',nonce,head});
  requireHost(performance.now()-begin<5000&&proof.message===message&&typeof proof.signature==='string'&&
   /^[a-f0-9]{128}$/.test(proof.signature)&&verify(null,Buffer.from(message),input.key,Buffer.from(proof.signature,'hex'))&&
   (head.revision>last.revision||isDeepStrictEqual(head,last)));
  last=head;
 };
}
// Capture the routes before validation. Opening the channel and confirming
// the checkpoint can both yield before the application takes its own copy.
// Keep the actual providers and their live consent checks.
function copyProject<T extends Project>(source:T){
 const project={...source},options={...project.options};
 return {...project,options:{...options,partition:{...options.partition}}};
}
function bind(plan:Plan,provider:Provider){
 const {channel}=provider;
 const host=copyProject(provider.host);
 if(host.additionalProjects!==undefined){
  requireHost(Array.isArray(host.additionalProjects));
  host.additionalProjects=Array.from(host.additionalProjects,copyProject);
 }
 const {config,clients}=host;
 const {installationId,accountId,profileDigest}=plan.identity;
 requireHost(config.location==='laptop'&&config.profileId==='local-direct-tls-v1'&&config.origin===origin&&config.port===8443&&
  config.installationId===installationId&&config.profileDigest===profileDigest&&hash(config.tlsLeafSha256)&&
  clients.policy.installationId===installationId&&clients.policy.accountId===accountId);
 const projects=[host,...(host.additionalProjects??[])];
 requireHost(projects.length===plan.scopes.length);
 for(const [index,{options}] of projects.entries()){
  const scope=plan.scopes[index]!;
  requireHost(options.partition.installationId===installationId&&options.partition.groupId===scope.groupId&&
   options.partition.workspaceId===scope.workspaceId&&options.device===scope.device&&clients.managedIds.includes(scope.device));
 }
 requireHost(host.observations===channel.observations&&channel.observations.peer==='127.0.0.1'&&
  [host.peer,host.offer,clients.observe,channel.peer,channel.offer,channel.observe,channel.listen,provider.close].every(fn=>typeof fn==='function'));
 const admitted=new WeakSet<Request>();
 const bound:Host={...host,clients:{...clients,observe:r=>admitted.has(r)?channel.observe(r):clients.observe(r)},
  peer:r=>admitted.has(r)?channel.peer(r):host.peer(r),offer:r=>admitted.has(r)?channel.offer(r):host.offer(r)};
 const endpoint:Endpoint={host:'127.0.0.1',origin,port:plan.enrolled.port,tlsLeafSha256:config.tlsLeafSha256,
  clientCaSha256:plan.enrolled.clientCaSha256};
 // A project's policy device selects its journal. Each observed client
 // still needs its own native grant and consent inside the application.
 function identity(req:Request){
  const url=new URL(req.url),client=channel.observe(req);
  const group=url.searchParams.getAll('group_id'),workspace=url.searchParams.getAll('workspace_id');
  requireHost(client&&client.installationId===installationId&&client.accountId===accountId&&
   channel.peer(req)===endpoint.host&&url.origin===origin&&
   ((url.pathname==='/mcp'&&req.method==='POST')||(url.pathname==='/api/local-machine/capabilities'&&req.method==='GET'))&&
   group.length===1&&workspace.length===1&&id(client.registrationId)&&clients.managedIds.includes(client.registrationId)&&
   plan.scopes.some(s=>s.groupId===group[0]&&s.workspaceId===workspace[0]));
  return structuredClone(client);
 }
 return {bound,endpoint,identity,admitted};
}
async function main(){
 const [name,pin,...extra]=process.argv.slice(2);
 requireHost(name&&pin&&!extra.length&&Bun.version==='1.3.14');
 const input=selection(name,pin);
 const {plan}=input;
 const code=pinned(plan.provider.module,plan.provider.sha256,true);
 const application=applicationSource(plan.application);
 const {startPermanentListener,verifiedHostedProfile}=await import(application);
 requireHost(typeof startPermanentListener==='function');
 // Check the exact application supports this public route before acquiring
 // providers. Its listener checks the same binding again at startup.
 if(plan.hosted){
  requireHost(typeof verifiedHostedProfile==='function'&&isDeepStrictEqual(verifiedHostedProfile(plan.hosted),plan.hosted));
 }
 // Import the verified bytes, never a second resolution of the provider path.
 const specifier='allura-provider:'+plan.provider.sha256;
 const contents=new TextDecoder('utf-8',{fatal:true}).decode(code);
 Bun.plugin({name:'verified-host-provider',setup(builder){
  builder.module(specifier,()=>({contents,loader:'js'}));
 }});
 const {openManagedHost}=await import(specifier);
 requireHost(typeof openManagedHost==='function');
 const stop=new AbortController();
 const end=()=>stop.abort();
 process.on('SIGTERM',end);process.on('SIGINT',end);
 let provider:Provider|undefined,service:Service|undefined,listener:Awaited<ReturnType<Channel['listen']>>|undefined;
 let accepting=false;
 try{
  const source:Provider=provider=await openManagedHost(structuredClone(plan),stop.signal);
  const current=checkpoint(input,source,stop.signal);
  await current();
  const {bound,endpoint,identity,admitted}=bind(plan,source);
  stop.signal.throwIfAborted();
  // Bind the gated enrolled channel first. The browser profile is the
  // last startup step, after both fresh observations have succeeded.
  const started=new WeakSet<Request>();
  listener=await source.channel.listen({...endpoint},async req=>{
   const app=service;
   requireHost(accepting&&app&&!stop.signal.aborted&&!started.has(req));
   started.add(req);
   await current();
   // Native admission consumes this observation. Delivery must use the
   // independent enrollment ticket and fresh checkpoint, never reinsert it.
   requireHost(!stop.signal.aborted&&source.channel.observations.requests.has(req));
   const initial=identity(req);
   admitted.add(req);
   try{
    const reply=await app.fetch(req);
    await current();
    requireHost(isDeepStrictEqual(identity(req),initial));
    return reply;
   }finally{admitted.delete(req);}
  });
  requireHost(Object.entries(endpoint).every(([key,value])=>listener![key as keyof Endpoint]===value));
  let lost=false;
  const stopped=listener.exited.finally(()=>{
   if(!stop.signal.aborted){lost=true;end();}
  });
  await Promise.race([current(),stopped]);
  stop.signal.throwIfAborted();
  service=await startPermanentListener(bound,'profile',plan.hosted);
  requireHost(service?.port===bound.config.port);
  stop.signal.throwIfAborted();
  accepting=true;
  console.log(JSON.stringify({contract,event:'ready'}));
  await Promise.race([
   new Promise<void>(resolve=>stop.signal.addEventListener('abort',()=>resolve(),{once:true})),
   stopped,
  ]);
  requireHost(!lost);
 }finally{
  accepting=false;
  end();
  try{
   const drained=await Promise.allSettled([Promise.resolve().then(()=>listener?.close()),Promise.resolve().then(()=>service?.close())]);
   requireHost(drained.every(result=>result.status==='fulfilled'));
  }finally{
   try{await provider?.close();}finally{process.off('SIGTERM',end);process.off('SIGINT',end);}
  }
 }
 console.log(JSON.stringify({contract,event:'closed'}));
}
if(import.meta.main){
 try{await main();}
 catch{console.error(JSON.stringify({contract,outcome:'unavailable'}));process.exitCode=1;}
}
