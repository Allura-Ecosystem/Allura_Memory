import {test,expect} from 'bun:test';
import {randomUUID} from 'node:crypto';
import {buzzPath} from './buzz.ts';
import {buzzFixture} from './buzz-fixture.ts';

const origin='https://workspace.invalid';
function setup(){
  const fixture=buzzFixture(origin);
  const {owner,mapping}=fixture.operator;
  function request(action='read',ticket?:string,extra={},headers={},signal?:AbortSignal){
    const body=JSON.stringify({groupId:owner.groupId,workspaceId:owner.workspaceId,requestId:randomUUID(),
      action,...(ticket?{ticket}:{}),...extra});
    return new Request(origin+buzzPath,{...(signal?{signal}:{}),method:'POST',body,headers:{
      origin,cookie:fixture.cookie,'x-allura-csrf':owner.csrf,'content-type':'application/json',
      'sec-fetch-site':'same-origin','content-length':String(Buffer.byteLength(body)),...headers,
    }});
  }
  async function call(action='read',ticket?:string){
    const reply=await fixture.handle(request(action,ticket));
    expect(reply.status).toBe(200);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    const value=await reply.json() as {ticket:string;enabled:boolean;available:boolean};
    for(const forbidden of [owner.csrf,owner.sessionId,owner.principal,owner.viewer,mapping.community]){
      expect(JSON.stringify(value)).not.toContain(forbidden);
    }
    return value;
  }
  async function denied(input:Request,status=403){
    const response=await fixture.handle(input);
    expect(response.status).toBe(status);
    expect(await response.text()).toBe('');
  }
  const enable=async()=>call('enable',(await call()).ticket);
  return {...fixture,call,request,denied,enable,owner,mapping};
}

test('off by default, confirmed manager choice, replay and isolated workspace',async()=>{
  const {call,request,denied,client,audit,owner,mapping,handle}=setup();
  const off=await call();
  expect(off.enabled).toBe(false);
  await denied(request('prepare',off.ticket));
  expect(client.calls).toBe(0);
  owner.manageBuzz=false;
  await denied(request('enable',(await call()).ticket));
  expect(audit()).toEqual([]);
  owner.manageBuzz=true;
  const input=request('enable',(await call()).ticket);
  const retry=input.clone() as Request;
  expect((await handle(input)).status).toBe(200);
  await denied(retry,409);
  const enabled=await call();
  expect(enabled.enabled).toBe(true);
  expect(audit()).toMatchObject([{actor:owner.principal,workspaceId:owner.workspaceId,enabled:true,revision:1}]);
  const original=owner.workspaceId;
  owner.workspaceId=mapping.workspaceId=randomUUID();
  expect((await call()).enabled).toBe(false);
  await denied(request('disable',enabled.ticket),409);
  owner.workspaceId=mapping.workspaceId=original;
  expect((await call()).enabled).toBe(true);
  expect(client.calls).toBe(0);
});

test('requires a verified current viewer, exact community and a single-use handoff',async()=>{
  const {call,request,denied,client,owner,enable}=setup();
  await enable();
  owner.manageBuzz=false;
  const prepared=await call('prepare',(await call()).ticket);
  expect(client.opened).toBe(0);
  expect((await call('open',prepared.ticket)).enabled).toBe(true);
  await denied(request('open',prepared.ticket),409);
  expect(client.opened).toBe(1);
  for(const fault of [{viewer:'another'},{community:'wrong'},{member:false},{verified:false},{generation:2}]){
    const original=client.claim;
    const handoff=await call('prepare',(await call()).ticket);
    client.claim={...original,...fault};
    await denied(request('open',handoff.ticket),424);
    client.claim=original;
    expect(client.opened).toBe(1);
  }
});

test('disabled, missing, replaced and incompatible mappings cannot grant access',async()=>{
  const {owner,mapping,operator,client,call,request,denied,enable}=setup();
  mapping.compatible=false;
  await denied(request('enable',(await call()).ticket),409);
  mapping.compatible=true;
  operator.available=false;
  expect((await call()).available).toBe(false);
  operator.available=true;
  const enabled=await enable();
  owner.generation++;
  await denied(request('prepare',enabled.ticket),409);
  const active=await call();
  mapping.revision++;
  await denied(request('prepare',active.ticket),409);
  const stale=await call();
  expect(stale.available).toBe(false);
  await denied(request('prepare',stale.ticket));
  expect((await call('disable',(await call()).ticket)).enabled).toBe(false);
  expect(client.calls).toBe(0);
});

test('revocation or disabling during a delayed launch prevents disclosure and opening',async()=>{
  for(const fault of ['read','disable','viewer','replacement','offline']){
    const {owner,operator,client,call,request,handle,enable}=setup();
    const latch=Promise.withResolvers<void>();
    client.delay=latch.promise;
    const pending=handle(request('prepare',(await enable()).ticket));
    for(let i=0;i<30&&!client.calls;i++){await Bun.sleep(1);}
    expect(client.calls).toBe(1);
    if(fault==='disable'){await call('disable',(await call()).ticket);}
    if(fault==='read'){owner.read=false;}
    if(fault==='viewer'){client.claim.member=false;}
    if(fault==='replacement'){owner.accountRevision++;}
    if(fault==='offline'){operator.offline=true;}
    latch.resolve();
    const response=await pending;
    expect(response.status).toBe(fault==='offline'?503:fault==='viewer'?424:fault==='read'?403:409);
    expect(await response.text()).toBe('');
    expect(client.opened).toBe(0);
  }
});

test('rejects forged session, extra destination, CSRF, origin and scope',async()=>{
  const {request,denied,client}=setup();
  for(const header of [{origin:'https://different.invalid'},{cookie:'other'},{'x-allura-csrf':'x'.repeat(43)},
    {'sec-fetch-site':'cross-site'},{authorization:'unexpected'}]){
    await denied(request('read',undefined,{},header));
  }
  await denied(request('read',undefined,{workspaceId:randomUUID()}));
  await denied(request('read',undefined,{community:'another'}),400);
  expect(client.calls).toBe(0);
});

test('configuration retries and the enabled revision are scoped to their original workspace',async()=>{
  const {owner,mapping,operator,request,handle,call,audit,denied}=setup();
  const requestId=randomUUID();
  for(const key of ['workspaceId','groupId','installationId'] as const){
    owner[key]=mapping[key]=key==='groupId'?'allura-other':randomUUID();
    operator.available=true;
    const revision=++mapping.revision;
    const response=await handle(request('enable',(await call()).ticket,{requestId}));
    expect(response.status).toBe(200);
    await denied(request('disable',(await call()).ticket,{requestId}),409);
    if(key==='workspaceId'){operator.available=false;}else{mapping.revision++;}
    expect((await call('disable',(await call()).ticket)).enabled).toBe(false);
    expect(audit().at(-1)).toMatchObject({enabled:false,mappingRevision:revision,[key]:owner[key]});
  }
  expect(audit().length).toBe(6);
});

test('an expired unspent handoff or an uncertain open never reports success',async()=>{
  const {call,request,denied,clock,client,enable}=setup();
  const first=await call('prepare',(await enable()).ticket);
  clock.advance=5000;
  await denied(request('open',first.ticket),409);
  expect(client.opened).toBe(0);
  const next=await call('prepare',(await call()).ticket);
  client.failOpen=true;
  await denied(request('open',next.ticket),503);
  await denied(request('open',next.ticket),409);
  expect(client.opened).toBe(0);
});

test('a stalled adapter releases the request on cancellation or ticket expiry',async()=>{
  for(const abort of [true,false]){
    const {request,clock,client,enable,handle}=setup();
    const ticket=(await enable()).ticket;
    const stalled=Promise.withResolvers<void>();
    client.delay=stalled.promise;
    if(!abort){clock.advance=59_800;}
    const controller=new AbortController();
    const pending=handle(request('prepare',ticket,{},{},controller.signal));
    for(let i=0;i<30&&!client.calls;i++){await Bun.sleep(1);}
    expect(client.calls).toBe(1);
    if(abort){controller.abort();}
    const result=await pending;
    expect(result.status).toBe(409);
    expect(await result.text()).toBe('');
    stalled.resolve();
    await Bun.sleep(1);
    expect(client.opened).toBe(0);
  }
},1500);
