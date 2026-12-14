// Packaged dashboard on the same pinned origin used by the other TLS visits.
import {createHash,X509Certificate} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runBrowserScenario} from './resume-browser-runtime.ts';

export async function connectInBrowser(handler:(r:Request)=>Promise<Response>,
 account:{origin:string;loginName:string;password:string;choice:string}){
 const cert=join(tmpdir(),'owner.pem'),key=join(tmpdir(),'owner-key.pem');
 const tls=Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,
  '-out',cert,'-days','1','-subj','/CN=allura.home.arpa','-addext','subjectAltName=DNS:allura.home.arpa'],{stdout:'pipe',stderr:'pipe'});
 if(tls.exitCode!==0){throw new Error('TLS unavailable');}
 const publicKey=new X509Certificate(await Bun.file(cert).text()).publicKey;
 const spki=createHash('sha256').update(publicKey.export({type:'spki',format:'der'})).digest('base64');
 const server=Bun.serve({hostname:'127.0.0.1',port:0,tls:{cert:Bun.file(cert),key:Bun.file(key)},fetch:handler,
  maxRequestBodySize:8192,idleTimeout:10,error:()=>new Response(null,{status:503})});
 try{
  return await runBrowserScenario({...account,port:server.port,spki},{},async({page,expect,data,path})=>{
   page.setDefaultTimeout(5000);
   const button=(name:string)=>page.getByRole('button',{name,exact:true});
   const startup=['/auth/local/session','/auth/local/enrollment','/auth/local/context?purpose=reset']
    .map(path=>page.waitForResponse(response=>response.url()===data.origin+path&&response.request().method()==='GET'));
   let errors=0;
   page.on('pageerror',()=>errors++);
   try{
    expect((await page.goto(data.origin+'/dashboard'))?.status()).toBe(200);
    for(const reply of await Promise.all(startup)){expect(reply.status()).toBe(401);}
    await expect(page.locator('html')).toHaveAttribute('data-client-consent','v2');
    await expect(button('Sign in')).toBeEnabled();
    await page.getByLabel('Login name',{exact:true}).fill(data.loginName);
    await page.getByLabel('Passphrase',{exact:true}).fill(data.password);
    const login=page.waitForResponse(data.origin+'/auth/local/login');
    await button('Sign in').press('Enter');
    expect((await login).status()).toBe(200);
    const picker=page.getByRole('combobox',{name:'Workspace',exact:true});
    await expect(picker).toBeEnabled();
    await picker.selectOption(data.choice);
    await expect(page.getByRole('heading',{name:'Home',level:1})).toBeVisible();
    await button('Connections').press('Enter');
    const apps=page.getByRole('region',{name:'Connected apps',exact:true});
    const pending=apps.getByRole('region',{name:'Connection requests'});
    await expect(pending.locator('article')).toHaveCount(1);
    await expect(apps).toContainText('0 of 25 app slots used');
    await expect(page.getByRole('region',{name:'Workspace registrations'})).toContainText('1 of 25 account slots used');
    await expect(pending).toContainText(/Codex on Dell · Ref-[a-f0-9]{10}/);
    await expect(pending).toContainText('Device registered until revoked');
    await expect(apps).not.toContainText(/Invalid Date|[a-f0-9]{8}-[a-f0-9]{4}-/);
    await expect(button('Review connection')).toBeDisabled();
    expect(await pending.getByRole('checkbox').evaluateAll(fields=>fields.length===3&&fields.every(field=>{
     const box=field.getBoundingClientRect(),label=field.closest('label')!.getBoundingClientRect();
     return box.left-label.left<24&&Math.abs((box.top+box.bottom-label.top-label.bottom)/2)<3;
    }))).toBe(true);
    for(const width of [1440,820,390]){
     await page.setViewportSize({width,height:900});
     await pending.scrollIntoViewIfNeeded();
     await expect(pending).toBeInViewport();
     expect(await page.locator('html').evaluate(el=>el.scrollWidth)).toBeLessThanOrEqual(width);
     await page.screenshot({path:path.resolve('..','permanent-'+width+'.png')});
    }
    await expect(pending.locator('details[open]')).toHaveCount(0);
    await pending.locator('summary').press('Enter');
    for(const name of ['Check saved items','Save for review','Search approved memories']){
     await pending.getByRole('checkbox',{name}).press('Space');
    }
    await pending.getByLabel('Consent duration').selectOption('until-revoked');
    await button('Review connection').press('Enter');
    await expect(button('Cancel')).toBeFocused();
    await expect(apps.getByRole('region',{name:'Confirm app access'})).toContainText('Until revoked');
    await button('Confirm change').press('Enter');
    await expect(apps).toContainText('Change verified.');
    await expect(apps).toContainText('1 of 25 app slots used');
    await expect(apps).toContainText('Consent until revoked');
    await expect(apps).toContainText('Device registered until revoked');
    await expect(pending).toHaveCount(0);
    await expect(apps).not.toContainText(/Invalid Date|[a-f0-9]{8}-[a-f0-9]{4}-/);
    await button('Sign out').press('Enter');
    await expect(button('Sign in')).toBeVisible();
    await expect(apps).toHaveCount(0);
    expect(errors).toBe(0);
   }finally{await page.goto('about:blank');}
  });
 }finally{await server.stop(true);}
}
