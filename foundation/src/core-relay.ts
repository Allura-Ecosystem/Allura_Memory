import {randomBytes} from 'node:crypto';
import {chmod,link,lstat,realpath,unlink} from 'node:fs/promises';
import {createConnection,createServer,isIPv4,type Socket} from 'node:net';
import {dirname,isAbsolute,join,normalize} from 'node:path';
import {fileURLToPath} from 'node:url';
import {verifyCoreRelease} from './core-release.ts';
import {objectFields,privatePlan} from './private-plan.ts';

const loopback='127.0.0.1';
type Pin={socketDevice:string;socketInode:string};
type Endpoint={mode:'unix-client';path:string;pin:Pin;port:number}|
 {mode:'unix-server';path:string;port:number}|
 {mode:'private-bridge';host:string;port:number;peer:string;corePort:number};

function privateAddress(value:unknown):value is string{
 if(typeof value!=='string'||!isIPv4(value)){return false;}
 const [a,b]=value.split('.').map(Number);
 return a===10||(a===192&&b===168)||(a===172&&b!==undefined&&b>=16&&b<=31);
}
function listenerPort(port:unknown):port is number{
 return typeof port==='number'&&Number.isInteger(port)&&port>=1024&&port<=65535&&port!==5432;
}
async function privateParent(path:unknown){
 if(typeof path!=='string'||!isAbsolute(path)||normalize(path)!==path||path.endsWith('/')||
    /[\u0000-\u001f\u007f]/u.test(path)||Buffer.byteLength(path)>107){throw new Error();}
 const dir=dirname(path),info=await lstat(dir);
 if(await realpath(dir)!==dir||!info.isDirectory()||info.uid!==process.geteuid?.()||(info.mode&0o7777)!==0o700){throw new Error();}
 return path;
}
async function socketIdentity(path:string,expected?:Pin){
 await privateParent(path);
 const info=await lstat(path,{bigint:true});
 if(!info.isSocket()||info.nlink!==1n||info.uid!==BigInt(process.geteuid!())||(info.mode&0o7777n)!==0o600n){throw new Error();}
 const pin={socketDevice:String(info.dev),socketInode:String(info.ino)};
 if(expected&&(expected.socketDevice!==pin.socketDevice||expected.socketInode!==pin.socketInode)){throw new Error();}
 return pin;
}
async function endpoint(configPath:string,planPath:string):Promise<Endpoint>{
 const {profile,plan}=await privatePlan(configPath,planPath);
 const common=['configSha256','socketPath'];
 if('mode' in plan){
  const {mode,socketPath,socketDevice,socketInode}=objectFields(plan,[...common,'mode','socketDevice','socketInode']);
  const origin=new URL(profile.origin),port=Number(origin.port);
  if(mode!=='unix-client'||typeof socketDevice!=='string'||typeof socketInode!=='string'||origin.hostname!==loopback||
     !listenerPort(port)||port===profile.port){throw new Error();}
  const path=await privateParent(socketPath),pin=await socketIdentity(path,{socketDevice,socketInode});
  return {mode,path,pin,port};
 }
 if('socketPath' in plan){
  const path=await privateParent(objectFields(plan,common).socketPath);
  try{await lstat(path);throw new Error();}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT'){throw error;}}
  return {mode:'unix-server',path,port:profile.port};
 }
 const {listenAddress,listenPort,peerAddress}=objectFields(plan,['configSha256','listenAddress','listenPort','peerAddress']);
 if(!privateAddress(listenAddress)||!privateAddress(peerAddress)||listenAddress===peerAddress||!listenerPort(listenPort)){throw new Error();}
 return {mode:'private-bridge',host:listenAddress,peer:peerAddress,port:listenPort,corePort:profile.port};
}

// Pass the original TLS byte stream to a single pinned destination. No HTTP
// parsing, header injection, TLS termination or plaintext fallback.
function forward(client:Socket,target:Endpoint,active:Set<()=>void>){
 let upstream:Socket|undefined,closed=false,forwarding=false;
 const deadline=setTimeout(close,5000);
 function close(){
  if(closed){return;}
  closed=true;clearTimeout(deadline);active.delete(close);client.destroy();upstream?.destroy();
 }
 // A clean FIN closes one direction. Keep the slot and both inactivity
 // guards until the other direction has also finished. Errors, shutdown
 // and timeouts still tear down both ends immediately.
 let finished=0;
 function disconnected(source:Socket){
  if(!forwarding||!source.readableEnded||++finished===2){close();}
 }
 function transfer(source:Socket,destination:Socket){
  let blocked=false;
  function pump(){
   if(closed||blocked){return;}
   // Read only what we can write. A single pipe() callback may otherwise
   // enqueue hundreds of KiB just before EOF on a slow Unix socket.
   while(source.readableLength>0){
    const chunk=source.read(Math.min(source.readableLength,16384));
    if(chunk===null){return;}
    if(!destination.write(chunk)){
     blocked=true;
     destination.once('drain',()=>{blocked=false;pump();});
     return;
    }
   }
   if(source.readableEnded&&!destination.destroyed&&!destination.writableEnded){destination.end();}
  }
  source.on('readable',()=>{if(!source.readableLength){source.read(0);}pump();});
  source.once('end',pump);
  pump();
 }
 active.add(close);
 client.once('error',close).once('close',()=>disconnected(client)).setTimeout(10000,close);
 if(target.mode==='private-bridge'&&(client.remoteAddress!==target.peer||client.localAddress!==target.host)||
    target.mode==='unix-client'&&(client.remoteAddress!==loopback||client.localAddress!==loopback)){close();return;}
 const header=Buffer.alloc(6);let used=0;
 client.once('end',()=>{if(!forwarding){close();}});
 client.on('data',preface);
 function preface(chunk:Buffer){
  const count=chunk.copy(header,used,0,header.length-used);used+=count;
  if(used<header.length){return;}
  client.pause();client.off('data',preface);
  if(header[0]!==22||header[1]!==3||header[2]!<1||header[2]!>3||header.readUInt16BE(3)<1||header.readUInt16BE(3)>16384||header[5]!==1){close();return;}
  if(chunk.length>count){client.unshift(chunk.subarray(count));}
  void connect().catch(close);
 }
 async function connect(){
  if(target.mode==='unix-client'){await socketIdentity(target.path,target.pin);}
  if(closed){return;}
  const remote=target.mode==='unix-client'?createConnection({path:target.path,allowHalfOpen:true}):
   createConnection({allowHalfOpen:true,host:loopback,port:target.mode==='private-bridge'?target.corePort:target.port});
  upstream=remote;
  remote.once('error',close).once('close',()=>disconnected(remote)).setTimeout(10000,close);
  remote.once('connect',()=>{
   void (async()=>{
    if(target.mode==='unix-client'){await socketIdentity(target.path,target.pin);}
    if(closed){return;}
    clearTimeout(deadline);forwarding=true;
    remote.write(header);
    transfer(remote,client);transfer(client,remote);
   })().catch(close);
  });
 }
}

export async function startPrivateRelay(configPath:string,planPath:string){
 if(process.platform!=='linux'||Bun.version!=='1.3.14'||Object.keys(process.env).some(name=>name.startsWith('ALLURA_'))){throw new Error();}
 const target=await endpoint(configPath,planPath),active=new Set<()=>void>();
 let closing=false,owned:Pin|undefined;
 const server=createServer({allowHalfOpen:true},socket=>{
  if(closing||active.size>=16){socket.destroy();return;}
  forward(socket,target,active);
 });
 server.maxConnections=16;
 async function close(){
  if(closing){return;}
  closing=true;
  for(const stop of active){stop();}
  if(server.listening){await new Promise<void>(resolve=>server.close(()=>resolve()));}
  if(owned&&target.mode==='unix-server'){
   await socketIdentity(target.path,owned);
   await unlink(target.path);
  }
 }
 // Bun removes its bind path at shutdown. Bind under a random private name,
 // publish via atomic no-replace link, then own cleanup of the pinned name.
 const bind=target.mode==='unix-server'?join(dirname(target.path),'.r'+randomBytes(8).toString('hex')):undefined;
 if(bind&&Buffer.byteLength(bind)>107){throw new Error();}
 try{
  await new Promise<void>((resolve,reject)=>{
   server.once('error',reject);
   const ready=()=>{server.off('error',reject);resolve();};
   if(target.mode==='unix-server'){server.listen({path:bind!,backlog:16},ready);}
   else{server.listen({port:target.port,host:target.mode==='unix-client'?loopback:target.host,backlog:16},ready);}
  });
  server.on('error',()=>{process.exitCode=1;void close().catch(()=>{});});
  if(target.mode==='unix-server'&&bind){
   await chmod(bind,0o600);
   const pin=await socketIdentity(bind);
   await link(bind,target.path);await unlink(bind);
   owned=await socketIdentity(target.path,pin);
  }
  return {close,ready:{event:'relay_listening',mode:target.mode,...(owned??{})}};
 }catch(error){await close();throw error;}
}

async function main(){
 process.umask(0o077);
 if(process.argv.length!==4){throw new Error();}
 const release=await verifyCoreRelease(fileURLToPath(new URL('..',import.meta.url)));
 if(!['src/core-relay.ts','src/private-plan.ts','src/core-config.ts'].every(file=>Object.hasOwn(release.inputs,file))){throw new Error();}
 const relay=await startPrivateRelay(process.argv[2]!,process.argv[3]!);
 const stop=()=>{
  const deadline=setTimeout(()=>process.exit(1),5000);
  void relay.close().catch(()=>{process.exitCode=1;}).finally(()=>clearTimeout(deadline));
 };
 process.once('SIGINT',stop);process.once('SIGTERM',stop);
 console.log(JSON.stringify(relay.ready));
}
if(import.meta.main){
 try{await main();}catch{console.error(JSON.stringify({outcome:'unavailable',reason:'private_relay_failed'}));process.exitCode=1;}
}
