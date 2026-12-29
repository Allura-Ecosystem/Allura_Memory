#!/usr/bin/env node
import {ConsumerError,DISCLOSURE} from './consumer-client.js';
import {type MemoryTool} from './consumer-contract.js';
import {consumerConnection,readConsumerInput,profileDevice,profilePin} from './consumer-runtime.js';
import {setTimeout as delay} from 'node:timers/promises';
import {fstatSync,readlinkSync} from 'node:fs';
import {Socket} from 'node:net';
import {type DeviceAction} from './device-contract.js';

async function supervise(once:boolean){
 const pin=profilePin(),device=profileDevice(),stop=new AbortController();
 const interrupt=()=>stop.abort();
 process.on('SIGTERM',interrupt);process.on('SIGINT',interrupt);
 try{
  let backoff=1000,previous='';
  while(!stop.signal.aborted){
   const outcome=await device.drainLocalJob(pin,stop.signal);
   if(outcome==='stopped'){return;}
   if(previous!==outcome){process.stdout.write(JSON.stringify({outcome})+'\n');previous=outcome;}
   const paused=outcome==='local_model_unavailable'||outcome==='index_capacity_busy'||outcome==='lease_busy';
   if(outcome!=='idle'&&outcome!=='succeeded'&&(!paused||once)){process.exitCode=1;return;}
   if(once||stop.signal.aborted){return;}
   if(outcome==='succeeded'){backoff=1000;continue;}
   try{await delay(backoff,undefined,{signal:stop.signal});}catch(error){if(!stop.signal.aborted){throw error;}}
   backoff=Math.min(30000,backoff*2);
  }
 }finally{process.off('SIGTERM',interrupt);process.off('SIGINT',interrupt);}
}
// Only an inherited anonymous descriptor carries the short-lived human proof.
// Never read it from the request, a regular file, argv or environment.
async function hostAssertion():Promise<string>{
 let input:Socket|undefined,timer:ReturnType<typeof setTimeout>|undefined;
 const chunks:Buffer[]=[];
 try{
  const stat=fstatSync(3);
  if(!(stat.isFIFO()||stat.isSocket())||!/^(?:pipe|socket):\[\d+\]$/.test(readlinkSync('/proc/self/fd/3'))){throw new Error();}
  input=new Socket({fd:3,readable:true,writable:false});
  timer=setTimeout(()=>input?.destroy(new Error()),6000);
  let size=0;
  for await(const part of input){
   const bytes=part as Buffer;size+=bytes.byteLength;
   if(size>16384){throw new Error();}
   chunks.push(bytes);
  }
  const text=Buffer.concat(chunks).toString('utf8');
  if(!/^[-A-Za-z0-9_]+\.[-A-Za-z0-9_]+\.[-A-Za-z0-9_]+$/.test(text)){throw new Error();}
  return text;
 }catch{throw new ConsumerError('unauthenticated');}
 finally{clearTimeout(timer);input?.destroy();for(const chunk of chunks){chunk.fill(0);}}
}
async function deviceCommand(operation:string){
 const device=profileDevice(),body=await readConsumerInput();
 const pinned=process.env.ALLURA_DEVICE_ID!==undefined||process.env.ALLURA_DEVICE_GENERATION!==undefined;
 const pin=pinned?profilePin():null;
 let result:Record<string,unknown>;
 if(operation==='device-begin'){
  if(pin||Object.keys(body).length!==2||typeof body.label!=='string'||!Array.isArray(body.actions)){throw new ConsumerError('invalid');}
  result=await device.begin(body.label,body.actions as DeviceAction[],await hostAssertion());
 }else{
  if(Object.keys(body).length!==0){throw new ConsumerError('invalid');}
  if(operation==='device-resume'){result=await device.resume(await hostAssertion(),pin);}
  else if(operation==='device-rotate'&&pin){result=await device.rotate(await hostAssertion(),pin);}
  else if(operation==='device-revoke'&&pin){result=await device.revoke(await hostAssertion(),pin);}
  else{throw new ConsumerError('invalid');}
 }
 process.stdout.write(JSON.stringify(result)+'\n');
}
async function main(){
 const args=process.argv.slice(2);
 if(args.length===1&&args[0]==='--help'){
  process.stdout.write([
   'allura-memory memory_add|memory_search|memory_get|memory_list|memory_delete < request.json',
   'allura-memory supervise-index [--once] (paired Linux profile only)',
   'allura-memory device-begin|device-resume|device-rotate|device-revoke (through trusted host login broker only)',
   'Supply ALLURA_ENDPOINT (HTTPS /mcp), ALLURA_GROUP_ID and ALLURA_WORKSPACE_ID.',
   'For a paired device set ALLURA_PROFILE_ID, ALLURA_DEVICE_ID and ALLURA_DEVICE_GENERATION.',
   'Only legacy memory calls can use ALLURA_TOKEN (injected environment, never argv) without a profile.',
   'ALLURA_ALLOW_LOOPBACK=1 is only for an owned local fixture.',DISCLOSURE,''
  ].join('\n'));return;
 }
 if(args.length===1&&['device-begin','device-resume','device-rotate','device-revoke'].includes(args[0]!)){return deviceCommand(args[0]!);}
 if(args[0]==='supervise-index'&&(args.length===1||args.length===2&&args[1]==='--once')){return supervise(args.length===2);}
 if(args.length!==1||!['memory_add','memory_search','memory_get','memory_list','memory_delete'].includes(args[0]!)){throw new ConsumerError('invalid');}
 const connect=consumerConnection();process.stderr.write(DISCLOSURE+'\n');
 const body=await readConsumerInput(),client=await connect();
 try{const result=await client.invoke(args[0] as MemoryTool,body);process.stdout.write(JSON.stringify(result.structuredContent?.data)+'\n');}finally{await client.close();}
}
main().catch(error=>{process.stderr.write(JSON.stringify({outcome:error instanceof ConsumerError?error.outcome:'unknown'})+'\n');process.exitCode=1;});
