// Executed only in the pinned private export. Start at signed 039 and upgrade
// the owned test target through 052. No installed server or database URL input.
import {test,expect} from 'bun:test';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash,randomBytes,randomUUID,X509Certificate} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {ownedInput} from './resume-owned.ts';
import {createDashboardHandler} from '../src/dashboard-server.ts';
import {LocalIdentityError,type LocalSessionView} from '../src/local-identity-contract.ts';
import {upgradeFixture} from './resume-upgrade.ts';
import type {LocalIdentityPersistence} from '../src/local-identity-persistence.ts';
import {LocalIdentityService,type LocalRequestContext} from '../src/local-identity.ts';
import {LocalMachineService} from '../src/local-machine.ts';
import {createLocalIdentityHandler} from '../src/local-identity-api.ts';
import {readLocalSession} from '../src/local-account-view.ts';
import {buildDashboard} from '../scripts/build-dashboard.ts';
import {localIdentityFixture,IdentityBrowserClient} from './local-account-browser-fixture.ts';
import {runBrowserScenario} from './resume-browser-runtime.ts';
import {sharedFixture} from './resume-shared.ts';
import {verifyInterruptions,holdForLogout} from './resume-shared-checks.ts';
import type {ResumeResult} from './resume-contract.ts';
import {createResumeHandler,decisionPath,type Session} from './resume-session.ts';

async function journey(connection:string){
  const dir=await mkdtemp(join(tmpdir(),'home-session-'));
  let server:ReturnType<typeof Bun.serve>|undefined;
  let persistence:LocalIdentityPersistence|undefined;
  let fixture:Awaited<ReturnType<typeof localIdentityFixture>>|undefined;
  try{
    const cert=join(dir,'cert.pem'),key=join(dir,'key.pem');
    const tls=Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,
      '-out',cert,'-days','1','-subj','/CN=allura.home.arpa','-addext','subjectAltName=DNS:allura.home.arpa'],{stdout:'pipe',stderr:'pipe'});
    expect(tls.exitCode).toBe(0);
    let handle:(request:Request)=>Promise<Response>=async()=>new Response(null,{status:503});
    server=Bun.serve({hostname:'127.0.0.1',port:0,tls:{cert:Bun.file(cert),key:Bun.file(key)},fetch:r=>handle(r)});
    const f=fixture=await localIdentityFixture(undefined,false,true,true);
    const {origin}=f.config;
    expect(origin).toBe('https://allura.home.arpa:8443');
    const native=persistence=await upgradeFixture(f);
    expect(native.workspaceReady).toBe(true);
    expect(native.semanticReady).toBe(true);
    expect(native.workspaceGrantsReady).toBe(true);
    // The first read goes through the full native HTTP admission path.
    // Keep only that request's verified context for one in-process recheck.
    // Native authorization runs again without a second transport admission.
    const admission=new AsyncLocalStorage<{context?:LocalRequestContext}>();
    let rechecks=0;
    class ScopedService extends LocalIdentityService{
      override async session(context:LocalRequestContext){
        const current=await super.session(context);
        const slot=admission.getStore();
        if(slot){slot.context=context;}
        return current;
      }
    }
    const service=new ScopedService(native);
    const api=createLocalIdentityHandler(service,f.config,()=> '127.0.0.1',
      Date.now,new LocalMachineService(native,f.config));
    const anonymous=new IdentityBrowserClient(api,origin);
    const profile=await anonymous.request('/auth/local/profile');
    expect(profile.status).toBe(200);
    expect(profile.body).toMatchObject({mode:'identity-only',workspaceSearch:true,workspaceGrants:true,
      captureContract:'allura-consumer-v2',displayContract:'allura-local-display-v1'});
    console.log('PASS native 052 profile, semantic readiness, workspace grants and ordered migration manifest');
    expect((await anonymous.request('/auth/local/session')).status).toBe(401);
    const assets=join(dir,'assets');
    await buildDashboard(assets);
    const display='allura-local-display-v1';
    const loginName='fixtureowner';
    const phrase='Test account '+randomBytes(24).toString('hex')+'!';
    const writer=new IdentityBrowserClient(api,origin);
    type Shared=Awaited<ReturnType<typeof sharedFixture>>;
    let shared:Shared|undefined;
    let parity:Awaited<ReturnType<Shared['agent']>>|undefined;
    let resumeHeld:Awaited<ReturnType<typeof holdForLogout>>|undefined;
    let summaries=0,sources=0,overviews=0;
    let reads=0;
    const prior=new Map<string,Request>();
    const admitted=new WeakMap<Session,{context:LocalRequestContext;request:Request}>();
    const provider=(handler:typeof api)=>async(request:Request,previous?:Session,signal=request.signal)=>{
      let session:LocalSessionView;
      const slot:{context?:LocalRequestContext}={};
      if(previous){
        const prior=admitted.get(previous);
        admitted.delete(previous);
        if(!prior||prior.request!==request||handler!==api){return;}
        rechecks++;
        try{
          session=readLocalSession(await service.session({...prior.context,signal}),display);
        }catch(error){
          if(error instanceof LocalIdentityError&&['unauthorized','denied'].includes(error.outcome)){return;}
          throw new Error('session unavailable');
        }
      }else{
        const response=await admission.run(slot,()=>handler(new Request(origin+'/auth/local/session',{
          headers:{'Sec-Fetch-Site':'same-origin',Cookie:request.headers.get('cookie')??''},signal:request.signal,
        })));
        if(response.status===401||response.status===403){return;}
        if(!response.ok){
          if(handler===api){console.error('safe-stage: native-session-'+response.status);}
          throw new Error('session unavailable');
        }
        if(!slot.context){throw new Error('native verification unavailable');}
        session=readLocalSession(await response.json(),display);
      }
      if(!session.installation){return;}
      signal.throwIfAborted();
      const account=await native.snapshot(session.self.loginName);
      signal.throwIfAborted();
      if(!account?.active||account.installationId!==session.installation.installationId||
        account.accountRevision!==session.accountRevision){return;}
      const current={...session,installation:session.installation,principalId:account.principalId,accountId:account.accountId};
      if(slot.context){admitted.set(current,{context:slot.context,request});}
      return current;
    };
    const verify=provider(api);
    async function ownerSession(){
      const session=await verify(new Request(origin+'/auth/local/session',{
        headers:{Cookie:[...writer.cookies].map(([key,value])=>key+'='+value).join('; ')},
      }));
      if(!session||session.self.loginName!==loginName){throw new Error('owner unavailable');}
      return session;
    }
    const resume=createResumeHandler(origin,verify,async(session,input)=>{
      reads++;
      if(!shared){throw new Error('denied');}
      return shared.read(session,input);
    });
    handle=await createDashboardHandler(async request=>{
      const path=new URL(request.url).pathname;
      if(path===decisionPath){
        const copy=request.clone();
        const response=await resume(request);
        if(reads===12&&!response.ok){console.error('safe-stage: home-read-'+response.status);}
        if(response.ok){
          const body=await copy.text();
          const kind=JSON.parse(body).overview?'overview':Object.hasOwn(JSON.parse(body),'evidence')?'source':'summary';
          const result=await response.clone().json() as ResumeResult;
          if(parity){
            if(kind==='overview'){
              expect(result.overview?.items).toHaveLength(1);
              expect(result.overview?.links).toEqual([]);
              parity(result.overview!.items[0]!,false);
              overviews++;
            }else{
              parity(result.item,kind==='source');
              if(kind==='source'){sources++;}else{summaries++;}
            }
            if(!prior.has(kind)){prior.set(kind,new Request(request.url,{method:'POST',headers:request.headers,body}));}
          }else if(result.item!==null){throw new Error('unexpected decision');}
        }
        return response;
      }
      return api(request);
    },assets,'identity-only');
    const publicKey=new X509Certificate(await Bun.file(cert).text()).publicKey;
    const spki=createHash('sha256').update(publicKey.export({type:'spki',format:'der'})).digest('base64');
    const assertions=await runBrowserScenario({origin,port:server.port,spki,loginName,setup:f.setupProof,path:decisionPath,
      phaseProof:fileURLToPath(new URL('../../shared-home-'+randomUUID()+'.png',import.meta.url)),phrase},{
      'prepare-journal':async()=>{
        if(shared){throw new Error('already prepared');}
        expect((await writer.context('login')).status).toBe(200);
        expect((await writer.request('/auth/local/login',{loginName,passphrase:phrase})).status).toBe(200);
        shared=await sharedFixture(connection,await ownerSession());
        expect(await shared.count()).toBe(0);
      },
      'capture-as-owner':async()=>{
        if(!shared||parity){throw new Error('capture unavailable');}
        expect(await shared.count()).toBe(0);
        const owner=await ownerSession();
        const reader=structuredClone(owner);
        const home=reader.scopes.find(item=>item.kind==='home')!;
        expect(home.capabilities).toContain('memory:read');
        home.capabilities=['memory:read'];
        const lookup=await shared.read(reader,{...shared.scope,requestId:randomUUID()});
        expect((await lookup(async()=>{})).item).toBeNull();
        await expect(shared.save(reader)).rejects.toThrow('denied');
        expect(await shared.count()).toBe(0);
        const saved=await shared.save(owner);
        expect((await writer.request('/auth/local/logout',{})).status).toBe(204);
        expect(await shared.count()).toBe(1);
        parity=await shared.agent(saved);
        expect(await shared.count()).toBe(1);
        return saved;
      },
      'check-interruptions':async()=>verifyInterruptions(origin,prior.get('source')!,shared!,verify),
      'hold-for-logout':async()=>{resumeHeld=await holdForLogout(origin,prior.get('source')!,shared!,verify);},
      'release-after-logout':async()=>{await resumeHeld!();},
      'management-only':async()=>{
        // Reduce a real verified session to management rights for this
        // handler check. Neither the database nor its actual grants change.
        let called=false;
        const reduced=createResumeHandler(origin,async request=>{
          const session=await verify(request);
          if(!session){throw new Error('missing current session');}
          const target=session.scopes.find(s=>s.workspaceId===shared!.scope.workspaceId&&s.groupId===shared!.scope.groupId);
          if(!target?.capabilities.includes('workspace:grants:manage')){throw new Error('expected management grant');}
          target.capabilities=['workspace:grants:manage'];
          return session;
        },()=>{called=true;throw new Error('reader must not run');});
        const request=prior.get('summary')!;
        const copy=new Request(request.url,{method:'POST',headers:request.headers,body:await request.clone().text()});
        const denied=await reduced(copy);
        return {status:denied.status,bytes:(await denied.text()).length,called};
      },
      'withdraw-source':async()=>{shared!.setWithdrawn(true);},
      'restore-source':async()=>{shared!.setWithdrawn(false);},
    },async({page,expect,data,action,fs})=>{
      const button=(name:string)=>page.getByRole('button',{name,exact:true});
      const field=(name:string)=>page.getByLabel(name,{exact:true});
      const decision=page.getByText('Store records upstairs.',{exact:true});
      const picker=page.getByRole('combobox',{name:'Workspace',exact:true});
      const login=async()=>{
        await field('Login name').fill(data.loginName);
        await field('Passphrase').fill(data.phrase);
        await button('Sign in').click();
      };
      const denied=async(kind:'unknown'|'missing'|'signed-out'|'incomplete')=>{
        const result=await page.evaluate(async({path,kind})=>{
          const response=await fetch('/auth/local/session');
          const session=await response.json() as LocalSessionView;
          const target=session.scopes?.find((s:{kind:string})=>s.kind==='home');
          const reply=await fetch(path,{method:'POST',headers:{'content-type':'application/json',
            ...(kind==='missing'?{}:{'x-allura-csrf':session.csrfToken??'invalid'})},
            body:JSON.stringify({groupId:target?.groupId??'allura-test',workspaceId:kind==='unknown'?
              crypto.randomUUID():target?.workspaceId??crypto.randomUUID(),requestId:crypto.randomUUID()})});
          return {status:reply.status,bytes:(await reply.text()).length};
        },{path:data.path,kind});
        expect(result).toEqual({status:403,bytes:0});
      };
      try{
        await page.clock.install({time:new Date(Date.now()+500)});
        await page.goto(data.origin+'/dashboard');
        await button('Sign in').waitFor();
        await denied('signed-out');
        await expect(decision).toHaveCount(0);
        await button('Set up Allura').click();
        await field('Setup code').fill(data.setup);
        await field('Login name').fill(data.loginName);
        await field('Your name').fill('Fixture Owner');
        await field('Passphrase').fill(data.phrase);
        await field('Confirm passphrase').fill(data.phrase);
        await button('Create my account').click();
        await expect(page.getByRole('status')).toContainText('Account created');
        await login();
        await button('Generate recovery kit').waitFor();
        await denied('incomplete');
        await expect(decision).toHaveCount(0);
        await button('Generate recovery kit').click();
        await expect(page.locator('ol code')).toHaveCount(8);
        await button('I saved my recovery codes').click();
        await expect(picker).toHaveValue('');
        await expect(page.locator('ol code')).toHaveCount(0);
        await expect(decision).toHaveCount(0);
        await denied('missing');
        await denied('unknown');
        const choice=await page.evaluate(async()=>{
          const session=await (await fetch('/auth/local/session')).json() as LocalSessionView;
          const home=session.scopes.find((s:{kind:string})=>s.kind==='home')!;
          return home.groupId+'/'+home.workspaceId;
        });
        await expect(picker.locator('option:not([disabled])')).toHaveCount(2);
        await action('prepare-journal');
        await picker.selectOption(choice);
        await expect(page.getByText('No approved decisions available to you.')).toBeVisible();
        await button('Connections').click();
        await expect(page.getByText(/No registrations available to you here/)).toBeVisible();
        const saved=await action('capture-as-owner') as {receiptId:string;decidedAt:string;sourceId:string;version:number};
        await button('Allura Home').click();
        await expect(decision).toBeVisible();
        await expect(page.getByText(/The basement floods/)).toBeVisible();
        for(const field of ['Archive team','Move the boxes upstairs.','Storage moved out of the basement.','Wait for dry shelving.']){
          await expect(page.getByText(field,{exact:true})).toBeVisible();
        }
        const panel=page.locator('.ux-resume');
        await expect(panel.locator('details[open], code:visible, input')).toHaveCount(0);
        const image=await panel.screenshot({animations:'disabled'});
        await fs.writeFile(data.phaseProof,image,{mode:0o600,flag:'wx'});
        await expect(page.locator('.ux-source time')).toHaveAttribute('datetime',saved.decidedAt);
        await page.getByText(/Automated decision · Receipt/).click();
        await expect(page.locator('.ux-resume details')).toContainText(saved.receiptId);
        await expect(page.locator('.ux-resume details')).toContainText(saved.sourceId);
        await expect(page.getByText('Version '+saved.version+' · Decided',{exact:false})).toBeVisible();
        expect(await action('management-only')).toEqual({status:403,bytes:0,called:false});
        await button('Open source').click();
        await expect(page.getByText('The archives need dry storage.')).toBeVisible();
        await action('check-interruptions');
        await button('Close source').click();
        await button('Open source').waitFor();
        await action('withdraw-source');
        await button('Open source').click();
        await expect(page.getByText(/verify a current decision/)).toBeVisible();
        await expect(decision).toHaveCount(0);
        await action('restore-source');
        await button('Retry').click();
        await expect(decision).toBeVisible();
        await button('Open source').click();
        await expect(page.getByText('The archives need dry storage.')).toBeVisible();
        await page.clock.fastForward(60_001);
        await expect(page.getByText('The archives need dry storage.')).toHaveCount(0);
        await expect(page.getByText(/verify a current decision/)).toBeVisible();
        await expect(decision).toHaveCount(0);
        await page.clock.setSystemTime(new Date(Date.now()+500));
        const nativeSearch=page.waitForResponse(r=>new URL(r.url()).pathname==='/auth/local/pending/search');
        await button('Browse knowledge').click();
        const cards=await nativeSearch;
        expect(cards.status()).toBe(200);
        const url=new URL(cards.url());
        expect(url.searchParams.get('group_id')+'/'+url.searchParams.get('workspace_id')).toBe(choice);
        expect(await cards.json()).toEqual({items:[],more:false});
        await expect(page.getByText('Your agents haven’t saved any notes here yet.')).toBeVisible();
        const approved=page.getByRole('region',{name:'Approved decisions',exact:true});
        await expect(approved.getByText('Store records upstairs.',{exact:true})).toBeVisible();
        await expect(approved.getByText(/The basement floods/)).toBeVisible();
        await expect(approved.locator('time')).toHaveAttribute('datetime',saved.decidedAt);
        await expect(approved.getByText(/Packing handbook/)).toBeVisible();
        await approved.getByText('Receipt',{exact:true}).click();
        await expect(approved.locator('code')).toHaveText(saved.receiptId);
        await approved.getByRole('button',{name:'View in graph'}).click();
        const graph=page.getByRole('region',{name:'Decision relationships',exact:true});
        await expect(graph.getByText('No recorded relationships available to you.')).toBeVisible();
        await expect(graph.getByText('Store records upstairs.',{exact:true})).toBeVisible();
        await graph.getByRole('button',{name:'Open source'}).click();
        await expect(graph.getByText('The archives need dry storage.')).toBeVisible();
        await graph.getByText('Receipt',{exact:true}).click();
        await expect(graph.locator('code')).toHaveText(saved.receiptId);
        await expect(approved).toHaveCount(0);
        const inventory=page.waitForResponse(r=>new URL(r.url()).pathname==='/auth/local/machines');
        await button('Connections').click();
        const registrations=await inventory;
        await expect(decision).toHaveCount(0);
        expect(registrations.request().method()).toBe('GET');
        expect(registrations.status()).toBe(200);
        expect(await registrations.json()).toEqual({
          contract:'allura-local-machine-v1',history:'all-unrevoked-and-eight-recent-revoked',machines:[],
        });
        await expect(page.getByText(/No registrations available to you here/)).toBeVisible();
        await expect(button('Open account settings')).toBeVisible();
        await button('Allura Home').click();
        await expect(decision).toBeVisible();
        await action('hold-for-logout');
        await button('Sign out').click();
        await button('Sign in').waitFor();
        await action('release-after-logout');
        await denied('signed-out');
        await expect(decision).toHaveCount(0);
        await login();
        await expect(picker).toHaveValue(choice);
        await expect(decision).toBeVisible();
        await expect(page.locator('.ux-source time')).toHaveAttribute('datetime',saved.decidedAt);
        await page.getByText(/Automated decision · Receipt/).click();
        await expect(page.locator('.ux-resume details')).toContainText(saved.receiptId);
        await button('Sign out').click();
        await button('Sign in').waitFor();
      }finally{
        // Clear the test page even when an assertion fails.
        await page.goto('about:blank');
      }
    });
    expect(assertions).toBeGreaterThan(10);
    expect(reads).toBe(12);
    expect([...prior.keys()].sort()).toEqual(['overview','source','summary']);
    expect(rechecks).toBe(13);
    for(const status of [401,403,429,503]){
      let called=false;
      const check=createResumeHandler(origin,provider(async()=>new Response(null,{status})),()=>{
        called=true;
        throw new Error('Unexpected reader call');
      });
      const request=prior.get('summary')!;
      const reply=await check(new Request(request.url,{method:'POST',headers:request.headers,body:await request.clone().text()}));
      expect(called).toBe(false);
      expect(rechecks).toBe(13);
      expect(reply.status).toBe(status<429?403:503);
      expect((await reply.text()).length).toBe(0);
    }
    for(const request of prior.values()){
      const replay=await resume(request);
      expect(replay.status).toBe(403);
      expect((await replay.text()).length).toBe(0);
    }
    expect(reads).toBe(12);
    expect(summaries).toBe(5);
    expect(sources).toBe(3);
    expect(overviews).toBe(2);
    expect(await shared!.count()).toBe(1);
    console.log('PASS shared receipt, authenticated Home, independent agent, empty-before-save and held read logout');
    console.log('PASS native Cards search, local sign-in twice, recovery, selection, source, expiry, logout and stale cookie');
  }finally{
    try{await server?.stop(true);}
    finally{
      try{await persistence?.close();}
      finally{try{await fixture?.close();}finally{await rm(dir,{recursive:true,force:true});}}
    }
  }
}

test('signed-in Home only accepts a current local session and matching grant',async()=>{
  const url=await ownedInput();
  process.env.ALLURA_DISPOSABLE_DB='owned-test-container';
  process.env.ALLURA_DISPOSABLE_DB_URL=url;
  await journey(url);
},120_000);
