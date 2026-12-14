// Each visit starts a fresh listener over the same populated native store.
// Only synthetic account data travels over the private supervisor's stdin.
import {createHash,X509Certificate} from 'node:crypto';
import {join} from 'node:path';
import {createDashboardHandler} from '../src/dashboard-server.ts';
import {createLocalIdentityHandler} from '../src/local-identity-api.ts';
import type {LocalMachineRow} from '../src/local-account-view.ts';
import type {LocalIdentityConfig} from '../src/local-identity-contract.ts';
import type {LocalIdentityPersistence} from '../src/local-identity-persistence.ts';
import {LocalIdentityService} from '../src/local-identity.ts';
import {LocalMachineService} from '../src/local-machine.ts';
import {buildDashboard} from '../scripts/build-dashboard.ts';
import {runBrowserScenario} from './resume-browser-runtime.ts';

type Scope={groupId:string;workspaceId:string};
type Visit={origin:string;ownerLogin:string;passphrase:string;member:{loginName:string;passphrase:string};
  system:Scope;scope:Scope;project:Scope;home:Scope;dense:boolean};

export async function visitInventory(directory:string,config:LocalIdentityConfig,store:LocalIdentityPersistence,account:Visit){
  const assets=join(directory,account.dense?'dense':'full');
  await buildDashboard(assets);
  const api=createLocalIdentityHandler(new LocalIdentityService(store),config,()=>'127.0.0.1',Date.now,
    new LocalMachineService(store,config));
  const handler=await createDashboardHandler(api,assets,'identity-only');
  const cert=assets+'.pem',key=assets+'-key.pem';
  const tls=Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,
    '-out',cert,'-days','1','-subj','/CN=allura.home.arpa','-addext','subjectAltName=DNS:allura.home.arpa'],{stdout:'pipe',stderr:'pipe'});
  if(tls.exitCode!==0){throw new Error('TLS unavailable');}
  const publicKey=new X509Certificate(await Bun.file(cert).text()).publicKey;
  const spki=createHash('sha256').update(publicKey.export({type:'spki',format:'der'})).digest('base64');
  // The synthetic mutations need a sample of the genuine first response.
  // Chromium can evict a response body while the checks around it are running.
  // Keep a single clone inside this visit and consume it once via fixture IPC.
  let sample:string|undefined,armed=false;
  const actions={
    async arm(){armed=true;},
    async take(){
      if(!sample||armed){throw new Error('No successful inventory sample');}
      const data=JSON.parse(sample) as unknown;
      sample=undefined;
      return data;
    },
  };
  async function observe(request:Request){
    const response=await handler(request);
    if(armed&&request.method==='GET'&&new URL(request.url).pathname==='/auth/local/machines'&&response.status===200){
      armed=false;
      sample=await response.clone().text();
    }
    return response;
  }
  const server=Bun.serve({hostname:'127.0.0.1',port:0,tls:{cert:Bun.file(cert),key:Bun.file(key)},fetch:observe,
    maxRequestBodySize:8192,idleTimeout:10,error:()=>new Response(null,{status:503})});
  try{
    return await runBrowserScenario({...account,port:server.port,spki},actions,async({page,expect,data,path,action})=>{
      page.setDefaultTimeout(5000);
      const button=(name:string)=>page.getByRole('button',{name,exact:true});
      const picker=page.getByRole('combobox',{name:'Workspace',exact:true});
      const region=page.getByRole('region',{name:'Workspace registrations'});
      const rows=region.getByRole('listitem');
      const devices=page.getByRole('region',{name:'Bounded devices'});
      const pathMachines=data.origin+'/auth/local/machines';
      let writes=0,consent=0,errors=0;
      page.on('pageerror',()=>errors++);
      page.on('request',r=>{
        if(r.url().startsWith(pathMachines)&&r.method()!=='GET'){writes++;}
        if(r.url().includes('/workspace/apps')){consent++;}
      });
      async function signIn(login:string,password:string){
        await expect(button('Sign in')).toBeEnabled();
        await page.getByLabel('Login name',{exact:true}).fill(login);
        await page.getByLabel('Passphrase',{exact:true}).fill(password);
        const form=page.waitForResponse(data.origin+'/auth/local/context?purpose=login');
        const response=page.waitForResponse(data.origin+'/auth/local/login');
        await button('Sign in').press('Enter');
        expect((await form).status()).toBe(200);
        expect((await response).status()).toBe(200);
        await expect(page.getByRole('heading',{level:1,name:'Home'})).toBeVisible();
      }
      async function visit(scope:Scope,total=25){
        await picker.selectOption(scope.groupId+'/'+scope.workspaceId);
        await expect(page.getByRole('heading',{level:1,name:'Home'})).toBeVisible();
        if(scope===data.system){await action('arm');}
        const reply=page.waitForResponse(pathMachines);
        await button('Connections').press('Enter');
        const response=await reply;
        expect(response.status()).toBe(200);
        expect(response.request().method()).toBe('GET');
        await expect(region.getByText(total+' of '+total+' account slots used')).toHaveCount(1);
        await expect(region).toContainText('Account full');
        await expect(region).toContainText('0 available');
        await expect(page.getByRole('region',{name:'Connected apps'})).toHaveCount(0);
        await expect(region).not.toContainText(/Invalid Date|[a-f0-9]{64}|[a-f0-9]{8}-[a-f0-9]{4}-|allura-|app slots/);

      }
      async function picture(stage:string){
        for(const width of [1440,820,390]){
          await page.setViewportSize({width,height:900});
          await page.keyboard.press('Control+Home');
          await expect(rows.first()).toBeInViewport();
          expect(await page.locator('html').evaluate(el=>el.scrollWidth)).toBeLessThanOrEqual(width);
          await page.screenshot({path:path.resolve('..','inventory-'+stage+'-'+width+'.png')});
        }
        await page.setViewportSize({width:1440,height:900});
      }
      async function hide(){
        await page.evaluate(()=>{
          const {document}=globalThis as unknown as {document:EventTarget};
          Object.defineProperty(document,'hidden',{value:true,configurable:true});
          document.dispatchEvent(new Event('visibilitychange'));
          Reflect.deleteProperty(document,'hidden');
        });
      }
      try{
        await page.clock.install({time:new Date(Date.now()+500)});
        const startup=['session','enrollment','context?purpose=reset'].map(name=>
          page.waitForResponse(data.origin+'/auth/local/'+name));
        expect((await page.goto(data.origin+'/dashboard'))?.status()).toBe(200);
        for(const reply of await Promise.all(startup)){expect(reply.status()).toBe(401);}
        await signIn(data.ownerLogin,data.passphrase);
        // A legacy DOM marker must not downgrade the trusted composition.
        await page.locator('html').evaluate(el=>el.setAttribute('data-client-consent','v1'));
        await visit(data.system);
        const full=await action('take') as {machines:LocalMachineRow[];capacity:{allowed:number;occupied:number}};
        expect(full.capacity).toMatchObject({allowed:25,occupied:25});
        expect(full.machines).toHaveLength(26);
        await expect(rows).toHaveCount(2);
        await expect(region).not.toContainText('Timed without search');
        await expect(rows.filter({hasText:'Granted'})).toContainText('Approved search status unknown');
        await expect(rows.filter({hasText:'Granted'})).toContainText('Until revoked');
        await expect(rows.filter({has:page.getByText('Revoked',{exact:true})})).toContainText('Slot released');
        const refs=(await region.innerText()).match(/Ref \d{6}/g)??[];
        expect(new Set(refs).size).toBe(2);
        await picture(data.dense?'partial':'owner');
        await button('Refresh registrations').focus();
        await page.keyboard.press('Tab');
        await expect(button('Open account settings')).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(page.getByRole('heading',{level:1,name:'Settings'})).toBeVisible();
        await expect(page.getByText('Recover app slots')).toHaveCount(0);
        await button('Refresh device list').press('Enter');
        const articles=devices.getByRole('article');
        await expect(articles).toHaveCount(26);
        await expect(devices).not.toContainText(/Invalid Date|Time unavailable/);
        const permanent=articles.filter({hasText:'Until revoked'});
        await expect(permanent).toHaveCount(3);
        await expect(permanent.getByRole('button',{name:/Rotate|Add workspace|Remove/})).toHaveCount(0);
        const target=articles.filter({hasText:refs[0]!});
        await expect(target).toHaveCount(1);
        await target.getByRole('button',{name:/Revoke/}).press('Enter');
        await expect(devices.getByRole('form',{name:'Confirm device action'})).toBeFocused();
        await expect(devices.locator('form').filter({hasText:'Confirm revoke'})).toContainText(refs[0]!);
        await button('Cancel device action').press('Enter');
        await expect(button('Refresh device list')).toBeFocused();
        await expect(devices.getByRole('button',{name:/Rotate/})).toHaveCount(22);
        if(data.dense){
          await expect(devices).toContainText('Partial list');
          await expect(permanent.filter({hasText:'Additional workspace access'})).toHaveCount(0);
          await expect(devices).toContainText('20 additional workspace grants');
          await expect(devices.getByRole('button',{name:/Add workspace|Remove/})).toHaveCount(0);
        }else{
          await expect(permanent.filter({hasText:'Additional workspace access'})).toContainText('Test grant');
          const remove=devices.getByRole('button',{name:/Remove .* access from/});
          await expect(remove).toHaveAccessibleName(/Ref [0-9]{6}/);
          await remove.press('Enter');
          await expect(devices.locator('form').filter({hasText:'Confirm removal'})).toContainText(/Ref [0-9]{6}/);
          await devices.getByRole('button',{name:'Cancel',exact:true}).press('Enter');
          await expect(devices.getByRole('button',{name:'Add workspace access'})).toHaveCount(22);
          await expect(devices.getByRole('button',{name:/Remove .* access from/})).toHaveCount(1);
        }
        await hide();
        await expect(articles).toHaveCount(0);
        await expect(devices).not.toContainText('account slots used');
        await visit(data.project);
        if(data.dense){
          await expect(rows).toHaveCount(0);
          await expect(region).toContainText('Partial list');
          await expect(region).not.toContainText(/No registrations|Local system|Granted/);
        }else{
          await expect(rows).toHaveCount(2);
          await expect(rows.filter({hasText:'Additional workspace grant'})).toHaveCount(2);
          await expect(rows.filter({hasText:'Search approved memories'})).toHaveCount(1);
          await expect(region).not.toContainText(/Save for review|Timed without search/);
        }
        await visit(data.scope);
        await expect(rows).toHaveCount(24);
        await expect(rows.filter({hasText:'Expired'})).toContainText('Slot occupied');
        await expect(rows.filter({hasText:'Expired'})).not.toContainText('Read memories');
        await expect(region).toContainText('Save for review if policy allows');
        await expect(region).toContainText('Expires');
        if(data.dense){await expect(region).toContainText('20 additional workspace grants');}
        await hide();
        await expect(rows).toHaveCount(0);
        await expect(region).not.toContainText('account slots used');
        await button('Retry').press('Enter');
        await expect(rows).toHaveCount(24);
        await page.clock.fastForward(60_001);
        await expect(region).toContainText('out of date');
        await expect(rows).toHaveCount(0);
        await page.clock.setSystemTime(new Date(Date.now()+500));
        if(!data.dense){
          // All real inventory visits are read-only. Exercise form submission
          // entirely inside the page. Even a missing stub cannot reach the service.
          await page.route(pathMachines+'/**',route=>route.abort());
          const samples:LocalMachineRow[]=full.machines.filter((row:LocalMachineRow)=>
            row.status==='current'&&row.expiresAt!=='until-revoked').slice(0,10);
          const sample={...samples[0]!,label:'Allura-Laptop'};
          samples[0]=sample;
          const devicesFor=(count:number)=>({...full,capacity:{occupied:count,allowed:8},machines:samples.slice(0,count)});
          let synthetic=devicesFor(10);
          await page.route(pathMachines,route=>route.fulfill({json:synthetic}));
          await button('Retry').press('Enter');
          await expect(region).toContainText('Revoke 3 unused devices');
          await expect(region).not.toContainText('Allura-Laptop');
          await expect(rows.first().getByRole('heading')).toHaveText('Device');
          const itemRef=(await rows.first().innerText()).match(/Ref [0-9]{6}/)![0];
          await button('Open account settings').press('Enter');
          const refresh=button('Refresh device list');
          const enrollment=button('Enroll bounded device');
          async function fill(){
            await devices.getByLabel('Device workspace',{exact:true}).selectOption(data.scope.workspaceId);
            await devices.getByLabel('Device label',{exact:true}).fill('Synthetic device');
            await devices.getByLabel(/I reviewed this workspace/).check();
          }
          await refresh.press('Enter');
          await expect(articles).toHaveCount(10);
          const before=(await articles.getByRole('heading',{level:3}).allTextContents()).slice(0,7);
          expect(new Set(before).size).toBe(7);
          await fill();
          await expect(enrollment).toBeDisabled();
          await button('Refresh current access').press('Enter');
          await expect(articles).toHaveCount(0);
          synthetic=devicesFor(7);
          await refresh.press('Enter');
          await expect(devices).toContainText('1 available');
          await expect(articles.first()).toContainText(itemRef);
          await expect(articles.getByRole('heading',{level:3})).toHaveText(before);
          await fill();
          await expect(enrollment).toBeEnabled();
          await page.clock.fastForward(60_001);
          await expect(articles).toHaveCount(0);
          await expect(enrollment).toBeDisabled();
          await expect(devices).not.toContainText('account slots used');
          await page.clock.setSystemTime(new Date(Date.now()+500));
          type Mock={fetch:(url:string,init?:RequestInit)=>Promise<Response>;release?:()=>void;attempts:number};
          await page.evaluate(({pathMachines,sample})=>{
            const browser=globalThis as unknown as Mock,original=browser.fetch;
            browser.attempts=0;
            browser.fetch=async(...args)=>{
              const [url,init]=args;
              if(url!==pathMachines+'/revoke'){return original.apply(globalThis,args);}
              const request=JSON.parse(String(init?.body));
              if(init?.method!=='POST'||request.machineId!==sample.machineId){throw new Error('wrong target');}
              if(++browser.attempts===2){
                await new Promise<void>(resolve=>{browser.release=resolve;});
                browser.fetch=original;
              }
              return Response.json({contract:'allura-local-machine-v1',outcome:'revoked',
                machineId:sample.machineId,generation:sample.generation,expiresAt:sample.expiresAt});
            };
          },{pathMachines,sample});
          for(const interrupted of [false,true]){
            await refresh.press('Enter');
            await articles.filter({hasText:itemRef}).getByRole('button',{name:/Revoke/}).press('Enter');
            const confirmation=devices.getByRole('form',{name:'Confirm device action'});
            await expect(confirmation).toBeFocused();
            await page.keyboard.press('Tab');
            await expect(confirmation.getByRole('checkbox')).toBeFocused();
            await page.keyboard.press('Space');
            await button('Confirm revoke').press('Enter');
            if(interrupted){
              await page.waitForFunction(()=>!!(globalThis as unknown as Mock).release);
              await hide();
              await page.evaluate(()=>(globalThis as unknown as Mock).release!());
              await expect(refresh).toBeEnabled();
              await expect(devices.getByRole('alert')).toContainText('Refresh the device list before trying again');
              await expect(page.getByText(/Device action recorded/)).toHaveCount(0);
            }else{
              await expect(page.getByText(/Device action recorded/)).toBeVisible();
            }
            await expect(articles).toHaveCount(0);
          }
          expect(await page.evaluate(()=>(globalThis as unknown as Mock).attempts)).toBe(2);
          await refresh.press('Enter');
          await expect(articles).toHaveCount(7);
          await expect(devices.getByRole('alert')).toHaveCount(0);
          await page.unroute(pathMachines);
          await button('Sign out').press('Enter');
          await signIn(data.member.loginName,data.member.passphrase);
          await visit(data.home,8);
          await expect(rows).toHaveCount(8);
          await expect(region).not.toContainText(/Local system|Save for review/);
          await picture('member');
        }else{
          // Corrupt only the client reply, after the two genuine reads.
          const selected=full.machines.find((row:Scope)=>row.workspaceId===data.scope.workspaceId);
          const others=full.machines.filter((row:Scope)=>row!==selected);
          let value:unknown=full;
          await page.route(pathMachines,route=>route.fulfill({json:value}));
          const {capacity,...downgrade}=full;
          for(const bad of [downgrade,{...full,capacity:{...capacity,occupied:24}},
            {...full,machines:[...others,others[0]]},
            ...[{grantCount:-1},{label:'a'.repeat(64)},{label:'A'.repeat(43)},{expiresAt:'never'},
              {occupiesSlot:false},{grants:[]}].map(change=>({...full,machines:[...others,{...selected,...change}]}))]){
            value=bad;
            await button('Retry').press('Enter');
            await expect(region).toContainText('couldn’t verify registrations');
            await expect(rows).toHaveCount(0);
            await expect(region).not.toContainText('account slots used');
          }
          value={...full,machines:[...others,{...selected,label:'Long name '+'W'.repeat(70)}]};
          await button('Retry').press('Enter');
          await expect(region).toContainText('Long name');
          await page.setViewportSize({width:390,height:900});
          expect(await page.locator('html').evaluate(el=>el.scrollWidth)).toBeLessThanOrEqual(390);
        }
        await button('Sign out').press('Enter');
        await expect(button('Sign in')).toBeVisible();
        await expect(region).toHaveCount(0);
        expect(writes).toBe(0);
        expect(consent).toBe(0);
        expect(errors).toBe(0);
      }finally{await page.goto('about:blank');}
    });
  }finally{await server.stop(true);}
}
