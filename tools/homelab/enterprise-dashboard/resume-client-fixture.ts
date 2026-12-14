// Private fixture only. Each invocation gets an empty home, a fixed launcher
// and a fresh checkout process. The enrolled proof never enters either child.
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,open,rm,writeFile} from 'node:fs/promises';
import {createServer,type Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {CAPTURE_CONTRACT,CONSUMER_HEADER} from '../src/consumer-contract.ts';
import type {ResumeScope} from './resume-contract.ts';
import {decisionContract,offeredDecisions} from './resume-client.ts';

const launcher=`#!/usr/bin/python3 -IB
import json, socket, sys
assert sys.argv[1:3] == ["mcp", "Laptop"]
with socket.socket(socket.AF_UNIX) as relay:
    relay.connect("relay.sock")
    with relay.makefile("rb") as replies:
        for line in sys.stdin.buffer:
            relay.sendall(line)
            reply = replies.readline()
            if not reply:
                sys.exit(1)
            if "id" in json.loads(line):
                sys.stdout.buffer.write(reply)
                sys.stdout.buffer.flush()
`;
type Device={id:string;secret:string};
type Action='save_for_review'|'ask_allura'|'check_saved_item';
type Handler=(request:Request,offer?:unknown)=>Promise<Response>;
export function privateClient(handler:Handler,origin:string,scope:ResumeScope,decisions=true,persistent=false){
  const query=new URLSearchParams({group_id:scope.groupId,workspace_id:scope.workspaceId});
  return async(device:Device,name:Action,args:object)=>{
    const home=await mkdtemp(join(tmpdir(),'action-'));
    const dir=await open(home,'r');
    const sockets=new Set<Socket>();
    let writes=0,failure=0,outcome='';
    async function relay(socket:Socket){
      let offer:unknown,initialized=false;
      for await(const line of createInterface({input:socket})){
        const packet=JSON.parse(line);
        if(packet.method==='initialize'){
          offer=packet.params.capabilities.experimental?.['allura/decisions'];
          initialized=decisions?offeredDecisions(offer):offer===undefined;
        }
        if(!initialized){throw new Error('Expected contract');}
        if(packet.method==='tools/call'&&packet.params.name==='memory_add'){writes++;}
        const response=await handler(new Request(origin+'/mcp?'+query,{
          method:'POST',headers:{Authorization:'Bearer '+device.secret,'Content-Type':'application/json',
            Accept:'application/json, text/event-stream',[CONSUMER_HEADER]:CAPTURE_CONTRACT},body:line,
        }),offer);
        const body=await response.text();
        if(!response.ok){
          failure=response.status;
          outcome=JSON.parse(body).outcome;
          socket.destroy();return;
        }
        if(packet.method==='tools/call'){
          const result=JSON.parse(body).result;
          if(result?.isError){outcome=JSON.parse(result.content[0].text).outcome;}
        }
        socket.write(body+'\n');
      }
    }
    const server=createServer(socket=>{
      sockets.add(socket);
      socket.on('close',()=>sockets.delete(socket));
      socket.on('error',()=>socket.destroy());
      void relay(socket).catch(()=>socket.destroy());
    });
    try{
      await mkdir(join(home,'.local/bin'),{recursive:true,mode:0o700});
      await writeFile(join(home,'.local/bin/allura-project'),launcher,{mode:0o700});
      await writeFile(join(home,'routes.json'),JSON.stringify({origin,active:'Synthetic',projects:[
        {label:'Synthetic',workspace:scope.workspaceId,group:scope.groupId,...(decisions?{decisions:decisionContract}:{}),
          ...(persistent?{persistent:true}:{}),device_sha256:createHash('sha256').update(device.id).digest('hex')},
      ]}),{mode:0o600});
      // Linux sockaddr_un has a short pathname limit. The socket itself
      // stays inside the worker-owned private home.
      await new Promise<void>((resolve,reject)=>{
        server.once('error',reject);
        server.listen('/proc/self/fd/'+dir.fd+'/relay.sock',resolve);
      });
      const packet={jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}};
      const script=fileURLToPath(new URL('./allura_actions.py',import.meta.url));
      const child=Bun.spawn(['/usr/bin/python3','-IB',script,'--config','routes.json'],{
        cwd:home,env:{HOME:home,PATH:'/usr/bin:/bin'},stdout:'pipe',stderr:'ignore',
        stdin:new Blob([JSON.stringify(packet)+'\n']),
      });
      const [exit,output]=await Promise.all([child.exited,new Response(child.stdout).text()]);
      if(exit!==0){throw new Error('Dispatcher failed');}
      const {result}=JSON.parse(output);
      const response=result.structuredContent;
      if(result.isError!==('error' in response)){throw new Error('Invalid result');}
      return {response,writes,failure,outcome};
    }finally{
      for(const socket of sockets){socket.destroy();}
      if(server.listening){await new Promise<void>(resolve=>server.close(()=>resolve()));}
      await dir.close();
      await rm(home,{recursive:true,force:true});
    }
  };
}
