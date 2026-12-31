import {AlluraClient,ConsumerError,type ConsumerOptions} from './consumer-client.js';
import {PersistentDevice,type DevicePin} from './device-client.js';

export function profileDevice():PersistentDevice{
 const {ALLURA_ENDPOINT:endpoint,ALLURA_GROUP_ID:groupId,ALLURA_WORKSPACE_ID:workspaceId,ALLURA_PROFILE_ID:profileId,
  ALLURA_ALLOW_LOOPBACK:loopback,ALLURA_FIXTURE_HUMAN_ORIGIN:origin}=process.env;
 const allowed=['ALLURA_ENDPOINT','ALLURA_GROUP_ID','ALLURA_WORKSPACE_ID','ALLURA_PROFILE_ID','ALLURA_DEVICE_ID',
  'ALLURA_DEVICE_GENERATION','ALLURA_ALLOW_LOOPBACK','ALLURA_FIXTURE_HUMAN_ORIGIN'];
 if(!endpoint||!groupId||!workspaceId||!profileId||
   Object.keys(process.env).some(key=>key.startsWith('ALLURA_')&&!allowed.includes(key)||/^(?:CF_ACCESS_JWT_ASSERTION|CF_AUTHORIZATION|AUTHORIZATION|COOKIE)$/i.test(key))||
   process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0'){throw new ConsumerError('invalid');}
 const scope={endpoint,groupId,workspaceId,profileId};
 if(loopback!==undefined||origin!==undefined){
  // Test-only HTTP requires both explicit settings. The Secret Service
  // constructor independently restricts the authority to literal loopback.
  if(loopback!=='1'||!origin||!endpoint.startsWith('http://')){throw new ConsumerError('invalid');}
  return new PersistentDevice({...scope,allowLoopback:true,humanOrigin:origin});
 }
 return new PersistentDevice(scope);
}
export function profilePin():DevicePin{
 const {ALLURA_DEVICE_ID:deviceId,ALLURA_DEVICE_GENERATION:value}=process.env;
 if(!deviceId||!value||!/^[1-9][0-9]*$/.test(value)||!Number.isSafeInteger(Number(value))){throw new ConsumerError('invalid');}
 return Object.freeze({deviceId,generation:Number(value)});
}

export function consumerConnection():()=>Promise<AlluraClient>{
 if(['ALLURA_PROFILE_ID','ALLURA_DEVICE_ID','ALLURA_DEVICE_GENERATION','ALLURA_FIXTURE_HUMAN_ORIGIN'].some(key=>process.env[key]!==undefined)){
  const pin=profilePin(),device=profileDevice();
  return ()=>device.connect(pin);
 }
 const client=new AlluraClient(consumerEnvironment());
 return async()=>{try{await client.connect();return client;}catch(error){await client.close();throw error;}};
}
function consumerEnvironment():ConsumerOptions{
 const {ALLURA_ENDPOINT:endpoint,ALLURA_GROUP_ID:groupId,ALLURA_WORKSPACE_ID:workspaceId,ALLURA_TOKEN:token,ALLURA_ALLOW_LOOPBACK:loopback}=process.env;
 if(!endpoint||!groupId||!workspaceId||!token||(loopback!==undefined&&loopback!=='1')){throw new ConsumerError('invalid');}
 return {endpoint,groupId,workspaceId,token:async()=>token,allowLoopback:loopback==='1'};
}
export async function readConsumerInput():Promise<Record<string,unknown>>{
 const chunks:Buffer[]=[];let size=0;const timer=setTimeout(()=>process.stdin.destroy(new ConsumerError('unknown')),6000);
 try{for await(const part of process.stdin){const chunk=Buffer.from(part as Uint8Array);size+=chunk.byteLength;if(size>60000){throw new ConsumerError('invalid');}chunks.push(chunk);}const value:unknown=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!value||typeof value!=='object'||Array.isArray(value)){throw new ConsumerError('invalid');}return value as Record<string,unknown>;}
 catch(error){throw error instanceof ConsumerError?error:new ConsumerError('invalid');}finally{clearTimeout(timer);process.stdin.destroy();}
}
