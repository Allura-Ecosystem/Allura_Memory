import {test,expect} from 'bun:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {fixture} from './lifecycle-fixture.ts';
import {createCoreGateway} from '../src/core-api.ts';
import {bindDashboardPrincipal,createDashboardRoutes} from '../src/dashboard-api.ts';
import {createGateway} from '../src/gateway.ts';
import {createReviewRoutes} from '../src/review-api.ts';
import {DatabaseStore} from '../src/persistence.ts';
import {loadLocalEmbedder} from '../src/embedding.ts';
import {submitProposal} from '../src/proposals.ts';
import {decideProposal} from '../src/decisions.ts';
import {capture} from '../src/capture.ts';
import {createDashboardHandler} from '../src/dashboard-server.ts';
import {buildDashboard} from '../scripts/build-dashboard.ts';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
test('OAuth consent page serves only neutral GET HTML with unchanged dashboard security headers',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'allura-consent-shell-'));try{await buildDashboard(dir);const absent=async()=>Response.json({outcome:'not_found'},{status:404}),human=await createDashboardHandler(absent,dir),machine=await createDashboardHandler(absent,dir,'machine-only'),url='https://core.invalid/dashboard/oauth/consent?transaction='+'t'.repeat(43);
 const response=await human(new Request(url));expect(response.status).toBe(200);const ordinary=await human(new Request('https://core.invalid/dashboard'));for(const key of ['cache-control','referrer-policy','content-security-policy','x-content-type-options']){expect(response.headers.get(key)).toBe(ordinary.headers.get(key));}expect(response.headers.get('cache-control')).toBe('no-store');expect(response.headers.get('referrer-policy')).toBe('no-referrer');expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');const html=await response.text();expect(html).not.toContain('t'.repeat(43));expect(html).not.toContain('nonce');expect(html).toBe(await ordinary.text());for(const method of ['POST','PUT','DELETE','PATCH','OPTIONS','HEAD']){expect((await human(new Request(url,{method}))).status).toBe(404);}expect((await machine(new Request(url))).status).toBe(404);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('selected consent page serves only neutral GET HTML with unchanged dashboard security headers',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'allura-consent-shell-'));try{await buildDashboard(dir);const absent=async()=>Response.json({outcome:'not_found'},{status:404}),human=await createDashboardHandler(absent,dir),machine=await createDashboardHandler(absent,dir,'machine-only'),url='https://core.invalid/dashboard/oauth/selected-consent?transaction='+'t'.repeat(43);
 const response=await human(new Request(url));expect(response.status).toBe(200);const ordinary=await human(new Request('https://core.invalid/dashboard'));for(const key of ['cache-control','referrer-policy','content-security-policy','x-content-type-options']){expect(response.headers.get(key)).toBe(ordinary.headers.get(key));}expect(response.headers.get('cache-control')).toBe('no-store');expect(response.headers.get('referrer-policy')).toBe('no-referrer');expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');const html=await response.text();expect(html).not.toContain('t'.repeat(43));expect(html).not.toContain('nonce');expect(html).toBe(await ordinary.text());for(const method of ['POST','PUT','DELETE','PATCH','OPTIONS','HEAD']){expect((await human(new Request(url,{method}))).status).toBe(404);}expect((await machine(new Request(url))).status).toBe(404);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('dashboard HTTP derives current presentation scope without granting organization content access',async()=>{
 const f=await fixture(`allura-dashboard-${randomUUID()}`),provider=await loadLocalEmbedder(),origin='https://dashboard.invalid';const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:createCoreGateway(f.app,f.humanConfig,origin,randomBytes(32),provider)});
 const url=(path:string,workspace=f.scope.workspaceId)=>`http://127.0.0.1:${server.port}/api/dashboard/${path}?group_id=${f.scope.groupId}&workspace_id=${workspace}`;
 const headers=(who:keyof typeof f.identities)=>({'Cf-Access-Jwt-Assertion':f.jwt(who),Origin:origin,'Sec-Fetch-Site':'same-origin','Content-Type':'application/json'});
 try{
  expect((await fetch(url('context'))).status).toBe(401);expect((await fetch(url('context'),{headers:headers('org')})).status).toBe(403);expect((await fetch(url('context',f.foreignWorkspace),{headers:headers('author')})).status).toBe(403);
  const response=await fetch(url('context'),{headers:headers('viewer')});expect(response.status).toBe(200);expect(response.headers.get('cache-control')).toBe('no-store');const context=await response.json() as Record<string,unknown>;expect(context.scope).toEqual(f.scope);expect(context.role).toBe('viewer');expect(context.actions).toEqual(['memory:read']);expect(JSON.stringify(context)).not.toContain(f.jwt('viewer'));expect(context.principalId).toBe(f.ids.viewer);
  expect(context).not.toHaveProperty('workspaceName');
  const named=(scope:typeof f.scope)=>createCoreGateway(f.app,f.humanConfig,origin,randomBytes(32),provider,undefined,undefined,
    'human',undefined,undefined,{...scope,workspaceName:'Lifecycle fixture'});
  const scoped=named(f.scope);
  for(const who of ['viewer','reviewer','author'] as const){
   const permitted=await scoped(new Request(url('context'),{headers:headers(who)}));
   expect(permitted.status).toBe(200);
   expect(await permitted.json()).toMatchObject({workspaceName:'Lifecycle fixture',scope:f.scope,principalId:f.ids[who]});
  }
  for(const other of [{...f.scope,groupId:'allura-other'},{...f.scope,workspaceId:f.foreignWorkspace}]){
   const unlabelled=await named(other)(new Request(url('context'),{headers:headers('viewer')}));
   expect(unlabelled.status).toBe(200);expect(await unlabelled.json()).not.toHaveProperty('workspaceName');
  }
  for(const who of [null,'org'] as const){
   const denied=await scoped(new Request(url('context'),who?{headers:headers(who)}:{}));
   expect(denied.status).toBe(who?403:401);expect(await denied.text()).not.toContain('Lifecycle fixture');
  }
  const member=await scoped(new Request(url('context').replace('/dashboard/context','/access/identity'),{headers:headers('org')}));
  expect(member.status).toBe(200);expect(await member.json()).toEqual({principalId:f.ids.org});
  const review=await(await fetch(url('context'),{headers:headers('reviewer')})).json() as {actions:string[]};expect(review.actions).toContain('review:approve');expect(review.actions).not.toContain('workspace:grants:manage');
  await f.owner`UPDATE allura.workspace_grants SET role='viewer',review_approve=false WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.reviewer}::uuid`;
  expect((await(await fetch(url('context'),{headers:headers('reviewer')})).json() as {actions:string[]}).actions).toEqual(['memory:read']);
  await f.owner`UPDATE allura.memberships SET active=false WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.viewer}::uuid`;expect((await fetch(url('context'),{headers:headers('viewer')})).status).toBe(403);
  const lost=await scoped(new Request(url('context'),{headers:headers('viewer')}));
  expect(lost.status).toBe(403);expect(await lost.text()).not.toContain('Lifecycle fixture');
 }finally{await server.stop(true);await f.close();}
},30000);
test('dashboard queue uses actual RLS current proposals without weakening machine capture',async()=>{
 const f=await fixture(`allura-dashboard-${randomUUID()}`),provider=await loadLocalEmbedder(),origin='https://dashboard.invalid';const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:createCoreGateway(f.app,f.humanConfig,origin,randomBytes(32),provider)});
 const url=(path:string,workspace=f.scope.workspaceId)=>`http://127.0.0.1:${server.port}/api/dashboard/${path}?group_id=${f.scope.groupId}&workspace_id=${workspace}`;
 const headers=(who:keyof typeof f.identities)=>({'Cf-Access-Jwt-Assertion':f.jwt(who),Origin:origin,'Sec-Fetch-Site':'same-origin','Content-Type':'application/json'});
 const post=(path:string,body:unknown,who:keyof typeof f.identities='curator')=>fetch(url(path),{method:'POST',headers:headers(who),body:JSON.stringify(body)});
 try{
  expect((await post('proposals',{},'viewer')).status).toBe(403);expect((await post('proposals',{limit:21})).status).toBe(400);expect((await post('proposals',{role:'workspace_admin'})).status).toBe(400);expect((await post('proposals',{limit:1.5})).status).toBe(400);
  const empty=await post('proposals',{});expect(empty.status).toBe(200);expect(await empty.json()).toEqual({items:[],hasMore:false});
  const request={content:'Real operator evidence <script>untrusted</script>',idempotency_key:randomUUID()};expect((await fetch(url('proposals'),{method:'POST',headers:{...headers('curator'),Origin:'https://foreign.invalid'},body:'{}'})).status).toBe(403);
  await expect(capture(f.app,f.identities.curator,f.scope,request)).rejects.toMatchObject({code:'forbidden'});const receipt=JSON.parse(await capture(f.app,f.identities.machine,f.scope,request)) as {event_id:string;promotion:string};expect(receipt.promotion).toBe('not_requested');
  const reference=`allura-evidence-v1 ${f.scope.groupId} ${f.scope.workspaceId} ${receipt.event_id}`;
  const source=(who:keyof typeof f.identities,access:string,ref=reference,pin=f.ids[who])=>fetch(url('source'),{
   method:'POST',headers:{...headers(who),'X-Allura-Expected-Principal':pin},body:JSON.stringify({reference:ref,access})
  });
  expect((await post('source',{reference,access:'workspace'},'author')).status).toBe(403);
  expect((await source('author','workspace',reference,f.ids.reviewer)).status).toBe(403);
  expect((await source('author','limited')).status).toBe(403);
  expect((await source('viewer','limited')).status).toBe(403);
  expect((await source('curator','workspace')).status).toBe(403);
  expect((await source('author','workspace',reference.replace(f.scope.workspaceId,f.foreignWorkspace))).status).toBe(400);
  for(const body of [JSON.stringify({reference,access:'workspace',actorId:f.ids.machine}),`{"reference":"${reference}","access":"limited","access":"workspace"}`]){
   expect((await fetch(url('source'),{method:'POST',headers:{...headers('author'),'X-Allura-Expected-Principal':f.ids.author},body})).status).toBe(400);
  }
  expect((await fetch(url('source'),{method:'POST',headers:{...headers('author'),'X-Allura-Expected-Principal':f.ids.author,Origin:'https://foreign.invalid'},body:JSON.stringify({reference,access:'workspace'})})).status).toBe(403);
  const unavailable=await source('curator','limited');
  expect(unavailable.status).toBe(404);
  expect(await unavailable.text()).toBe(await (await source('curator','limited',reference.replace(receipt.event_id,randomUUID()))).text());
  const visible=await source('author','workspace');
  expect(visible.headers.get('cache-control')).toBe('no-store');
  expect(await visible.json()).toEqual({reference,principalId:f.ids.author,access:'workspace',preview:request.content,truncated:false});
  const padded=JSON.parse(await capture(f.app,f.identities.machine,f.scope,{content:' '.repeat(256)+'Visible after indentation',idempotency_key:randomUUID()}));
  const paddedRef=reference.replace(receipt.event_id,padded.event_id);
  expect(await (await source('author','workspace',paddedRef)).json()).toEqual({reference:paddedRef,principalId:f.ids.author,access:'workspace',preview:'Visible after indentation',truncated:true});
  const a=await submitProposal(f.app,f.identities.machine,f.scope,{summary:'x'.repeat(500),assertionKind:'observation',evidenceIds:[receipt.event_id]});await submitProposal(f.app,f.identities.machine,f.scope,{summary:'Second real proposal',assertionKind:'observation',evidenceIds:[receipt.event_id]});
  const queue=await(await post('proposals',{limit:1})).json() as {items:Record<string,unknown>[];hasMore:boolean};expect(queue.items).toHaveLength(1);expect(queue.hasMore).toBe(true);
  expect(await (await source('curator','limited')).json()).toEqual({reference,principalId:f.ids.curator,access:'limited',preview:request.content,truncated:false});
  const all=await(await post('proposals',{})).json() as {items:Record<string,unknown>[]};const item=all.items.find(v=>v.id===a.id)!;expect(item.version).toBe(a.version);expect(item.summaryTruncated).toBe(true);expect((item.summary as string).length).toBe(256);expect(item.state).toBe('pending');expect(item).not.toHaveProperty('evidenceIds');
  const cursor=(queue as {nextCursor?:unknown}).nextCursor;
  expect(typeof cursor).toBe('string');
  const next=await post('proposals',{limit:1,cursor});expect(next.status).toBe(200);
  expect(await next.json()).toEqual({items:all.items.slice(1),hasMore:false});
  expect(queue.items).toEqual(all.items.slice(0,1));
  for(const broken of ['',null,{},String(cursor)+'x','x'.repeat(2001)]){
   expect((await post('proposals',{limit:1,cursor:broken})).status).toBe(400);
  }
  expect((await post('proposals',{limit:2,cursor})).status).toBe(400);
  expect((await post('proposals',{limit:1,cursor},'reviewer')).status).toBe(400);
  expect((await post('proposals',{limit:1,cursor},'viewer')).status).toBe(403);
  const draft={summary:'Reconcile the original initial response',assertionKind:'observation',evidenceIds:[receipt.event_id]};
  const match=(who:keyof typeof f.identities,change:Record<string,unknown>={})=>fetch(url('submission-check'),{
   method:'POST',headers:{...headers(who),'X-Allura-Expected-Principal':f.ids[who]},body:JSON.stringify({...f.scope,...draft,...change})
  });
  expect((await post('submission-check',{...f.scope,...draft},'author')).status).toBe(403);
  expect((await match('viewer')).status).toBe(403);
  expect((await match('author',{workspaceId:f.foreignWorkspace})).status).toBe(400);
  expect((await match('author',{producerId:f.ids.curator})).status).toBe(400);
  const mine=await submitProposal(f.app,f.identities.author,f.scope,draft);
  const own={scope:f.scope,principalId:f.ids.author,matches:[{id:mine.id,version:1,currentVersion:1,state:'pending'}],hasMore:false};
  expect(await (await match('author')).json()).toEqual(own);
  expect(await (await match('curator')).json()).toEqual({...own,principalId:f.ids.curator,matches:[]});
  for(const change of [{summary:draft.summary+' '},{assertionKind:'inference'},{evidenceIds:[padded.event_id]}]){
   expect(await (await match('author',change)).json()).toEqual({...own,matches:[]});
  }
  await decideProposal(f.app,f.identities.reviewer,f.scope,{proposalId:mine.id,reviewedProposalVersion:1,decision:'reject',
   rationale:'Independent review before reconciliation',evidenceIds:draft.evidenceIds,operationKey:randomUUID()});
  expect(await (await match('author')).json()).toEqual({...own,matches:[{...own.matches[0],state:'rejected'}]});
  for(let index=0;index<2;index++){await submitProposal(f.app,f.identities.author,f.scope,draft);}
  const duplicate=await (await match('author')).json() as {hasMore:boolean;matches:unknown[]};
  expect(duplicate.matches).toHaveLength(2);expect(duplicate.hasMore).toBe(true);
  // Insert the change at the disclosure boundary, after real SQL has returned.
  const read=createDashboardRoutes(f.app).find(r=>r.path==='/api/dashboard/source')!,store=new DatabaseStore(f.app);
  // Both real private reads have a result for the curator. Change the
  // binding on the final supplementary check to another eligible curator.
  const initial=await submitProposal(f.app,f.identities.curator,f.scope,draft);
  expect(await (await match('curator')).json()).toEqual({...own,principalId:f.ids.curator,matches:[{...own.matches[0],id:initial.id}]});
  // Change the binding after every gateway admission check, then restore it
  // before the gateway sees the result. Only a transaction pin catches this.
  const before=await store.resolve(f.identities.curator,f.scope);
  expect(before).toMatchObject({principalId:f.ids.curator,role:'curator',reviewApprove:false});
  const counts=async()=>(await f.owner`SELECT
   (SELECT count(*) FROM allura.proposal_state WHERE group_id=${f.scope.groupId}) AS proposals,
   (SELECT count(*) FROM allura.proposal_versions WHERE group_id=${f.scope.groupId}) AS versions,
   (SELECT count(*) FROM allura.proposal_evidence WHERE group_id=${f.scope.groupId}) AS links,
   (SELECT count(*) FROM allura.proposal_audit WHERE group_id=${f.scope.groupId}) AS audits,
   (SELECT count(*) FROM allura.events WHERE group_id=${f.scope.groupId}) AS events,
   (SELECT count(*) FROM allura.decision_receipts WHERE group_id=${f.scope.groupId}) AS decisions,
   (SELECT count(*) FROM allura.semantic_versions WHERE group_id=${f.scope.groupId}) AS memories`)[0];
  const untouched=await counts(),routes=[...createReviewRoutes(f.app),...createDashboardRoutes(f.app)];
  for(const [path,body] of [
   ['/api/review/submit',{...draft,summary:'A different principal must never submit this'}],
   ['/api/review/proposal',{proposalId:initial.id}],
   ['/api/review/evidence',{proposalId:initial.id,version:1,eventId:receipt.event_id}],
   ['/api/dashboard/proposals',{}],
  ] as const){
   const endpoint=routes.find(r=>r.path===path)!;
   let replacement='';
   const handler=createGateway({human:f.humanConfig,origin,store,machineLookup:d=>store.lookupMachine(d),
    routes:[bindDashboardPrincipal({...endpoint,handle:async context=>{
     const subject=f.scope.groupId+':curator';
     try{
      await f.owner`UPDATE allura.identity_bindings SET principal_id=${f.ids.reviewer}::uuid WHERE issuer=${f.humanConfig.issuer} AND subject=${subject}`;
      replacement=(await store.resolve(context.identity,context.scope))?.principalId??'';
      return await endpoint.handle(context);
     }finally{
      await f.owner`UPDATE allura.identity_bindings SET principal_id=${f.ids.curator}::uuid WHERE issuer=${f.humanConfig.issuer} AND subject=${subject}`;
     }
    }})]});
   const denied=await handler(new Request(url('context').replace('/api/dashboard/context',path),{method:'POST',
    headers:{...headers('curator'),'X-Allura-Expected-Principal':f.ids.curator},body:JSON.stringify(body)}));
   expect(replacement).toBe(f.ids.reviewer);
   expect(denied.status).toBe(403);expect(await denied.json()).toEqual({outcome:'forbidden'});
   expect(await counts()).toEqual(untouched);
   expect(await store.resolve(f.identities.curator,f.scope)).toEqual(before);
  }
  for(const path of ['source','submission-check']){
   const endpoint=createDashboardRoutes(f.app).find(r=>r.path==='/api/dashboard/'+path)!;
   let ready=false,supplements=0;
   const handler=createGateway({human:f.humanConfig,origin,machineLookup:d=>store.lookupMachine(d),
    store:{resolve:async(identity,scope)=>{
     if(ready&&++supplements===2){
      await f.owner`UPDATE allura.identity_bindings SET principal_id=${f.ids.reviewer}::uuid WHERE principal_id=${f.ids.curator}::uuid`;
     }
     return store.resolve(identity,scope);
    }},
    routes:[bindDashboardPrincipal({...endpoint,disclosure:async context=>{
     await endpoint.disclosure!(context);ready=true;
    }})]});
   try{
    const denied=await handler(new Request(url(path),{method:'POST',headers:{...headers('curator'),'X-Allura-Expected-Principal':f.ids.curator},
     body:JSON.stringify(path==='source'?{reference,access:'limited'}:{...f.scope,...draft})}));
    expect(supplements).toBe(2);
    expect(denied.status).toBe(403);expect(await denied.json()).toEqual({outcome:'forbidden'});
   }finally{
    await f.owner`UPDATE allura.identity_bindings SET principal_id=${f.ids.curator}::uuid WHERE issuer=${f.humanConfig.issuer} AND subject=${f.scope.groupId+':curator'}`;
   }
  }
  for(const transition of ['principal','grant']){
   let completed=false;
   const handler=createGateway({human:f.humanConfig,origin,store,machineLookup:d=>store.lookupMachine(d),
    routes:[bindDashboardPrincipal({...read,handle:async context=>{
     const result=await read.handle(context);
     if(transition==='principal'){
      await f.owner`UPDATE allura.identity_bindings SET principal_id=${f.ids.reviewer}::uuid WHERE principal_id=${f.ids.curator}::uuid`;
     }else{
      await f.owner`UPDATE allura.workspace_grants SET role='curator' WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.author}::uuid`;
     }
     completed=true;return result;
    }})]});
   const who=transition==='principal'?'curator':'author';
   const denied=await handler(new Request(url('source'),{method:'POST',headers:{...headers(who),'X-Allura-Expected-Principal':f.ids[who]},
    body:JSON.stringify({reference,access:who==='curator'?'limited':'workspace'})}));
   expect(completed).toBe(true);
   expect(denied.status).toBe(403);
   expect(await denied.json()).toEqual({outcome:'forbidden'});
   if(transition==='principal'){
    await f.owner`UPDATE allura.identity_bindings SET principal_id=${f.ids.curator}::uuid WHERE issuer=${f.humanConfig.issuer} AND subject=${f.scope.groupId+':curator'}`;
   }else{
    await f.owner`UPDATE allura.workspace_grants SET role='workspace_admin' WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.author}::uuid`;
   }
  }
  // Two identical HTTP deliveries of one dashboard intent must create only
  // one proposal, even on different DB connections. A fresh intent may
  // intentionally submit exactly the same material.
  const revision='X-Allura-Proposal-Revision',pin='X-Allura-Expected-Principal';
  const reviewURL=(workspace=f.scope.workspaceId)=>url('context',workspace).replace('/api/dashboard/context','/api/review/submit');
  const proposal={...draft,summary:'Guard one browser intent'};
  const prepare=async(who:'reviewer'|'author',workspace=f.scope.workspaceId)=>{
   const result=await fetch(url('context',workspace),{headers:{...headers(who),[pin]:f.ids[who],[revision]:'prepare'}});
   expect(result.status).toBe(200);
   const marker=result.headers.get(revision)!;
   expect(marker).toMatch(/^[0-9a-f]{64}$/);
   expect(await result.json()).toMatchObject({principalId:f.ids[who],scope:{groupId:f.scope.groupId,workspaceId:workspace}});
   return marker;
  };
  const send=(extra:Record<string,string>,who:'reviewer'|'author'='reviewer',workspace=f.scope.workspaceId,body=proposal)=>
   fetch(reviewURL(workspace),{method:'POST',headers:{...headers(who),...extra},body:JSON.stringify(body)});
  const unknown=async(response:Response)=>{
   expect(response.status).toBe(503);expect(await response.json()).toEqual({outcome:'unknown'});
  };
  const live=await prepare('reviewer'),first={[pin]:f.ids.reviewer,[revision]:live,'Sec-Fetch-Dest':'empty'};
  const prior=await counts();
  await unknown(await send({[pin]:f.ids.reviewer}));
  await unknown(await send({...first,[revision]:'invalid'}));
  await unknown(await send({...first,[revision]:live+', '+live}));
  expect((await send({'Sec-Fetch-Dest':'empty'})).status).toBe(403);
  expect((await send({[revision]:live})).status).toBe(403);
  expect((await send(first,'author')).status).toBe(403);
  await unknown(await send({...first,[pin]:f.ids.author},'author'));
  expect((await fetch(url('context'),{headers:{...headers('viewer'),[pin]:f.ids.viewer,[revision]:'prepare'}})).status).toBe(403);
  // Both authorized workspaces have an empty first-version history for
  // this reviewer. Matching counts alone must not allow a different scope.
  await f.owner`INSERT INTO allura.workspace_grants(group_id,workspace_id,principal_id,role,issuer)
    VALUES (${f.scope.groupId},${f.foreignWorkspace},${f.ids.reviewer},'curator',${f.ids.author})`;
  const other=await prepare('reviewer',f.foreignWorkspace);
  expect(other).not.toBe(live);
  await unknown(await send(first,'reviewer',f.foreignWorkspace));
  await unknown(await send({...first,[revision]:other}));
  expect(await counts()).toEqual(prior);
  const pair=await Promise.all([send(first),send(first)]);
  expect(pair.map(response=>response.status).sort()).toEqual([200,503]);
  await unknown(pair.find(response=>response.status===503)!);
  const accepted=await pair.find(response=>response.status===200)!.json() as {id:string};
  expect(accepted).toMatchObject({...proposal,version:1,state:'pending',requesterId:f.ids.reviewer,producerId:f.ids.reviewer});
  const committed=await counts();
  for(const key of ['proposals','versions','links','audits','events']){expect(Number(committed[key])).toBe(Number(prior[key])+1);}
  await unknown(await send(first));
  await unknown(await send(first,'reviewer',f.scope.workspaceId,{...proposal,summary:'A stale condition cannot submit changed text'}));
  expect(await counts()).toEqual(committed);
  const fresh=await prepare('reviewer');expect(fresh).not.toBe(live);
  const again=await send({...first,[revision]:fresh});
  expect(again.status).toBe(200);expect((await again.json() as {id:string}).id).not.toBe(accepted.id);
  // An unpinned direct client retains its prior API and required same-origin
  // headers, including Fetch Mode where generated by its runtime.
  const direct=await send({'Sec-Fetch-Mode':'cors'});
  expect(direct.status).toBe(200);expect((await direct.json() as {id:string}).id).not.toBe(accepted.id);
  const pendingGuard=await prepare('reviewer'),beforeLock=await counts();
  expect((await fetch(url('proposals',f.foreignWorkspace),{method:'POST',headers:headers('curator'),body:JSON.stringify({limit:1,cursor})})).status).toBe(403);
  expect((await fetch(url('proposals',f.foreignWorkspace),{method:'POST',headers:headers('curator'),body:'{}'})).status).toBe(403);
  await f.owner`UPDATE allura.workspaces SET locked=true WHERE group_id=${f.scope.groupId} AND id=${f.scope.workspaceId}::uuid`;expect((await post('proposals',{})).status).toBe(403);
  expect((await post('proposals',{limit:1,cursor})).status).toBe(403);
  expect((await source('author','workspace')).status).toBe(403);
  expect((await match('author')).status).toBe(403);
  expect((await send({...first,[revision]:pendingGuard})).status).toBe(403);
  expect(await counts()).toEqual(beforeLock);
 }finally{await server.stop(true);await f.close();}
},30000);
