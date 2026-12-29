#!/usr/bin/env node
import {AlluraClient,ConsumerError,DISCLOSURE} from './consumer-client.js';
import {type MemoryTool} from './consumer-contract.js';
import {consumerEnvironment,readConsumerInput,profileDevice,profilePin} from './consumer-runtime.js';
import {setTimeout as delay} from 'node:timers/promises';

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
   if(outcome!=='idle'&&outcome!=='succeeded'&&(outcome!=='local_model_unavailable'||once)){process.exitCode=1;return;}
   if(once||stop.signal.aborted){return;}
   if(outcome==='succeeded'){backoff=1000;continue;}
   try{await delay(backoff,undefined,{signal:stop.signal});}catch(error){if(!stop.signal.aborted){throw error;}}
   backoff=Math.min(30000,backoff*2);
  }
 }finally{process.off('SIGTERM',interrupt);process.off('SIGINT',interrupt);}
}
async function main(){
 const args=process.argv.slice(2);if(args.length===1&&args[0]==='--help'){process.stdout.write('allura-memory supervise-index [--once] (paired Linux profile only)\nallura-memory memory_add|memory_search|memory_get|memory_list|memory_delete < request.json\nConfiguration: ALLURA_ENDPOINT (HTTPS /mcp), ALLURA_GROUP_ID, ALLURA_WORKSPACE_ID, ALLURA_TOKEN (injected environment, never argv). ALLURA_ALLOW_LOOPBACK=1 is only for an owned local fixture.\n'+DISCLOSURE+'\n');return;}
 if(args[0]==='supervise-index'&&(args.length===1||args.length===2&&args[1]==='--once')){return supervise(args.length===2);}
 if(args.length!==1||!['memory_add','memory_search','memory_get','memory_list','memory_delete'].includes(args[0]!)){throw new ConsumerError('invalid');}
 const client=new AlluraClient(consumerEnvironment());process.stderr.write(DISCLOSURE+'\n');
 try{const body=await readConsumerInput();await client.connect();const result=await client.invoke(args[0] as MemoryTool,body);process.stdout.write(JSON.stringify(result.structuredContent?.data)+'\n');}finally{await client.close();}
}
main().catch(error=>{process.stderr.write(JSON.stringify({outcome:error instanceof ConsumerError?error.outcome:'unknown'})+'\n');process.exitCode=1;});
