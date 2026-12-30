import {expect,test} from 'bun:test';
import {generateKeyPairSync,randomBytes,randomUUID,sign} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {type CallToolResult,type TextContent} from '@modelcontextprotocol/sdk/types.js';
import {type DeviceOperation} from '../src/device-broker.ts';
import {fixture} from './lifecycle-fixture.ts';
import {platformFixture} from './device-platform-fixture.ts';
import {capture} from '../src/capture.ts';
import {authenticateMachine} from '../src/authentication.ts';
import {DatabaseStore,scopedTransaction} from '../src/persistence.ts';
import {localDeviceCandidate} from '../src/indexing.ts';
import {submitProposal} from '../src/proposals.ts';
import {decideProposal} from '../src/decisions.ts';
import {createCoreGateway} from '../src/core-api.ts';
import {loadLocalEmbedder} from '../src/embedding.ts';
import {PersistentDevice} from '../src/device-client.ts';
import {LinuxDeviceSecretStore} from '../src/device-secret-store.ts';
import {AlluraClient} from '../src/consumer-client.ts';
import {packConsumer} from '../scripts/pack-consumer.ts';
import {mkdir,writeFile,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
test('persistent device reconciles lost responses using actual secure store HTTP and MCP',async()=>{
 const f=await fixture(`allura-client-${randomUUID()}`),platform=await platformFixture(),origin='https://devices.invalid';
 const local=await loadLocalEmbedder();
 let probe:(()=>Promise<void>)|undefined,dropJob=false,requests=0;
 let leased:{entered:()=>void;hold:Promise<void>}|undefined,contended:(()=>void)|undefined;
 const gateway=createCoreGateway(f.app,f.humanConfig,origin,randomBytes(32),{identity:local.identity,embed:async(text,signal)=>{
  if(probe&&text==='Allura local indexing readiness probe'){const work=probe;probe=undefined;await work();}
  if(leased&&text!=='Allura local indexing readiness probe'){
   const gate=leased;leased=undefined;gate.entered();await gate.hold;
  }
  return local.embed(text,signal);
 }});
 let deviceCommands=0,afterDeviceCommand:((response:Response)=>Promise<void>)|undefined;
 let drop=false,pause:{ready:()=>void;wait:Promise<void>}|undefined;
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:async request=>{
  if(request.url.includes('/api/devices/command')){deviceCommands++;}
  const result=await gateway(request);
  if(afterDeviceCommand&&request.url.includes('/api/devices/command')&&result.status===200){
   const inspect=afterDeviceCommand;afterDeviceCommand=undefined;await inspect(result);
  }
  if(request.url.includes('/api/agent/index/supervised-drain')){
   if(contended&&result.status===200){
    const value=await result.clone().json() as Record<string,unknown>;
    if(value.outcome==='lease_busy'&&value.claimed===false){contended();}
   }
   requests++;if(dropJob&&result.status===200){dropJob=false;return new Response('',{status:504});}
  }
  if(pause&&request.url.includes('/api/devices/command')&&result.status===200){const gate=pause;pause=undefined;gate.ready();await gate.wait;}if(drop&&request.url.includes('/api/devices/command')&&result.status===200){drop=false;return new Response('',{status:504});}return result;}});
 const options={endpoint:`http://127.0.0.1:${server.port}/mcp`,...f.scope,profileId:randomUUID(),humanOrigin:origin,allowLoopback:true},device=new PersistentDevice(options,platform.env);
 try{
  drop=true;await expect(device.begin('Real platform',['memory:read','memory:capture'],f.jwt('curator'))).rejects.toThrow('unknown');
  const pending=await new PersistentDevice(options,platform.env).resume(f.jwt('curator'));expect(pending.outcome).toBe('pending');
  const url=new URL('/api/devices/command',options.endpoint);url.searchParams.set('group_id',f.scope.groupId);url.searchParams.set('workspace_id',f.scope.workspaceId);
  const approved=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Origin:origin,'Sec-Fetch-Site':'same-origin','Cf-Access-Jwt-Assertion':f.jwt('author')},body:JSON.stringify({kind:'approve',enrollmentId:pending.enrollmentId,expectedRevision:1,actions:['memory:read','memory:capture']})});expect(approved.status).toBe(200);
  drop=true;await expect(device.resume(f.jwt('curator'))).rejects.toThrow('unknown');const issued=await new PersistentDevice(options,platform.env).resume(f.jwt('curator'));expect(issued.outcome).toBe('issued');
  const rawStore=new LinuxDeviceSecretStore(options,platform.env,true),active=JSON.parse((await rawStore.read())!) as {token:string};
  const packed=await packConsumer(),directory=join(platform.root,'consumer');await mkdir(directory);
  await writeFile(join(directory,'package.json'),JSON.stringify({private:true,type:'module',dependencies:{'@allura/memory-consumer':`file:${packed.tarball}`}}));
  expect(Bun.spawnSync([process.execPath,'install','--ignore-scripts'],{cwd:directory,stdout:'pipe',stderr:'pipe',timeout:60000}).exitCode).toBe(0);
  const script="import {PersistentDevice} from '@allura/memory-consumer/device';const chunks=[];for await(const p of process.stdin)chunks.push(p);const options=JSON.parse(Buffer.concat(chunks).toString());let client;try{client=await new PersistentDevice(options).connect();const data=await client.add({content:'Packed persistent device',idempotency_key:'packed-device'});console.log(JSON.stringify({resolved:import.meta.resolve('@allura/memory-consumer/device'),data}));}catch(e){console.error(JSON.stringify({outcome:e.outcome??'unknown'}));process.exitCode=1;}finally{await client?.close();}";
  await writeFile(join(directory,'witness.mjs'),script);const node=Bun.spawnSync(['node','-p','process.execPath'],{stdout:'pipe',stderr:'pipe'}).stdout.toString().trim();let previous='';
  for(let attempt=0;attempt<2;attempt++){const child=Bun.spawn([node,'witness.mjs'],{cwd:directory,env:platform.env,stdin:Buffer.from(JSON.stringify(options)),stdout:'pipe',stderr:'pipe',timeout:15000});const argv=await readFile(`/proc/${child.pid}/cmdline`);expect(argv.includes(Buffer.from(active.token))).toBe(false);const [stdout,stderr,exit]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);expect(exit).toBe(0);expect(stderr).toBe('');expect(stdout.includes(active.token)).toBe(false);const data=JSON.parse(stdout);expect(fileURLToPath(data.resolved).startsWith(directory+'/node_modules/')).toBe(true);expect(data.data.promotion).toBe('not_requested');if(attempt){expect(stdout).toBe(previous);}previous=stdout;}
  for(const p of (await readdir(platform.env.XDG_DATA_HOME,{recursive:true})).filter(p=>p.endsWith('.keyring'))){const bytes=await readFile(join(platform.env.XDG_DATA_HOME,p));expect(bytes.includes(Buffer.from(active.token))).toBe(false);expect(bytes.includes(Buffer.from(f.jwt('curator')))).toBe(false);}
  await expect(new PersistentDevice({...options,workspaceId:f.foreignWorkspace},platform.env).connect()).rejects.toThrow('unauthenticated');
  const foreign=new AlluraClient({...options,workspaceId:f.foreignWorkspace,token:async()=>active.token});try{await expect(foreign.connect()).rejects.toThrow();}finally{await foreign.close();}
  const client=await device.connect();try{expect((await client.add({content:'Persistent platform evidence only',idempotency_key:randomUUID()})).promotion).toBe('not_requested');}finally{await client.close();}
  // Use a distinct paired device for the supervised process. Existing events
  // belong to another actor and must never become a claim for this device.
  const serviceOptions={...options,profileId:randomUUID()},service=new PersistentDevice(serviceOptions,platform.env);
  const actions=['memory:read','proposal:write','memory:capture'] as const;
  const enrollment=await service.begin('Local worker',actions,f.jwt('curator'));
  const permit=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Origin:origin,'Sec-Fetch-Site':'same-origin','Cf-Access-Jwt-Assertion':f.jwt('author')},
   body:JSON.stringify({kind:'approve',enrollmentId:enrollment.enrollmentId,expectedRevision:1,actions})});
  expect(permit.status).toBe(200);
  const granted=await service.resume(f.jwt('curator'));expect(granted.outcome).toBe('issued');
  const serviceEnv={...platform.env,ALLURA_ENDPOINT:options.endpoint,ALLURA_GROUP_ID:f.scope.groupId,ALLURA_WORKSPACE_ID:f.scope.workspaceId,
   ALLURA_PROFILE_ID:serviceOptions.profileId,ALLURA_DEVICE_ID:String(granted.deviceId),ALLURA_DEVICE_GENERATION:'1',
   ALLURA_ALLOW_LOOPBACK:'1',ALLURA_FIXTURE_HUMAN_ORIGIN:origin};
  const cli=join(directory,'node_modules/@allura/memory-consumer/dist/consumer-cli.js');
  const workerStore=new LinuxDeviceSecretStore(serviceOptions,platform.env,true);
  const credentials=new Set<string>([active.token]);
  const rememberWorker=async()=>{
   const raw=await workerStore.read();if(!raw){return;}
   const state=JSON.parse(raw);
   if(state.phase==='active'){expect(typeof state.token==='string'&&state.token.length===43).toBe(true);credentials.add(state.token);}
  };
  const protectedOutput=(...values:string[])=>{
   expect([...credentials].some(secret=>values.some(value=>value.includes(secret)))).toBe(false);
  };
  const runWorker=async(once=true,extra:Record<string,string>={},untilSuccess=false)=>{
   await rememberWorker();
   const child=Bun.spawn([node,cli,'supervise-index',...(once?['--once']:[])],{cwd:directory,env:{...serviceEnv,...extra},stdin:'ignore',stdout:'pipe',stderr:'pipe',timeout:15000});
   const [argv,environment]=await Promise.all([readFile(`/proc/${child.pid}/cmdline`),readFile(`/proc/${child.pid}/environ`)]);
   const output=async()=>{
    let text='';
    for await(const chunk of child.stdout){
     text+=Buffer.from(chunk).toString('utf8');
     if(untilSuccess&&text.includes('"succeeded"')){child.kill('SIGTERM');}
    }
    return text;
   };
   const [stdout,stderr,exit]=await Promise.all([output(),new Response(child.stderr).text(),child.exited]);
   await rememberWorker();
   protectedOutput(stdout,stderr,argv.toString(),environment.toString());
   expect(stdout+stderr).not.toContain(active.token);
   expect(stdout+stderr).not.toContain(serviceEnv.ALLURA_DEVICE_ID);
   return {exit,result:untilSuccess?stdout.trim().split('\n').map(line=>JSON.parse(line)):JSON.parse(stdout||stderr)};
  };
  const jobs=async()=>Array.from(await f.owner`SELECT source_id,state,attempts FROM allura.index_jobs WHERE group_id=${f.scope.groupId} AND workspace_id=${f.scope.workspaceId}::uuid ORDER BY source_id`);
  expect(await runWorker(true,{ALLURA_TOKEN:'invalid-mixed-mode'})).toEqual({exit:1,result:{outcome:'invalid'}});
  expect(await runWorker(true,{ALLURA_DEVICE_GENERATION:'2'})).toEqual({exit:1,result:{outcome:'unauthenticated'}});
  expect(await runWorker(true,{ALLURA_DEVICE_ID:randomUUID()})).toEqual({exit:1,result:{outcome:'unauthenticated'}});
  expect(requests).toBe(0);
  expect(await runWorker()).toEqual({exit:0,result:{outcome:'idle'}});
  const writer=await service.connect();
  const first=await writer.add({content:'Scoped local worker capture',idempotency_key:randomUUID()});await writer.close();
  const workerState=JSON.parse((await workerStore.read())!);
  const worker=await authenticateMachine(workerState.token,digest=>new DatabaseStore(f.app).lookupMachine(digest));
  await scopedTransaction(f.app,worker,f.scope,'proposal:write',async tx=>{
   await tx`SELECT set_config('plan_cache_mode','force_generic_plan',true),set_config('enable_hashjoin','on',true),set_config('enable_mergejoin','on',true)`;
   const settings=async()=>(await tx`SELECT current_setting('plan_cache_mode') AS plans,current_setting('enable_hashjoin') AS hashes,
    current_setting('enable_mergejoin') AS merges,current_setting('row_security') AS rls,current_user AS actor,
    (SELECT setting::integer FROM pg_catalog.pg_settings WHERE name='statement_timeout') AS ms`)[0];
   const before=await settings();
   expect(before).toEqual({plans:'force_generic_plan',hashes:'on',merges:'on',rls:'on',actor:'allura_app',ms:5000});
   const reference=await tx`SELECT * FROM allura.index_candidates(${f.scope.groupId},${f.scope.workspaceId}::uuid,1,${local.identity.indexVersion})`;
   expect(Array.from(reference)).toEqual([{kind:'event',id:first.event_id}]);
   expect(Array.from(await localDeviceCandidate(tx,f.scope))).toEqual(Array.from(reference));
   expect(await settings()).toEqual(before);
   await expect(tx.savepoint(save=>localDeviceCandidate(save,{...f.scope,workspaceId:randomUUID()}))).rejects.toThrow('forbidden');
   expect(await settings()).toEqual(before);
  });
  probe=async()=>{throw new Error('synthetic_model_unavailable');};
  expect(await runWorker()).toEqual({exit:1,result:{outcome:'local_model_unavailable'}});
  expect(await jobs()).toHaveLength(0);
  probe=async()=>{expect((await service.rotate(f.jwt('curator'))).generation).toBe(2);};
  expect(await runWorker(false)).toEqual({exit:1,result:{outcome:'forbidden'}});
  expect(await jobs()).toHaveLength(0);
  expect(await runWorker()).toEqual({exit:1,result:{outcome:'unauthenticated'}});
  serviceEnv.ALLURA_DEVICE_GENERATION='2';
  expect(await runWorker()).toEqual({exit:0,result:{outcome:'succeeded'}});
  expect(await jobs()).toEqual([{source_id:first.event_id,state:'succeeded',attempts:1}]);
  const nextWriter=await service.connect();
  const second=await nextWriter.add({content:'Second worker capture',idempotency_key:randomUUID()});await nextWriter.close();
  const beforeLoss=requests;dropJob=true;
  expect(await runWorker(false)).toEqual({exit:1,result:{outcome:'unknown'}});
  expect(requests).toBe(beforeLoss+1);
  expect(await jobs()).toContainEqual({source_id:second.event_id,state:'succeeded',attempts:1});
  expect(await jobs()).toHaveLength(2);
  expect(credentials.size).toBe(3);
  // An authorized operator reconciles the committed job first. A fresh worker
  // then discovers no eligible duplicate, without resubmitting the write.
  expect(await runWorker()).toEqual({exit:0,result:{outcome:'idle'}});
  expect(await jobs()).toHaveLength(2);

  // Run the exact packed host adapter and CLI, with a synthetic issuer behind
  // the one-use callback. The resulting profile must also work via stdio MCP.
  const human={issuer:f.humanConfig.issuer,audience:f.humanConfig.audience,subject:f.scope.groupId+':curator',
   keys:[{kid:'key',pem:String(f.humanConfig.keys.get('key')!.export({type:'spki',format:'pem'}))}]};
  const pairedOptions={...options,profileId:randomUUID(),human};
  await writeFile(join(directory,'broker.mjs'),`
   import {runDeviceCommand} from '@allura/memory-consumer/device-broker';
   const chunks=[];for await(const b of process.stdin)chunks.push(b);
   const {options,request,assertion}=JSON.parse(Buffer.concat(chunks).toString());
   let calls=0;
   try{
    const result=await runDeviceCommand(options,request,async (scope,expected)=>{
     if(++calls!==1||!['endpoint','groupId','workspaceId','profileId'].every(k=>scope[k]===options[k]))throw new Error();
     if(!Object.isFrozen(scope)||!Object.isFrozen(expected)||!['issuer','audience','subject'].every(k=>expected[k]===options.human[k]))throw new Error();
     return assertion;
    });
    console.log(JSON.stringify({calls,result}));
   }catch(error){console.log(JSON.stringify({calls,result:{outcome:error.outcome??'unknown'}}));process.exitCode=1;}
  `);
  const dispatch=async(request:DeviceOperation,scope=pairedOptions,assertion=f.jwt('curator'),runtime=platform.env)=>{
   const child=Bun.spawn([node,'broker.mjs'],{cwd:directory,env:runtime,stdin:Buffer.from(JSON.stringify({options:scope,request,assertion})),stdout:'pipe',stderr:'pipe',timeout:15000});
   const [stdout,stderr,exit]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
   const raw=await new LinuxDeviceSecretStore(pairedOptions,platform.env,true).read();
   if(raw){
    const state=JSON.parse(raw);
    for(const secret of [state.token,state.command?.token,state.command?.verifier]){if(secret){credentials.add(secret);}}
   }
   protectedOutput(stdout,stderr);
   expect((stdout+stderr).includes(assertion)).toBe(false);expect(stderr).toBe('');
   expect([scope.human.subject,scope.human.issuer,scope.human.keys[0]!.pem].some(v=>(stdout+stderr).includes(v))).toBe(false);
   return {exit,...JSON.parse(stdout)};
  };
  const begin={operation:'device-begin',label:'Bounded login',actions} as const;
  expect(await dispatch(begin,{...pairedOptions,endpoint:'https://other.invalid/mcp'})).toEqual({exit:1,calls:0,result:{outcome:'invalid'}});
  const noDispatch=deviceCommands,denied={exit:1,calls:1,result:{outcome:'unauthenticated'}};
  const store=new LinuxDeviceSecretStore(pairedOptions,platform.env,true);
  for(const mismatch of [{issuer:'https://wrong.cloudflareaccess.com'},{audience:'another-app'},{subject:f.scope.groupId+':author'}]){
   expect(await dispatch(begin,{...pairedOptions,human:{...human,...mismatch}})).toEqual(denied);
  }
  const invalid=f.jwt('curator').split('.');
  invalid[2]=(invalid[2]!.startsWith('A')?'B':'A')+invalid[2]!.slice(1);
  expect(await dispatch(begin,pairedOptions,invalid.join('.'))).toEqual(denied);
  const expiredKey=generateKeyPairSync('rsa',{modulusLength:2048}),now=Math.floor(Date.now()/1000);
  const data=[{alg:'RS256',kid:'key'},{iss:human.issuer,aud:human.audience,sub:human.subject,email:'curator@example.invalid',
   type:'app',iat:now-600,exp:now-1}].map(v=>Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
  const expired=data+'.'+sign('RSA-SHA256',Buffer.from(data),expiredKey.privateKey).toString('base64url');
  const oldKey={kid:'key',pem:String(expiredKey.publicKey.export({type:'spki',format:'pem'}))};
  expect(await dispatch(begin,{...pairedOptions,human:{...human,keys:[oldKey]}},expired)).toEqual(denied);
  expect(deviceCommands).toBe(noDispatch);expect(await store.read()===null).toBe(true);
  const begun=await dispatch(begin);expect(begun.exit).toBe(0);expect(begun.calls).toBe(1);
  expect(begun.result.outcome).toBe('pending');
  const signed=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Origin:origin,'Sec-Fetch-Site':'same-origin','Cf-Access-Jwt-Assertion':f.jwt('author')},
   body:JSON.stringify({kind:'approve',enrollmentId:begun.result.enrollmentId,expectedRevision:begun.result.revision,actions})});
  expect(signed.status).toBe(200);
  const pendingState=await store.read(),beforeResume=deviceCommands;
  expect(pendingState!==null).toBe(true);
  expect(await dispatch({operation:'device-resume'},pairedOptions,f.jwt('reviewer'))).toEqual(denied);
  expect(deviceCommands).toBe(beforeResume);expect(await store.read()===pendingState).toBe(true);
  const paired=await dispatch({operation:'device-resume'});
  expect(paired.exit).toBe(0);expect(paired.calls).toBe(1);expect(paired.result.outcome).toBe('issued');
  const pin={deviceId:String(paired.result.deviceId),generation:Number(paired.result.generation)};
  const legacyOptions={...pairedOptions,profileId:randomUUID()};
  const legacyStore=new LinuxDeviceSecretStore(legacyOptions,platform.env,true),beforeLegacy=deviceCommands;
  const oldPending=JSON.stringify({v:1,phase:'pending',command:{kind:'revoke',deviceId:pin.deviceId,operationKey:randomUUID()}});
  await legacyStore.write(oldPending);
  try{
   await expect(new PersistentDevice(legacyOptions,platform.env).resume(f.jwt('curator'))).rejects.toThrow('conflict');
   expect(await dispatch({operation:'device-resume',pin},legacyOptions)).toEqual({exit:1,calls:1,result:{outcome:'conflict'}});
   expect(await legacyStore.read()===oldPending).toBe(true);expect(deviceCommands).toBe(beforeLegacy);
  }finally{await legacyStore.clear();}
  const pairedEnv={...serviceEnv,ALLURA_PROFILE_ID:pairedOptions.profileId,ALLURA_DEVICE_ID:pin.deviceId,ALLURA_DEVICE_GENERATION:String(pin.generation)};
  // Both paired devices can index this approved version. Pause the first
  // worker's probe until the rival holds its lease. Release the rival only
  // after observing a confirmed no-claim response from the first worker.
  const evidence=JSON.parse(await capture(f.app,f.identities.machine,f.scope,{content:'Shared index race',idempotency_key:randomUUID()}));
  const proposal=await submitProposal(f.app,f.identities.machine,f.scope,{summary:'Shared index race',assertionKind:'observation',evidenceIds:[evidence.event_id]});
  const approvedVersion=JSON.parse(await decideProposal(f.app,f.identities.reviewer,f.scope,{proposalId:proposal.id,reviewedProposalVersion:1,decision:'approve',rationale:'Independent index race review',evidenceIds:[evidence.event_id],operationKey:randomUUID()}));
  const laterWriter=await service.connect();
  const later=await laterWriter.add({content:'Event after approved version',idempotency_key:randomUUID()});await laterWriter.close();
  const rival=new PersistentDevice(pairedOptions,platform.env);
  let mark!:()=>void,unblock!:()=>void,competing:Promise<string>|undefined;
  const inside=new Promise<void>(resolve=>{mark=resolve;});
  leased={entered:mark,hold:new Promise<void>(resolve=>{unblock=resolve;})};
  contended=unblock;
  probe=async()=>{
   competing=rival.drainLocalJob(pin);
   await Promise.race([inside,competing.then(()=>{throw new Error('rival_missed_claim');})]);
  };
  try{
   const race=await runWorker(false,{},true);
   expect(race.exit).toBe(0);
   expect(race.result.slice(0,2)).toEqual([{outcome:'lease_busy'},{outcome:'succeeded'}]);
   expect(await competing).toBe('succeeded');
   const rows=await jobs();expect(rows).toHaveLength(4);
   for(const source_id of [approvedVersion.semantic_version_id,later.event_id]){
    expect(rows).toContainEqual({source_id,state:'succeeded',attempts:1});
   }
  }finally{unblock();contended=undefined;leased=undefined;await competing;}
  const add={content:'Paired CLI receipt',idempotency_key:randomUUID()};
  const memoryAdd=async(extra:Record<string,string>={})=>{
   const child=Bun.spawn([node,cli,'memory_add'],{cwd:directory,env:{...pairedEnv,...extra},stdin:Buffer.from(JSON.stringify(add)),stdout:'pipe',stderr:'pipe',timeout:15000});
   const [stdout,stderr,exit]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
   protectedOutput(stdout,stderr);
   return {exit,stdout};
  };
  expect((await memoryAdd({ALLURA_TOKEN:'invalid-mixed-mode'})).exit).toBe(1);
  const created=await memoryAdd();expect(created.exit).toBe(0);expect(await memoryAdd()).toEqual(created);
  const receipt=JSON.parse(created.stdout);expect(receipt.promotion).toBe('not_requested');
  const bridge=new StdioClientTransport({command:node,args:[join(directory,'node_modules/@allura/memory-consumer/dist/consumer-mcp.js')],env:pairedEnv,stderr:'pipe'});
  const stdio=new Client({name:'pinned-profile',version:'1'});let errors='';
  bridge.stderr?.on('data',chunk=>{errors+=String(chunk);});
  try{
   await stdio.connect(bridge,{timeout:10000});expect((await stdio.listTools()).tools).toHaveLength(5);
   const read=await stdio.callTool({name:'memory_get',arguments:{kind:'receipt',id:receipt.receipt_id}}) as CallToolResult;
   expect(JSON.parse((read.content[0] as TextContent).text)).toEqual(receipt);
   const rotated=await dispatch({operation:'device-rotate',pin});
   expect(rotated.exit).toBe(0);expect(rotated.result.generation).toBe(2);
   const denied=await stdio.callTool({name:'memory_get',arguments:{kind:'receipt',id:receipt.receipt_id}}) as CallToolResult;
   expect(denied.isError).toBe(true);protectedOutput(errors,JSON.stringify(denied));
  }finally{await stdio.close();}
  expect((await memoryAdd()).exit).toBe(1);
  expect(await memoryAdd({ALLURA_DEVICE_GENERATION:'2'})).toEqual(created);
  expect((await dispatch({operation:'device-revoke',pin})).result.outcome).toBe('unauthenticated');
  const revoked=await dispatch({operation:'device-revoke',pin:{...pin,generation:2}});
  expect(revoked.exit).toBe(0);expect(revoked.result.outcome).toBe('revoked');
  expect((await memoryAdd({ALLURA_DEVICE_GENERATION:'2'})).exit).toBe(1);
  expect((await service.revoke(f.jwt('curator'))).outcome).toBe('revoked');
  expect(await runWorker(false)).toEqual({exit:1,result:{outcome:'unauthenticated'}});
  let ready!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>{ready=r;}),wait=new Promise<void>(r=>{release=r;});pause={ready,wait};drop=true;
  const rotating=device.rotate(f.jwt('curator')).then(()=>false,(error:unknown)=>error instanceof Error&&error.message==='unknown');try{await Promise.race([entered,Bun.sleep(5000).then(()=>{throw new Error('mutation_not_reached');})]);await expect(new PersistentDevice(options,platform.env).rotate(f.jwt('curator'))).rejects.toThrow('secure_store_busy');}finally{release();expect(await rotating).toBe(true);}
  await expect(device.connect()).rejects.toThrow('unauthenticated');expect((await new PersistentDevice(options,platform.env).resume(f.jwt('curator'))).generation).toBe(2);
  const demoted=await device.connect();try{await f.owner`UPDATE allura.workspace_grants SET role='viewer' WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.curator}::uuid`;await expect(demoted.add({content:'Denied after demotion',idempotency_key:randomUUID()})).rejects.toThrow('forbidden');await f.owner`UPDATE allura.workspace_grants SET role='curator' WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.curator}::uuid`;await expect(demoted.list()).rejects.toThrow('invalid');}finally{await demoted.close();}
  for(const kind of ['membership','lock','expiry']){const connected=await device.connect();try{
   if(kind==='membership'){await f.owner`UPDATE allura.memberships SET active=false WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.curator}::uuid`;}
   if(kind==='lock'){await f.owner`UPDATE allura.workspaces SET locked=true WHERE group_id=${f.scope.groupId} AND id=${f.scope.workspaceId}::uuid`;}
   if(kind==='expiry'){await f.owner`UPDATE allura.machine_credentials SET expires_at=clock_timestamp()-interval '1 second' WHERE principal_id=${issued.deviceId}::uuid`;}
   await expect(connected.list()).rejects.toThrow();await expect(device.connect()).rejects.toThrow();
  }finally{await connected.close();await f.owner`UPDATE allura.memberships SET active=true WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.curator}::uuid`;await f.owner`UPDATE allura.workspaces SET locked=false WHERE group_id=${f.scope.groupId} AND id=${f.scope.workspaceId}::uuid`;if(kind==='expiry'){await f.owner`UPDATE allura.machine_credentials SET expires_at=clock_timestamp()+interval '1 hour' WHERE principal_id=${issued.deviceId}::uuid`;}}}
  const replacement=await device.connect();try{await replacement.list();drop=true;await expect(device.revoke(f.jwt('curator'))).rejects.toThrow('unknown');expect((await device.resume(f.jwt('curator'))).outcome).toBe('revoked');await expect(replacement.list()).rejects.toThrow();}finally{await replacement.close();}await expect(device.connect()).rejects.toThrow('unauthenticated');
  // Lock a separate synthetic keyring only after the real API accepts the
  // request. A lost local acknowledgement cannot justify a new operation.
  const interrupted=await platformFixture();
  try{
   const profile={...pairedOptions,profileId:randomUUID()};
   const secure=new LinuxDeviceSecretStore(profile,interrupted.env,true);
   const initialCommands=deviceCommands;
   let beforeLock:string|null=null,originalId:string|undefined;
   afterDeviceCommand=async response=>{
    const accepted=await response.clone().json() as {enrollmentId:string};
    originalId=accepted.enrollmentId;
    beforeLock=await secure.readForMutation();
    if(!beforeLock){throw new Error('pending record missing');}
    const record=JSON.parse(beforeLock);credentials.add(record.token);credentials.add(record.verifier);
    interrupted.lock();
   };
   const issue=(request:DeviceOperation)=>dispatch(request,profile,f.jwt('curator'),interrupted.env);
   expect(await issue(begin)).toEqual({exit:1,calls:1,result:{outcome:'unknown'}});
   expect(typeof originalId==='string').toBe(true);expect(deviceCommands).toBe(initialCommands+1);
   expect(await issue({operation:'device-resume'})).toEqual({exit:1,calls:1,result:{outcome:'unavailable'}});
   expect(deviceCommands).toBe(initialCommands+1);
   await interrupted.relogin();
   expect(beforeLock!==null&&await secure.readForMutation()===beforeLock).toBe(true);
   const resumed=await issue({operation:'device-resume'});
   expect(resumed.exit).toBe(0);expect(resumed.calls).toBe(1);
   expect(resumed.result.outcome).toBe('pending');expect(resumed.result.enrollmentId===originalId).toBe(true);
   expect(deviceCommands).toBe(initialCommands+2);
  }finally{afterDeviceCommand=undefined;await interrupted.close();}
 }finally{await server.stop(true);await platform.close();await f.close();}
},120000);
