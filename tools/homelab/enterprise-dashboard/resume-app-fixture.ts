// Supervised, synthetic TLS browser. All secrets stay in the private worker.
import {createHash,X509Certificate} from 'node:crypto';
import {join} from 'node:path';
import {runBrowserScenario} from './resume-browser-runtime.ts';
import type {ResumeItem} from './resume-contract.ts';

export async function browserProof(directory:string,handler:(request:Request)=>Promise<Response>,
  account:{origin:string;loginName:string;password:string;choice:string},item:ResumeItem,withdraw?:()=>Promise<boolean>){
  const cert=join(directory,'browser.pem'),key=join(directory,'browser-key.pem');
  const tls=Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,
    '-out',cert,'-days','1','-subj','/CN=allura.home.arpa','-addext','subjectAltName=DNS:allura.home.arpa'],{stdout:'pipe',stderr:'pipe'});
  if(tls.exitCode!==0){throw new Error('TLS unavailable');}
  const publicKey=new X509Certificate(await Bun.file(cert).text()).publicKey;
  const spki=createHash('sha256').update(publicKey.export({type:'spki',format:'der'})).digest('base64');
  const server=Bun.serve({hostname:'127.0.0.1',port:0,tls:{cert:Bun.file(cert),key:Bun.file(key)},fetch:handler,
    maxRequestBodySize:8192,idleTimeout:10,error:()=>new Response(null,{status:503})});
  try{
    return await runBrowserScenario({...account,port:server.port,spki,item},withdraw?{withdraw}:{},async({page,expect,data,action})=>{
      const button=(name:string)=>page.getByRole('button',{name,exact:true});
      const {decision,why,title,decidedAt,receiptId,sourceId,content}=data.item;
      try{
        await page.clock.install({time:new Date(Date.now()+500)});
        // Initial account restoration clears the form and replaces both
        // fields when the anonymous reset check finishes. Wait for it.
        const urls=['/auth/local/session','/auth/local/enrollment','/auth/local/context?purpose=reset']
          .map(path=>data.origin+path);
        // Read a clone while the browser has the stream. Preserve the exact
        // fetch promise, request arguments and response used by the app.
        type Probe={startupProof:Promise<string>[];fetch:(url:string,init?:RequestInit)=>Promise<Response>};
        await page.addInitScript((targets:string[])=>{
          const client=globalThis as unknown as Probe;
          const original=client.fetch;
          const pending=new Set(targets);
          client.startupProof=[];
          client.fetch=(...args)=>{
            const result=original.apply(globalThis,args);
            const [url,init]=args;
            if(init?.method==='GET'&&pending.delete(url)){
              client.startupProof[targets.indexOf(url)]=result.then(async reply=>{
                if(reply.status!==401||reply.url!==url){return 'response';}
                const body=await reply.clone().json() as {contract?:unknown;outcome?:unknown}|null;
                if(body?.contract!=='allura-local-identity-v1'){return 'contract';}
                return body?.outcome==='unauthorized'?'verified':'outcome';
              }).catch(()=>'json');
              if(!pending.size){client.fetch=original;}
            }
            return result;
          };
        },urls);
        const startup=urls.map(url=>page.waitForResponse(r=>r.url()===url&&r.request().method()==='GET'));
        expect((await page.goto(data.origin+'/dashboard'))?.status()).toBe(200);
        const replies=await Promise.all(startup);
        const proofs=await page.evaluate(()=>Promise.all((globalThis as unknown as Probe).startupProof));
        for(const [index,reply] of replies.entries()){
          if(reply.status()!==401){console.error('safe-stage: startup-'+reply.status());}
          expect(reply.status()).toBe(401);
          const proof=proofs[index];
          if(proof!=='verified'){
            const failure=['response','contract','outcome','json'].includes(proof??'')?proof:'missing';
            console.error('safe-stage: startup-'+failure+'-'+index);
          }
          expect(proof).toBe('verified');
        }
        await expect(button('Sign in')).toBeEnabled();
        await page.getByLabel('Login name',{exact:true}).fill(data.loginName);
        await page.getByLabel('Passphrase',{exact:true}).fill(data.password);
        expect(await page.getByLabel('Login name',{exact:true}).inputValue()===data.loginName).toBe(true);
        expect(await page.getByLabel('Passphrase',{exact:true}).inputValue()===data.password).toBe(true);
        const login=page.waitForResponse(r=>new URL(r.url()).pathname==='/auth/local/login',{timeout:5000});
        const form=page.waitForResponse(data.origin+'/auth/local/context?purpose=login',{timeout:5000});
        await button('Sign in').click();
        expect((await form).status()).toBe(200);
        expect((await login).status()).toBe(200);
        const picker=page.getByRole('combobox',{name:'Workspace',exact:true});
        await expect(picker).toBeEnabled();
        await expect(picker.locator('option:not([disabled])')).toHaveCount(2);
        await picker.selectOption(data.choice);
        await expect(picker).toHaveValue(data.choice);
        const home=page.locator('.ux-resume');
        await expect(home.getByRole('heading',{name:decision,exact:true})).toBeVisible();
        await expect(home.locator('.ux-why')).toContainText(why);
        for(const text of [data.item.owner,data.item.change,data.item.blocker,data.item.next]){
          await expect(home.getByText(text!,{exact:true})).toBeVisible();
        }
        await expect(home.locator('.ux-source')).toContainText(title);
        await expect(home.locator('.ux-source time')).toHaveAttribute('datetime',decidedAt);
        const human=data.item.actor==='human';
        if(human){await expect(home.locator('.ux-verified')).toContainText('Requested SOC 2 · Effective SOC 2');}
        await home.getByText(human?/Independent human review · Receipt/:/Automated decision · Receipt/).click();
        await expect(home.locator('code')).toContainText(receiptId);
        await expect(home.locator('code')).toContainText(sourceId);
        await button('Open source').click();
        await expect(home.locator('article p')).toHaveText(content!);
        await button('Browse knowledge').click();
        // The two earlier timeout cases share a title line, so Cards and
        // Graph number all headings. The last Save must be first.
        const numbered=human?decision:'Decision 1 · '+decision;
        const card=page.getByRole('region',{name:'Approved decisions',exact:true}).locator('article')
          .filter({has:page.getByRole('heading',{name:numbered,exact:true})});
        await expect(card).toContainText(why);
        await expect(card.locator('time')).toHaveAttribute('datetime',decidedAt);
        await card.getByText('Receipt',{exact:true}).click();
        await expect(card.locator('code')).toHaveText(receiptId);
        if(human){
          await expect(card).toContainText('Independent human review');
          await expect(card).toContainText('Source '+sourceId);
        }
        await card.getByRole('button',{name:'View in graph'}).click();
        const graph=page.getByRole('region',{name:'Decision relationships',exact:true});
        await expect(graph.getByRole('heading',{name:numbered,exact:true})).toBeVisible();
        await expect(graph.locator('article')).toContainText(why);
        if(human){
          await expect(graph.locator('article')).toContainText('Independent human review');
          await expect(graph.locator('article time')).toHaveAttribute('datetime',decidedAt);
        }
        await graph.getByRole('button',{name:'Open source'}).click();
        await expect(graph.locator('.ux-evidence p')).toHaveText(content!);
        await graph.getByText('Receipt',{exact:true}).click();
        await expect(graph.locator('code')).toHaveText(receiptId);
        if(human){
          expect(await action('withdraw')).toBe(true);
          await button('Allura Home').click();
          await expect(home.getByText('Some decisions could not be verified.',{exact:true})).toBeVisible();
          await expect(home.getByText(/still indexing/)).toHaveCount(0);
          await expect(home.getByRole('heading',{name:decision,exact:true})).toHaveCount(0);
        }
        await button('Sign out').click();
        await button('Sign in').waitFor();
      }finally{await page.goto('about:blank');}
    });
  }finally{await server.stop(true);}
}
