import {spawn} from 'node:child_process';
import {type Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {ConsumerError,type Outcome} from './consumer-client.js';
import {parseHumanIdentity,verifyHumanProof} from './human-proof.js';
import {PersistentDevice,type DeviceOptions,type DevicePin} from './device-client.js';
import {SecretStoreError} from './device-secret-store.js';
import {DEVICE_ACTIONS,DEVICE_LIMITS,deviceCommandOutput,type DeviceAction} from './device-contract.js';

export type DeviceOperation =
 | Readonly<{operation:'device-begin';label:string;actions:readonly DeviceAction[]}>
 | Readonly<{operation:'device-resume';pin?:DevicePin}>
 | Readonly<{operation:'device-rotate'|'device-revoke';pin:DevicePin}>;
type ExpectedHuman=Readonly<{issuer:string;audience:string;subject:string}>;
export type ApprovedDeviceProfile=DeviceOptions&Readonly<{human:ExpectedHuman&Readonly<{keys:readonly Readonly<{kid:string;pem:string}>[]}>}>;
type Login = (scope:DeviceOptions,expected:ExpectedHuman)=>Promise<string>;

function approvedIdentity(profile:ApprovedDeviceProfile){
 try{
  const {human}=profile;
  if(!human||typeof human!=='object'||Array.isArray(human)||Object.keys(human).length!==4||
     !['issuer','audience','subject','keys'].every(key=>Object.hasOwn(human,key))){throw new Error();}
  const {issuer,audience,subject,keys}=human;
  if(typeof subject!=='string'||!subject||subject!==subject.trim()||Buffer.byteLength(subject)>512||
     /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(subject)){throw new Error();}
  const origin=new URL(profile.humanOrigin??profile.endpoint);
  // Snapshot both expected claims and public verification keys before login.
  const verifier=parseHumanIdentity({issuer,audience,keys},origin);
  return {expected:Object.freeze({issuer,audience,subject}),verifier};
 }catch{throw new ConsumerError('invalid');}
}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const outcomes:readonly Outcome[]=['invalid','unauthenticated','forbidden','conflict','not_found','unavailable','unknown'];

// The trusted host owns authentication. This adapter passes its one fresh
// assertion to one sibling process only. It runs no listener or shell.
export async function runDeviceCommand(options:ApprovedDeviceProfile,request:DeviceOperation,login:Login):Promise<Record<string,unknown>>{
 if(process.release.name!=='node'||process.versions.bun||process.platform!=='linux'||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0'){throw new ConsumerError('invalid');}
 const {endpoint,groupId,workspaceId,profileId,allowLoopback,humanOrigin}=options;
 const scope=Object.freeze({endpoint,groupId,workspaceId,profileId,...(allowLoopback===true?{allowLoopback:true,humanOrigin}: {})});
 const env:NodeJS.ProcessEnv={ALLURA_ENDPOINT:endpoint,ALLURA_GROUP_ID:groupId,ALLURA_WORKSPACE_ID:workspaceId,ALLURA_PROFILE_ID:profileId};
 for(const key of ['PATH','HOME','XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_RUNTIME_DIR','DBUS_SESSION_BUS_ADDRESS','LANG','NODE_EXTRA_CA_CERTS']){
  if(process.env[key]!==undefined){env[key]=process.env[key];}
 }
 if(allowLoopback===true){
  if(!humanOrigin||!endpoint.startsWith('http://')){throw new ConsumerError('invalid');}
  env.ALLURA_ALLOW_LOOPBACK='1';env.ALLURA_FIXTURE_HUMAN_ORIGIN=humanOrigin;
 }else if(humanOrigin!==undefined){throw new ConsumerError('invalid');}
 // Validate canonical origin, scope and local store prerequisites before login.
 try{new PersistentDevice(scope,env);}catch(error){
  throw new ConsumerError(error instanceof SecretStoreError&&error.code==='unavailable'?'unavailable':'invalid');
 }
 const {expected,verifier}=approvedIdentity(options);
 const {operation}=request;
 let body='{}';
 if(operation==='device-begin'){
  const {label,actions}=request;
  if(typeof label!=='string'||!label.trim()||Buffer.byteLength(label)>DEVICE_LIMITS.labelBytes||/[\u0000-\u001f\u007f]/u.test(label)||
   !Array.isArray(actions)||!actions.includes('memory:read')||new Set(actions).size!==actions.length||actions.some(a=>!DEVICE_ACTIONS.includes(a))){throw new ConsumerError('invalid');}
  body=JSON.stringify({label,actions});
 }else{
  if(!['device-resume','device-rotate','device-revoke'].includes(operation)){throw new ConsumerError('invalid');}
  const {pin}=request;
  if(pin!==undefined){
   if(!uuid.test(pin.deviceId)||!Number.isSafeInteger(pin.generation)||pin.generation<1){throw new ConsumerError('invalid');}
   env.ALLURA_DEVICE_ID=pin.deviceId;env.ALLURA_DEVICE_GENERATION=String(pin.generation);
  }else if(operation!=='device-resume'){throw new ConsumerError('invalid');}
 }
 let proof:Buffer;
 try{
  const assertion=await login(scope,expected);
  if(typeof assertion!=='string'||assertion.length>16384||!/^[-A-Za-z0-9_]+\.[-A-Za-z0-9_]+\.[-A-Za-z0-9_]+$/.test(assertion)){throw new Error();}
  const identity=verifyHumanProof({assertion},verifier);
  if(identity.subject!==expected.subject){throw new Error();}
  proof=Buffer.from(assertion);
 }catch{throw new ConsumerError('unauthenticated');}
 try{
  const cli=fileURLToPath(new URL('./consumer-cli.js',import.meta.url));
  const child=spawn(process.execPath,[cli,operation],{env,stdio:['pipe','pipe','pipe','pipe'],timeout:15000,killSignal:'SIGKILL'});
  const channel=child.stdio[3] as Writable;
  const stdout:Buffer[]=[],stderr:Buffer[]=[];let size=0;
  const done=new Promise<number|null>((resolve,reject)=>{
   child.once('error',reject);child.once('close',resolve);
   for(const [stream,chunks] of [[child.stdout,stdout],[child.stderr,stderr]] as const){
    stream!.on('data',(chunk:Buffer)=>{
     size+=chunk.length;
     if(size>16384){child.kill('SIGKILL');}else{chunks.push(chunk);}
    });
   }
   child.stdin!.once('error',()=>{});channel.once('error',()=>{});
  });
  child.stdin!.end(body);channel.end(proof,()=>proof.fill(0));
  const exit=await done;
  if(size>16384){throw new Error();}
  const result=deviceCommandOutput(exit,stdout,stderr);
  const failure=outcomes.find(outcome=>outcome===result.outcome);
  if(exit===1&&failure){throw new ConsumerError(failure);}
  if(exit!==0||typeof result.outcome!=='string'||!['pending','issued','rotated','revoked'].includes(result.outcome)||
   Object.keys(result).some(key=>!['outcome','enrollmentId','revision','deviceId','generation','expiresAt'].includes(key))){throw new Error();}
  return result;
 }catch(error){throw error instanceof ConsumerError?error:new ConsumerError('unknown');}
 finally{proof.fill(0);}
}
