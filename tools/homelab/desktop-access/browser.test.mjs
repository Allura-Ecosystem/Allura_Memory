// Run under Node in the prepared 052 foundation folder. All browser requests intercepted.
import {chromium} from '@playwright/test';
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
const contract='allura-local-identity-v1',origin='https://desktop.invalid';
const bundle=process.argv[2];
const browser=await chromium.launch({headless:true});
try {
  for(const width of [1280,390]){
    const page=await browser.newPage({viewport:{width,height:850}});
    page.setDefaultTimeout(6000);
    const csrfToken=randomBytes(32).toString('base64url');
    const changes=[];
    let mapped=false,delay=false,lastReceipt;
    let release,started;
    const latch=new Promise(resolve=>{release=resolve;});
    const seen=new Promise(resolve=>{started=resolve;});
    const secret='allura_mcp_'+randomBytes(32).toString('base64url');
    await page.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url());
      if(url.origin!==origin)return route.abort();
      const p=url.pathname;
      if(p==='/dashboard')return route.fulfill({contentType:'text/html',body:
        '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>'});
      if(['/app.css','/app.js'].includes(p))return route.fulfill({contentType:p.endsWith('css')?'text/css':'application/javascript',body:await readFile(join(bundle,p.slice(1)))});
      if(p==='/auth/local/profile')return route.fulfill({json:{contract,mode:'identity-only',installationLabel:'Demo',location:'laptop',origin}});
      if(p==='/auth/local/session')return route.fulfill({json:{contract,state:'ready',self:{displayName:'Test owner',loginName:'owner'},scopes:[],idleExpiresAt:new Date(Date.now()+900000).toISOString(),absoluteExpiresAt:new Date(Date.now()+3600000).toISOString(),accountRevision:1,csrfToken,desktopAccess:mapped}});
      if(p==='/auth/local/machines/desktop'){
        const {action,client,consent}=req.postDataJSON();
        assert.equal(req.headers()['x-allura-csrf'],csrfToken);
        if(action==='inspect')return route.fulfill({json:{client,state:lastReceipt?'persistent':'expired',revision:'a'.repeat(64),lastReceipt}});
        assert.equal(consent,true);
        changes.push([action,client]);
        lastReceipt=randomUUID();
        if(action==='revoke')return route.fulfill({json:{client,state:'revoked',receipt:lastReceipt}});
        if(delay){started();await latch;}
        return route.fulfill({json:{client,state:'persistent',receipt:lastReceipt,secret}});
      }
      return route.fulfill({status:404,json:{outcome:'not_found'}});
    });
    const button=name=>page.getByRole('button',{name,exact:true});
    const panel=page.getByRole('region',{name:'Desktop access'});
    await page.goto(origin+'/dashboard');
    await button('Sign out').waitFor();
    assert.equal(await panel.count(),0);
    mapped=true;
    await page.reload();
    await panel.waitFor();
    await button('Check access').click();
    await button('Replace credential').click();
    await button('Cancel').click();
    assert.equal(changes.length,0);
    async function replace(){
      await button('Replace credential').click();
      await panel.getByRole('checkbox').check();
      await panel.getByLabel('Confirm your Allura passphrase').fill(randomUUID());
      await button('Confirm replacement').click();
    }
    await replace();
    await panel.locator('code').waitFor();
    assert.equal(await panel.locator('code').innerText(),secret);
    assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await button('Hide credential').click();
    await panel.getByRole('combobox').selectOption('codex');
    await button('Check access').click();
    delay=true;
    await replace();
    await seen;
    // Hiding a tab is different from navigating away. Navigation clears the entire signed-in shell.
    await page.evaluate(()=>{
      Object.defineProperty(document,'hidden',{value:true,configurable:true});
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    release();
    await panel.getByText(/may have completed/).waitFor();
    await button('Check access').click();
    await panel.getByText('Last receipt · '+lastReceipt).waitFor();
    assert.equal(await panel.locator('code').count(),0);
    await button('Revoke access').click();
    await button('Confirm revocation').click();
    assert.equal(changes.length,2);
    await panel.getByRole('checkbox').check();
    await panel.getByLabel('Confirm your Allura passphrase').fill(randomUUID());
    await button('Confirm revocation').click();
    await panel.getByText('Revoked',{exact:true}).waitFor();
    await panel.getByText('Last receipt · '+lastReceipt).waitFor();
    assert.equal(await panel.locator('code').count(),0);
    assert.deepEqual(changes,[['replace','hermes'],['replace','codex'],['revoke','codex']]);
    assert.equal(await page.evaluate(()=>localStorage.length+sessionStorage.length),0);
    await page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
    await panel.waitFor({state:'detached'});
    await page.close();
    console.log('PASS: '+width+'px owner visibility, consent, single reveal, redaction, receipt reconciliation, revocation');
  }
}finally{await browser.close();}
