import { test, expect } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createGateway, SerializedJsonReply, GatewayReply } from '../src/gateway.ts';
import { bindDashboardPrincipal, createDashboardRoutes } from '../src/dashboard-api.ts';
import { createReviewRoutes } from '../src/review-api.ts';
import { createAppModulesRoutes } from '../src/app-modules-api.ts';
import { createAccessRoutes } from '../src/access-api.ts';
import { createDeviceRoutes } from '../src/device-api.ts';
import { createRetrievalRoutes } from '../src/retrieval-api.ts';
import { createOperationsRoutes } from '../src/operations-api.ts';
import { EMBEDDING } from '../src/embedding.ts';
import type { SQL } from 'bun';
import type { AuthorityRecord, AuthorityStore } from '../src/authority.ts';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const config = { issuer: 'https://fixture.cloudflareaccess.com', audience: 'fixture', keys: new Map([['key', publicKey]]) };
const now = Math.floor(Date.now() / 1000);
const data = [{ alg: 'RS256', kid: 'key' }, { iss: config.issuer, aud: 'fixture', sub: 'human', email: 'human@example.invalid', type: 'app', iat: now, exp: now + 600 }].map(x => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.');
const jwt = `${data}.${sign('RSA-SHA256',Buffer.from(data),privateKey).toString('base64url')}`;
const origin = 'https://app.example.invalid';
const scope = { groupId: 'allura-test', workspaceId: '11111111-1111-4111-8111-111111111111' };
const row: AuthorityRecord = { ...scope, principalId: '22222222-2222-4222-8222-222222222222', kind: 'human', role: 'workspace_admin', principalActive: true, tenantActive: true, membershipActive: true, workspaceLocked: false, grantActive: true, reviewApprove: false };
const query = `?group_id=${scope.groupId}&workspace_id=${scope.workspaceId}`;
const store: AuthorityStore = { resolve: async () => row };
const headers = { 'Cf-Access-Jwt-Assertion': jwt, Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' };


test('gateway dynamic manifests reject ambiguous matches including implicit liveness',()=>{
 const base={method:'GET' as const,identity:'human' as const,action:'memory:read' as const,handle:async()=>({})};
 for(const routes of [
  [{...base,path:'/x/:id',dynamic:true},{...base,path:'/x/literal'}],
  [{...base,path:'/x/literal'},{...base,path:'/x/:id',dynamic:true}],
  [{...base,path:'/:a/fixed',dynamic:true},{...base,path:'/fixed/:b',dynamic:true}],
  [{...base,path:'/health/:id',dynamic:true}],
  [{...base,path:'/:id/:id',dynamic:true}],
 ]){expect(()=>createGateway({human:config,origin,store,machineLookup:async()=>null,routes})).toThrow('invalid route manifest');}
 const staticOnly=createGateway({human:config,origin,store,machineLookup:async()=>null,routes:[{...base,path:'/x/:id'}]});
 expect(staticOnly).toBeFunction();
});
test('gateway dynamic and static share admission parser timing cancellation and response ceilings',async()=>{
 let finish!:()=>void,parser=0,authority=0,handler=0,cancelled=false;
 const pending=new Promise<void>(r=>{finish=r;});
 const base={identity:'human' as const,action:'memory:read' as const};
 const gateway=createGateway({human:config,origin,store:{resolve:async()=>{authority++;return row;}},machineLookup:async()=>null,limits:{concurrency:1,timeoutMs:25,responseBytes:64},routes:[
  {...base,path:'/slow/:id',dynamic:true,method:'GET',timeoutStatus:503,handle:async()=>{await pending;return {}; }},
  {...base,path:'/static',method:'GET',handle:async()=>({})},
  {...base,path:'/large/:id',dynamic:true,method:'GET',handle:async()=>new SerializedJsonReply(JSON.stringify({private:'x'.repeat(65)}))},
  {...base,path:'/body/:id',dynamic:true,method:'POST',timeoutStatus:503,parseBody:text=>{parser++;return JSON.parse(text);},handle:async()=>{handler++;return {}; }},
 ]});
 for(const h of [{'Cf-Access-Jwt-Assertion':jwt},{Cookie:`CF_Authorization=${jwt}`}]){
  const req=new Request(`${origin}/body/id${query}`,{method:'POST',headers:{...headers,...h,Authorization:'Bearer synthetic'},body:'{}'});
  expect((await gateway(req)).status).toBe(401);expect(req.bodyUsed).toBe(false);
 }
 expect(authority).toBe(0);expect(parser).toBe(0);expect(handler).toBe(0);
 expect((await gateway(new Request(`${origin}/slow/id${query}`,{headers}))).status).toBe(503);
 expect((await gateway(new Request(`${origin}/static${query}`,{headers}))).status).toBe(429);
 finish();await Bun.sleep(5);expect((await gateway(new Request(`${origin}/static${query}`,{headers}))).status).toBe(200);
 expect((await gateway(new Request(`${origin}/large/id${query}`,{headers}))).status).toBe(503);
 const stalled=new ReadableStream<Uint8Array>({cancel(){cancelled=true;}},{highWaterMark:0});
 expect((await gateway(new Request(`${origin}/body/id${query}`,{method:'POST',headers,body:stalled}))).status).toBe(503);expect(cancelled).toBe(true);expect(parser).toBe(0);expect(handler).toBe(0);
});

test('gateway authenticates before body and never trusts forged headers', async () => {
  let calls = 0;
  const gateway = createGateway({ human: config, origin, store, machineLookup: async () => null, routes: [{ path: '/mutate', method: 'POST', identity: 'human', action: 'memory:capture', handle: async () => { calls++; return {}; } }] });
  const request = new Request(`${origin}/mutate${query}`, { method: 'POST', body: '{"private":"body"}', headers: { 'x-allura-user-id': row.principalId, 'x-allura-role': 'admin' } });
  expect((await gateway(request)).status).toBe(401);
  expect(request.bodyUsed).toBe(false); expect(calls).toBe(0);
  expect((await gateway(new Request(`${origin}/health/live`))).status).toBe(200);
  expect((await gateway(new Request(`${origin}/missing`))).status).toBe(404);
});

test('gateway rejects mixed identity on human routes before authority body or handler work', async () => {
  let authorityCalls = 0, machineCalls = 0, handlerCalls = 0;
  const gateway = createGateway({ human: config, origin, store: { resolve: async () => { authorityCalls++; return row; } }, machineLookup: async () => { machineCalls++; return null; }, routes: [
    { path: '/human', method: 'GET', identity: 'human', action: 'memory:read', handle: async () => { handlerCalls++; return {}; } },
    { path: '/human', method: 'POST', identity: 'human', action: 'memory:capture', handle: async () => { handlerCalls++; return {}; } },
  ] });
  for (const identityHeaders of [{ 'Cf-Access-Jwt-Assertion': jwt }, { Cookie: `CF_Authorization=${jwt}` }]) {
    const humanHeaders = { ...identityHeaders, Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' };
    expect((await gateway(new Request(`${origin}/human${query}`, { method: 'POST', headers: humanHeaders, body: '{}' }))).status).toBe(200);
    authorityCalls = 0; handlerCalls = 0;
    for (const authorization of ['Bearer synthetic-machine-credential', 'Basic unsupported', '']) {
      for (const body of ['{}', '{']) {
        const request = new Request(`${origin}/human${query}`, { method: 'POST', headers: { ...humanHeaders, Authorization: authorization }, body });
        const result = await gateway(request);
        expect(result.status).toBe(401);
        expect(await result.json()).toEqual({ outcome: 'unauthenticated' });
        expect(request.bodyUsed).toBe(false);
      }
      const result = await gateway(new Request(`${origin}/human${query}`, { headers: { ...humanHeaders, Authorization: authorization } }));
      expect(result.status).toBe(401);
      expect(await result.json()).toEqual({ outcome: 'unauthenticated' });
    }
    expect(authorityCalls).toBe(0); expect(machineCalls).toBe(0); expect(handlerCalls).toBe(0);
  }

  let writes = 0, admitted = 0;
  const guarded = createGateway({ human: config, origin, store: {resolve: async () => ({...row, reviewApprove: true})}, machineLookup: async () => null, routes: [
    bindDashboardPrincipal({ path: '/api/review/decision', method: 'POST', identity: 'human', action: 'review:approve',
      admission: async () => { admitted++; }, handle: async () => { writes++; return {}; } }),
  ] });
  const command = (extra: Record<string,string>) => new Request(origin + '/api/review/decision' + query, { method:'POST', headers:{...headers,...extra}, body:'{}' });
  const browser = {'Sec-Fetch-Dest':'empty'};
  for (const extra of [browser, {...browser,'X-Allura-Expected-Principal':scope.workspaceId}, {'X-Allura-Expected-Principal':scope.workspaceId}] as Record<string,string>[]) {
    const request = command(extra);
    expect((await guarded(request)).status).toBe(403); expect(request.bodyUsed).toBe(false);
  }
  expect(writes).toBe(0); expect(admitted).toBe(0);
  expect((await guarded(command({...browser,'X-Allura-Expected-Principal':row.principalId}))).status).toBe(200);
  expect((await guarded(command({}))).status).toBe(200);
  expect(writes).toBe(2); expect(admitted).toBe(2);
  // Grantless access commands bind the same tenant member through commit,
  // taking the tenant lock before the binding and no workspace grant lock.
  const trace:string[]=[];
  const member={principalId:row.principalId,groupId:scope.groupId,active:true};
  const tx=async(parts:TemplateStringsArray,...values:unknown[])=>{
    const text=parts.join('?');
    if(text.includes('allura.resolve_member(')){trace.push('member');return [{member}];}
    if(text.includes('pg_advisory_xact_lock(')){trace.push('tenant');expect(values).toEqual([scope.groupId]);}
    if(text.includes('allura.lock_authority(')){trace.push('binding');expect(text).toContain('NULL::uuid');expect(values).toEqual([member.principalId,scope.groupId]);}
    if(text.includes('allura.access_command(')){trace.push('command');return [{result:{workspaceId:scope.workspaceId}}];}
    return [];
  };
  const sql={begin:async(callback:(connection:typeof tx)=>Promise<unknown>)=>{
    const result=await callback(tx);trace.push('commit');return result;
  }} as unknown as SQL;
  const access=createGateway({human:config,origin,store:{resolve:async()=>null,resolveMember:async()=>member},
    machineLookup:async()=>null,routes:createAccessRoutes(sql).map(bindDashboardPrincipal)});
  const metadata=await access(new Request(origin+'/api/access'+query,{method:'POST',headers,body:JSON.stringify({op:'metadata'})}));
  expect(metadata.status).toBe(200);
  expect(trace).toEqual(['member','tenant','binding','member','command','member','commit']);
  // Each command retains its exact action. A device approval and each
  // embedded read use an independently authorized action for the same reader.
  const actions:unknown[]=[],sourceId=scope.workspaceId;
  let additional=0;
  const commandTx=async(parts:TemplateStringsArray,...values:unknown[])=>{
    const text=parts.join('?');
    if(text.includes('allura.resolve_authority(')){return [{authority:row}];}
    if(text.includes("set_config('allura.principal'")){
      expect(values.slice(0,4)).toEqual([row.principalId,row.kind,scope.groupId,scope.workspaceId]);actions.push(values[4]);
    }
    if(text.includes('allura.device_command(')){return [{result:{outcome:'succeeded'}}];}
    if(text.includes('allura.configure_app_module(')){return [{receipt:'{"revision":1}'}];}
    if(text.includes('allura.read_app_modules(')){return [{apps:[{id:'bumblebee',version:'1.0.0',enabled:true,revision:1,configuration:{sourceId}}]}];}
    if(text.includes('allura.read_bumblebee_source(')){return [{source:{source:{sourceId,endpointId:row.principalId,
      profile:'baseline',roots:[{kind:'user_package_root',digest:'1'.repeat(64)}],ecosystems:['npm'],catalogRevisionId:null}}}];}
    if(text.includes('allura.read_bumblebee_inventory(')){return [{inventory:{sourceId,current:null}}];}
    if(text.includes('allura.index_candidates(')){return [{id:sourceId,kind:'event'}];}
    if(text.includes('allura.claim_index(')){return [{claim:{state:'claimed',leaseId:sourceId,content:'Fixture'}}];}
    if(text.includes('allura.finish_index(')){expect(values[6]).toBe(true);return [{state:'succeeded'}];}
    return [];
  };
  const db=Object.assign(async()=>{additional++;return [{authority:row}];},{
    begin:(callback:(connection:typeof commandTx)=>Promise<unknown>)=>callback(commandTx),
  }) as unknown as SQL;
  const local={identity:EMBEDDING,embed:async()=>[1,...Array<number>(383).fill(0)]};
  const commands=createGateway({human:config,origin,store,machineLookup:async()=>null,
    routes:[...createDeviceRoutes(db),...createAppModulesRoutes(db),...createOperationsRoutes(db,local)].map(bindDashboardPrincipal)});
  const send=async(path:string,body?:object)=>{
    const response=await commands(new Request(origin+path+query,{headers:{...headers,'X-Allura-Expected-Principal':row.principalId},
      ...(body?{method:'POST',body:JSON.stringify(body)}:{})}));
    expect({path,status:response.status}).toEqual({path,status:200});return response.json();
  };
  await send('/api/devices/command',{kind:'list'});
  await send('/api/devices/command',{kind:'approve',enrollmentId:sourceId,expectedRevision:1,actions:['memory:read']});
  expect(additional).toBe(1);
  await send('/api/apps/configure',{appId:'memory-review',version:'1.0.0',enabled:true,configuration:{},
    expectedRevision:0,rationale:'Review',evidenceIds:[sourceId],operationKey:'configure'});
  await send('/api/apps');
  expect(await send('/api/apps/view',{appId:'bumblebee'})).toMatchObject({state:'available',data:{sourceId,current:null}});
  expect(additional).toBe(3);
  expect(actions).toEqual(['memory:read','workspace:grants:manage','workspace:grants:manage','memory:read','memory:read','evidence:read','memory:read']);
  expect(await send('/api/index/drain',{})).toEqual({jobs:[{id:sourceId,kind:'event',state:'succeeded'}]});
  expect(actions.slice(-3)).toEqual(['proposal:write','proposal:write','proposal:write']);
});

test('gateway bounds streamed body rejects malformed JSON and cross-site', async () => {
  let calls = 0;
  const gateway = createGateway({ human: config, origin, store, machineLookup: async () => null, limits: { bodyBytes: 32 }, routes: [{ path: '/mutate', method: 'POST', identity: 'human', action: 'memory:capture', handle: async () => { calls++; return { ok: true }; } }] });
  for (const body of ['x'.repeat(33), '{', 'null', '[]']) {
    const response = await gateway(new Request(`${origin}/mutate${query}`, { method: 'POST', headers, body }));
    expect([400,413]).toContain(response.status);
  }
  const denied = await gateway(new Request(`${origin}/mutate${query}`, { method: 'POST', headers: { ...headers, Origin: 'https://foreign.invalid' }, body: '{}' }));
  expect(denied.status).toBe(403); expect(calls).toBe(0);
  expect((await gateway(new Request(`${origin}/mutate${query}`, { method: 'POST', headers, body: '{}' }))).status).toBe(200);
  expect(calls).toBe(1);
});

test('gateway strictly decodes raw UTF8 and preserves split multibyte replacement characters', async () => {
  let calls = 0;
  const gateway = createGateway({ human: config, origin, store, machineLookup: async () => null, routes: [{ path: '/utf8', method: 'POST', identity: 'human', action: 'memory:capture', handle: async ({ body }) => { calls++; return body; } }] });
  for (const invalid of [[0x80],[0xc0,0xaf],[0xe2,0x82],[0xed,0xa0,0x80],[0xf4,0x90,0x80,0x80]]) {
    const body = Buffer.concat([Buffer.from('{"text":"'),Buffer.from(invalid),Buffer.from('"}')]);
    const request = new Request(`${origin}/utf8${query}`, { method: 'POST', headers, body });
    const response = await gateway(request);
    expect(response.status).toBe(400); expect(await response.json()).toEqual({ outcome: 'invalid' }); expect(calls).toBe(0);
    for (const [changed,status] of [[{ 'Cf-Access-Jwt-Assertion': 'forged' },401],[{ Origin: 'https://foreign.invalid' },403]] as [Record<string,string>,number][]) {
      const denied = new Request(`${origin}/utf8${query}`, { method: 'POST', headers: { ...headers, ...changed }, body });
      expect((await gateway(denied)).status).toBe(status); expect(denied.bodyUsed).toBe(false);
    }
  }
  // Preserve the old parser's BOM rejection rather than silently stripping it.
  expect((await gateway(new Request(`${origin}/utf8${query}`, { method: 'POST', headers, body: Buffer.from('\ufeff{}') }))).status).toBe(400);
  const value = { text: ' Exact \ufffd Cafe\u0301 🧠\r\n日本語 ' }, bytes = Buffer.from(JSON.stringify(value)); let index = 0, pulls = 0;
  const body = new ReadableStream<Uint8Array>({ pull(controller) { pulls++; if (index < bytes.length) { controller.enqueue(bytes.subarray(index,index + 1)); index++; } else { controller.close(); } } }, { highWaterMark: 0 });
  const response = await gateway(new Request(`${origin}/utf8${query}`, { method: 'POST', headers, body }));
  expect(response.status).toBe(200); expect(await response.json()).toEqual(value); expect(pulls).toBe(bytes.length + 1); expect(calls).toBe(1);
});

test('gateway rechecks revocation before disclosure and redacts service errors', async () => {
  let current = row;
  const live = { resolve: async () => current };
  const gateway = createGateway({ human: config, origin, store: live, machineLookup: async () => null, routes: [{ path: '/read', method: 'GET', identity: 'human', action: 'memory:read', handle: async () => { current = { ...row, grantActive: false }; return { secret: 'should not escape' }; } }, { path: '/error', method: 'GET', identity: 'human', action: 'memory:read', handle: async () => { throw new Error('private database detail'); } }] });
  const denied = await gateway(new Request(`${origin}/read${query}`, { headers }));
  expect(denied.status).toBe(403); expect(await denied.text()).not.toContain('secret');
  // Keep the actual admission and disclosure contracts. Simulate a result
  // becoming private between the handler and the final grant check.
  const db={} as SQL,provider={identity:EMBEDDING,embed:async()=>{throw new Error('unexpected embedding');}};
  const manifest=[...createDashboardRoutes(db),...createReviewRoutes(db),
    ...createRetrievalRoutes(db,new Uint8Array(32),provider),...createOperationsRoutes(db,provider)];
  for(const path of ['/api/dashboard/proposals','/api/memory/list','/api/memory/get','/api/memory/search',
    '/api/memory/graph','/api/memory/history','/api/review/proposal','/api/review/evidence','/api/operations']){
    current=row;
    const read=manifest.find(r=>r.path===path&&r.method==='POST'&&r.identity==='human')!;
    const guarded=bindDashboardPrincipal({...read,handle:async()=>{
      current=path==='/api/memory/graph'?{...row,role:'viewer'}:{...row,grantActive:false};
      return {private:'withheld'};
    }});
    const send=createGateway({human:config,origin,store:live,machineLookup:async()=>null,routes:[guarded]});
    const response=await send(new Request(origin+path+query,{method:'POST',headers:{...headers,'X-Allura-Expected-Principal':row.principalId},
      body:JSON.stringify(path==='/api/memory/graph'?{includeEvidence:true}:{})}));
    expect({path,status:response.status,body:await response.json()}).toEqual({path,status:403,body:{outcome:'forbidden'}});
  }
  current = row;
  const error = await gateway(new Request(`${origin}/error${query}`, { headers }));
  expect(error.status).toBe(503); expect(await error.text()).not.toContain('private');
  current=row;
  const extra=createGateway({human:config,origin,store:live,machineLookup:async()=>null,routes:[{path:'/graph',method:'POST',identity:'human',action:'memory:read',additionalActions:()=>['evidence:read'],handle:async()=>{current={...row,role:'viewer'};return {rawEvidence:'must not escape'};}}]});
  const restricted=await extra(new Request(`${origin}/graph${query}`,{method:'POST',headers,body:'{}'}));expect(restricted.status).toBe(503);expect(await restricted.text()).not.toContain('rawEvidence');
  // A remapped identity may still be entitled to every requested action.
  // Check both sides of the handler, including the very last disclosure read.
  for(const change of ['before','after']){
    let calls=0,handled=false,checked=false;
    const remap=createGateway({human:config,origin,store:{resolve:async()=>{
      calls++;
      return calls===(change==='before'?4:7)?{...row,principalId:scope.workspaceId}:row;
    }},machineLookup:async()=>null,routes:[{path:'/private',method:'POST',identity:'human',action:'proposal:write',
      additionalActions:()=>['memory:read','review:read'],admission:async()=>{},
      disclosure:async()=>{checked=true;},handle:async()=>{handled=true;return {matches:['private']};}}]});
    const withheld=await remap(new Request(`${origin}/private${query}`,{method:'POST',headers,body:'{}'}));
    expect(calls).toBe(change==='before'?4:7);expect(handled).toBe(change==='after');expect(checked).toBe(handled);
    expect(withheld.status).toBe(403);expect(await withheld.json()).toEqual({outcome:'forbidden'});
  }
  // Model a same-permission remap at each transaction check. The HTTP
  // binding is back to its original value by the final gateway check.
  const id=scope.workspaceId,second='33333333-3333-4333-8333-333333333333';
  const change={evidenceIds:[id],operationKey:'original',rationale:'An independent check'};
  const bodies:Record<string,object>={
    '/api/review/submit':{summary:'New knowledge',assertionKind:'observation',evidenceIds:[id]},
    '/api/review/correction':{...change,baseMemoryId:id,expectedBaseVersion:'1',content:'Corrected'},
    '/api/review/restoration':{...change,sourceMemoryId:id,expectedHeadId:second,expectedHeadRevision:2},
    '/api/review/decision':{...change,proposalId:id,reviewedProposalVersion:1,decision:'approve'},
    '/api/memory/delete':{memoryId:id,expectedHeadRevision:1,reason:'Retired',operationKey:'original'},
    '/api/memory/history':{knowledgeId:id},'/api/review/proposal':{proposalId:id},
    '/api/review/evidence':{proposalId:id,version:1,eventId:second},'/api/dashboard/proposals':{},
  };
  for(const [path,body] of Object.entries(bodies)){
    for(const at of path==='/api/review/submit'?[1,2,3]:[1,2]){
      let reads=0,locks=0,work=0,commits=0;
      const original={...row,reviewApprove:true};
      let guarded=false;
      const key=JSON.stringify(['dashboard-proposal-v1',scope.groupId,scope.workspaceId,original.principalId]);
      const revision=createHash('sha256').update(key).update(':0').digest('hex');
      const tx=async(parts:TemplateStringsArray)=>{
        const text=parts.join('?');
        if(text.includes('allura.resolve_authority(')){return [{authority:++reads>=at?{...original,principalId:second}:original}];}
        if(text.includes('allura.lock_authority(')){locks++;return [];}
        if(text.includes('transaction_isolation')){return [{actor:original.principalId,isolation:'read committed',original:'proposal:write',reviewer:true,proposer:true,reader:true}];}
        if(text.includes('pg_advisory_xact_lock(')){guarded=true;return [];}
        if(text.includes('first_versions')){return [{readable:guarded,first_versions:'0'}];}
        if(text.includes('set_config(')){return [];}
        work++;return [{proposal:{id}}];
      };
      const sql={begin:async (callback:(connection:typeof tx)=>Promise<unknown>)=>{
        const result=await callback(tx);commits++;return result;
      }} as unknown as SQL;
      const route=[...createReviewRoutes(sql),...createDashboardRoutes(sql)].find(candidate=>candidate.path===path)!;
      const handler=createGateway({human:config,origin,store:{resolve:async()=>original},machineLookup:async()=>null,routes:[bindDashboardPrincipal(route)]});
      const rejected=await handler(new Request(origin+path+query,{method:'POST',headers:{...headers,'X-Allura-Expected-Principal':original.principalId,...(path==='/api/review/submit'?{'X-Allura-Proposal-Revision':revision}:{})},body:JSON.stringify(body)}));
      expect(guarded).toBe(at===3);
      expect({path,at,status:rejected.status,reads,locks,work,commits}).toEqual({path,at,status:403,reads:at,locks:at>1?1:0,work:at===3?1:0,commits:0});
      expect(await rejected.json()).toEqual({outcome:'forbidden'});
    }
  }
  // App admission checks memory:read. Only the available embedded queue
  // can use review:read, with the same actor from discovery to disclosure.
  for(const phase of ['allowed','viewer','disabled','catalog','delegate','queue','recheck','remap','downgrade']){
    const original={...row,role:phase==='viewer'?'viewer':'curator'},replacement={...original,principalId:second};
    const app={id:'memory-review',version:'1.0.0',enabled:phase!=='disabled',revision:1,configuration:{}};
    let transaction=0,delegations=0,queueReads=0;
    const resolve=async()=>{
      delegations++;
      const changed=(phase==='delegate'&&delegations===1)||(phase==='remap'&&delegations===2);
      return [{authority:changed?replacement:phase==='downgrade'&&delegations===2?{...original,role:'viewer'}:original}];
    };
    const tx=async(parts:TemplateStringsArray,...params:unknown[])=>{
      const text=parts.join('?');
      if(text.includes('allura.resolve_authority(')){
        const changed=transaction===({catalog:1,queue:2,recheck:3} as Record<string,number>)[phase];
        return [{authority:changed?replacement:original}];
      }
      if(text.includes('allura.read_app_modules(')){return [{apps:[app]}];}
      if(text.includes('FROM allura.proposal_state')){
        queueReads++;return [{id,summary:'Scoped review item'}];
      }
      if(text.includes("set_config('allura.action'")){expect(params).toContain(transaction===2?'review:read':'memory:read');}
      return [];
    };
    const sql=Object.assign(resolve,{begin:async (callback:(connection:typeof tx)=>Promise<unknown>)=>{
      transaction++;return callback(tx);
    }}) as unknown as SQL;
    const handler=createGateway({human:config,origin,store:{resolve:async()=>original},machineLookup:async()=>null,routes:createAppModulesRoutes(sql).map(bindDashboardPrincipal)});
    const response=await handler(new Request(origin+'/api/apps/view'+query,{method:'POST',headers:{...headers,'X-Allura-Expected-Principal':original.principalId},body:JSON.stringify({appId:app.id})}));
    if(phase==='allowed'){
      expect(response.status).toBe(200);expect(await response.json()).toMatchObject({state:'available',data:{items:[{id,summary:'Scoped review item'}],hasMore:false}});
    }else if(phase==='viewer'||phase==='disabled'){
      expect(response.status).toBe(200);expect(await response.json()).toEqual({state:'unavailable',data:null});expect(delegations).toBe(0);
    }else{
      expect({phase,status:response.status}).toEqual({phase,status:403});expect(await response.json()).toEqual({outcome:'forbidden'});
    }
    expect(queueReads).toBe(['allowed','recheck','remap','downgrade'].includes(phase)?1:0);
  }
});

test('post-commit revocation returns unknown rather than a false no-write denial', async () => {
  let current = row;
  const gateway = createGateway({human:config,origin,store:{resolve:async()=>current},machineLookup:async()=>null,routes:[{path:'/write',method:'POST',identity:'human',action:'memory:capture',handle:async()=>{current={...row,grantActive:false};return {outcome:'succeeded'};}}]});
  const result = await gateway(new Request(`${origin}/write${query}`,{method:'POST',headers,body:'{}'}));
  expect(result.status).toBe(503); expect(await result.json()).toEqual({outcome:'unknown'});
});

test('gateway retains admission while timed-out work is unresolved', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const gateway = createGateway({ human: config, origin, store, machineLookup: async () => null, limits: { concurrency: 1, timeoutMs: 20 }, routes: [{ path: '/slow', method: 'GET', identity: 'human', action: 'memory:read', handle: async () => { await pending; return {}; } }] });
  const timed = await gateway(new Request(`${origin}/slow${query}`, { headers }));
  expect(timed.status).toBe(504); expect(await timed.json()).toMatchObject({ outcome: 'unknown' });
  expect((await gateway(new Request(`${origin}/slow${query}`, { headers }))).status).toBe(429);
  finish(); await Bun.sleep(5);
  expect((await gateway(new Request(`${origin}/slow${query}`, { headers }))).status).toBe(200);
});

test('gateway machine route cannot consume browser identity', async () => {
  let called = false;
  const gateway = createGateway({ human: config, origin, store, machineLookup: async () => null, routes: [{ path: '/machine', method: 'POST', identity: 'machine', action: 'memory:capture', handle: async () => { called = true; return {}; } }] });
  expect((await gateway(new Request(`${origin}/machine${query}`, { method: 'POST', headers, body: '{}' }))).status).toBe(401);
  expect(called).toBe(false);
  expect(() => createGateway({ human: config, origin, store, machineLookup: async () => null, limits: { concurrency: 0 }, routes: [] })).toThrow();
});

test('chunked and stalled streams are cancelled within finite budgets', async () => {
  let calls = 0;
  let cancelled = false;
  const gateway = createGateway({ human: config, origin, store, machineLookup: async () => null, limits: { bodyBytes: 16, timeoutMs: 20, responseBytes: 32 }, routes: [
    { path: '/stream', method: 'POST', identity: 'human', action: 'memory:capture', handle: async () => { calls++; return {}; } },
    { path: '/large', method: 'GET', identity: 'human', action: 'memory:read', handle: async () => ({ text: 'x'.repeat(100) }) },
  ] });
  const chunks = new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(new Uint8Array(10)); }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
  const large = await gateway(new Request(`${origin}/stream${query}`, { method: 'POST', headers, body: chunks }));
  expect(large.status).toBe(413); expect(cancelled).toBe(true); expect(calls).toBe(0);
  cancelled = false;
  const stalled = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }, { highWaterMark: 0 });
  expect((await gateway(new Request(`${origin}/stream${query}`, { method: 'POST', headers, body: stalled }))).status).toBe(504);
  expect(cancelled).toBe(true); expect(calls).toBe(0);
  const oversized = await gateway(new Request(`${origin}/large${query}`, { headers }));
  expect(oversized.status).toBe(503); expect(await oversized.json()).toEqual({ outcome: 'unknown' });
});

test('real loopback HTTP preserves authenticated scope and coarse liveness', async () => {
  const gateway = createGateway({ human: config, origin, store, machineLookup: async () => null, routes: [{ path: '/read', method: 'GET', identity: 'human', action: 'memory:read', handle: async context => ({ principal: context.authority.principalId }) }] });
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: gateway });
  try {
    const response = await fetch(new URL(`/read${query}`,server.url), { headers });
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ principal: row.principalId });
    expect((await fetch(new URL(`/read${query}`,server.url))).status).toBe(401);
    const foreign = await fetch(new URL('/read?group_id=allura-foreign&workspace_id='+scope.workspaceId,server.url), { headers });
    expect(foreign.status).toBe(403);
    expect(await (await fetch(new URL('/health/live',server.url))).json()).toEqual({ status: 'up' });
  } finally { await server.stop(true); }
});

test('gateway serialized replies preserve exact 201 bytes without widening status or admission authority',async()=>{
 const raw=' { "accepted": true }\n';
 const reply=(status:unknown)=>Reflect.construct(SerializedJsonReply,[raw,status]) as SerializedJsonReply;
 const routes=[
  {path:'/created',handle:async()=>reply(201)},
  {path:'/default',handle:async()=>new SerializedJsonReply(raw)},
  {path:'/plain',handle:async()=>({status:201,body:raw})},
  {path:'/accepted',handle:async()=>new GatewayReply(202,{ignored:true})},
  {path:'/large',handle:async()=>Reflect.construct(SerializedJsonReply,['x'.repeat(131073),201]) as SerializedJsonReply},
 ].map(r=>({...r,method:'GET' as const,identity:'human' as const,action:'memory:read' as const}));
 const send=createGateway({human:config,origin,store,machineLookup:async()=>null,routes});
 const created=await send(new Request(`${origin}/created${query}`,{headers}));
 expect(created.status).toBe(201);expect(await created.text()).toBe(raw);expect(created.headers.get('cache-control')).toBe('no-store');expect(created.headers.get('x-content-type-options')).toBe('nosniff');
 const normal=await send(new Request(`${origin}/default${query}`,{headers}));expect(normal.status).toBe(200);expect(await normal.text()).toBe(raw);
 const plain=await send(new Request(`${origin}/plain${query}`,{headers}));expect(plain.status).toBe(200);expect(await plain.json()).toEqual({status:201,body:raw});
 const accepted=await send(new Request(`${origin}/accepted${query}`,{headers}));expect(accepted.status).toBe(202);expect(await accepted.text()).toBe('');
 for(const status of [199,202,400,500,'201',null,NaN]){expect(()=>reply(status)).toThrow();}
 expect((await send(new Request(`${origin}/large${query}`,{headers}))).status).toBe(503);
 const mixed=new Request(`${origin}/created${query}`,{headers:{...headers,Authorization:'Bearer synthetic'}});expect((await send(mixed)).status).toBe(401);
});
