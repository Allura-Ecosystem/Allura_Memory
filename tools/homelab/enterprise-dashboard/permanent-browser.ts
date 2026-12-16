// Packaged dashboard on the same pinned origin used by the other TLS visits.
import {createHash,X509Certificate} from 'node:crypto';
import type {LocalIdentityConfig} from '../src/local-identity-contract.ts';
import {runBrowserScenario} from './resume-browser-runtime.ts';

export async function fixtureTls(config:LocalIdentityConfig){
 const {certificateFile:cert,privateKeyFile:key}=config.tls;
 const tls=Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,
  '-out',cert,'-days','1','-subj','/CN=allura.home.arpa','-addext','subjectAltName=DNS:allura.home.arpa'],{stdout:'pipe',stderr:'pipe'});
 if(tls.exitCode!==0){throw new Error('TLS unavailable');}
 const leaf=new X509Certificate(await Bun.file(cert).text());
 config.tlsRootSha256=config.tlsLeafSha256=createHash('sha256').update(leaf.raw).digest('hex');
}

export async function connectInBrowser(port:number,config:LocalIdentityConfig,
 account:{origin:string;loginName:string;password:string;choice:string}){
 const publicKey=new X509Certificate(await Bun.file(config.tls.certificateFile).text()).publicKey;
 const spki=createHash('sha256').update(publicKey.export({type:'spki',format:'der'})).digest('base64');
 return runBrowserScenario({...account,port,spki},{},async({page,expect,data,path})=>{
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
    // Verify the owner’s account inventory in Settings.
    // Keep the review scoped. Cancelling a native action must not revoke consent.
    await button('Open account settings').press('Enter');
    await expect(page.getByRole('heading',{level:1,name:'Settings'})).toBeVisible();
    const devices=page.getByRole('region',{name:'Bounded devices'});
    await expect(devices).toContainText('Device list unverified');
    await expect(button('Enroll bounded device')).toBeDisabled();
    await button('Refresh device list').press('Enter');
    await expect(devices).toContainText('1 of 25 account slots used');
    const registration=devices.getByRole('article');
    await expect(registration).toHaveCount(1);
    await expect(registration).toContainText('Until revoked');
    await registration.getByRole('button',{name:/Revoke/}).press('Enter');
    await expect(devices.getByRole('form',{name:'Confirm device action'})).toBeFocused();
    await button('Cancel device action').press('Enter');
    await expect(button('Refresh device list')).toBeFocused();
    await expect(devices.getByRole('form',{name:'Confirm device action'})).toHaveCount(0);

    // An invited reader has their own recovery kit, device inventory and ceiling.
    // Keep all synthetic invitation material in these isolated browser contexts.
    await button('Policies and roles').press('Enter');
    const recipient='Fixture reader';
    await page.getByLabel('Intended recipient',{exact:true}).fill(recipient);
    await page.getByRole('checkbox',{name:'Read permitted knowledge',exact:true}).check();
    await button('Issue invitation for these capabilities').press('Enter');
    const invitation=page.getByLabel('Invitation proof',{exact:true});
    const guestContext=await page.context().browser()!.newContext({ignoreHTTPSErrors:false,
      viewport:{width:390,height:844},reducedMotion:'reduce'});
    try{
     const guest=await guestContext.newPage();
     guest.setDefaultTimeout(5000);
     guest.on('pageerror',()=>errors++);
     const choose=(name:string)=>guest.getByRole('button',{name,exact:true});
     const field=(name:string)=>guest.getByLabel(name,{exact:true});
     // Compare each screen with the response that populated it. Retain only the time.
     const observeCheckedAt=async(route:string,method:string,action:string)=>{
      const [at]=await Promise.all([
       guest.waitForResponse(reply=>reply.url()===data.origin+'/auth/local/'+route&&
        reply.request().method()===method&&reply.frame()===guest.mainFrame()).then(async reply=>{
        // Keep a failed response, interrupted transfer and unreadable body
        // distinguishable without logging the invitation or session.
        const phase=route==='invitations/preview'?'preview':route==='enrollment'?'enroll':'session';
        const failed=(step:string)=>console.error('safe-stage: browser-'+phase+'-'+step);
        if(reply.status()!==200){failed(String(reply.status()));}
        expect(reply.status()).toBe(200);
        const error=await reply.finished().catch(()=>new Error('unavailable'));
        if(error!==null){failed('load');}
        expect(error).toBeNull();
        const {checkedAt,scopes}=await reply.json().catch(()=>{failed('json');throw new Error('invalid reply');});
        if(route==='session'){
         type Scope={groupId:string;workspaceId:string;kind:string;capabilities:string[]};
         const choices=scopes as Scope[];
         expect(choices).toHaveLength(2);
         expect(choices.filter(row=>row.kind==='personal')).toHaveLength(1);
         const shared=choices.filter(row=>row.groupId+'/'+row.workspaceId===data.choice);
         expect(shared).toHaveLength(1);
         expect(shared[0]!.capabilities).toEqual(['memory:read']);
        }
        expect(checkedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
        return checkedAt as string;
       }),
       choose(action).press('Enter'),
      ]);
      return at;
     };
     const checkTime=async(region:ReturnType<typeof guest.locator>,at:string)=>{
      const time=region.getByText(/^Checked:/).locator('time');
      await expect(time).toHaveCount(1);
      await expect(time).toHaveAttribute('datetime',at);
      await expect(time).toHaveAttribute('title',at);
     };
     const guestStartup=['session','enrollment','context?purpose=reset'].map(route=>
       guest.waitForResponse(data.origin+'/auth/local/'+route));
     expect((await guest.goto(data.origin+'/dashboard'))?.status()).toBe(200);
     for(const response of await Promise.all(guestStartup)){expect(response.status()).toBe(401);}
     await choose('Use an invitation').press('Enter');
     await field('Invitation code').fill(await invitation.innerText());
     await button('Clear invitation proof').press('Enter');
     await expect(invitation).toHaveCount(0);
     const previewAt=await observeCheckedAt('invitations/preview','POST','Preview invitation');
     const review=guest.getByRole('region',{name:'Invitation review'});
     await expect(review).toContainText('Read permitted knowledge');
     await expect(review).not.toContainText('Add evidence');
     await expect(review).toContainText('Context: Household');
     await checkTime(review,previewAt);
     const login='fixturereader',password=globalThis.crypto.randomUUID();
     await field('Your name').fill(recipient);
     await field('Login name').fill(login);
     await field('Passphrase').fill(password);
     await field('Confirm passphrase').fill(password);
     await review.getByRole('checkbox',{name:/I reviewed these exact capabilities/}).check();
     const enrolledAt=await observeCheckedAt('enrollment','GET','Create account and accept invitation');
     const waiting=guest.getByRole('region',{name:'Pending enrollment'});
     await expect(waiting).toContainText('Waiting for Owner to confirm');
     await expect(waiting).toContainText('Context: Household');
     await checkTime(waiting,enrolledAt);
     await guest.reload();
     await expect(waiting).toBeVisible();
     await button('Refresh invitation status').press('Enter');
     await page.getByRole('checkbox',{name:/I confirm Fixture reader is the intended person/}).check();
     await button('Confirm this person').press('Enter');
     await expect(page.getByText('Invitation confirmed. The person can now sign in.',{exact:true})).toBeVisible();
     await choose('Check confirmation').press('Enter');
     await expect(waiting).toHaveCount(0);
     await field('Login name').fill(login);
     await field('Passphrase').fill(password);
     await choose('Sign in').press('Enter');
     await expect(choose('Generate recovery kit')).toBeEnabled();
     await expect(choose('Enroll bounded device')).toHaveCount(0);
     await choose('Generate recovery kit').press('Enter');
     await expect(guest.locator('ol code')).toHaveCount(8);
     const sessionAt=await observeCheckedAt('session','GET','I saved my recovery codes');
     await expect(guest.getByRole('heading',{level:1,name:'Home'})).toBeVisible();
     await expect(guest.locator('ol code')).toHaveCount(0);
     const menu=choose('Menu · Home');
     await expect(menu).toHaveAttribute('aria-expanded','false');
     await menu.press('Enter');
     await expect(menu).toHaveAttribute('aria-expanded','true');
     await expect(choose('Home')).toBeFocused();
     await choose('Settings').press('Enter');
     await expect(choose('Menu · Settings')).toHaveAttribute('aria-expanded','false');
     const available=guest.getByRole('heading',{name:'Available workspaces',exact:true}).locator('..');
     await expect(available).toContainText('Context: Household');
     await expect(available).toContainText('Read permitted knowledge');
     const listed=available.locator(':scope > ul > li');
     await expect(listed).toHaveCount(2);
     for(const row of await listed.all()){await checkTime(row,sessionAt);}
     const inventory=guest.getByRole('region',{name:'Bounded devices'});
     await expect(inventory).toContainText('Device list unverified');
     await expect(choose('Enroll bounded device')).toBeDisabled();
     await choose('Refresh device list').press('Enter');
     await expect(inventory).toContainText('no enrolled devices');
     await expect(inventory).toContainText('0 of 8 account slots used');
     await expect(inventory.getByRole('article')).toHaveCount(0);
     await expect(inventory).not.toContainText(/Fixture app|Until revoked|1 of 25/);
     const workspaces=field('Device workspace');
     await workspaces.selectOption(data.choice.split('/')[1]!);
     await expect(inventory.getByRole('checkbox',{name:'Include memory capture'})).toBeDisabled();
     await expect(choose('Enroll bounded device')).toBeDisabled();
     expect(await guest.locator('html').evaluate(el=>el.scrollWidth)).toBeLessThanOrEqual(390);
     await choose('Sign out').press('Enter');
     await expect(choose('Sign in')).toBeVisible();
     await expect(inventory).toHaveCount(0);
    }finally{await guestContext.close();}

    await button('Sign out').press('Enter');
    await expect(button('Sign in')).toBeVisible();
    await expect(apps).toHaveCount(0);
    expect(errors).toBe(0);
   }finally{await page.goto('about:blank');}
  });
}
