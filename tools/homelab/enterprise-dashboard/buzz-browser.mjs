import assert from 'node:assert/strict';
import {buzzFixture} from './buzz-fixture.ts';
import {buzzPath} from './buzz.ts';

export async function checkBuzz({page,origin,token,installation,studio,garden,key,heading,visit,
  setScopes,reload,button,picker,focused,fits,picture,hold,width}){
  const fixture=buzzFixture(origin,token);
  const {operator,client,handle,cookie,audit}=fixture;
  const {owner,mapping}=operator;
  const scope={installationId:installation.installationId,groupId:studio.groupId,workspaceId:studio.workspaceId};
  Object.assign(owner,scope);Object.assign(mapping,scope);
  await page.context().addCookies([{url:origin,name:'fixture',value:cookie.slice('fixture='.length),
    httpOnly:true,secure:true,sameSite:'Strict'}]);
  const endpoint=origin+buzzPath;
  const reads=[];
  let outage=false,replyFault;
  await page.route(endpoint,async route=>{
    const req=route.request();
    const headers=await req.allHeaders();
    const body=req.postData();
    // Chromium route interception precedes the wire headers. Reconstruct
    // only after checking the actual initiating document and request.
    if(new URL(req.frame().url()).origin!==origin||headers.origin!==origin||req.method()!=='POST'||!body){
      return route.fulfill({status:403});
    }
    headers['sec-fetch-site']??='same-origin';
    headers['content-length']??=String(Buffer.byteLength(body));
    const data=JSON.parse(body);
    reads.push(data.action);
    if(outage){return route.fulfill({status:503});}
    const response=await handle(new Request(req.url(),{method:req.method(),headers,body}));
    if(replyFault&&data.action===replyFault.action){
      const fault=replyFault;
      replyFault=undefined;
      assert.equal(response.status,200);
      if(fault.latch){
        fault.reached.resolve();
        await fault.latch.promise;
      }
      if(fault.mode==='offline'){return route.abort('failed');}
      if(fault.mode==='malformed'){return route.fulfill({status:200,body:'{'});}
      const result=await response.json();
      if(fault.mode==='expired'){result.checkedAt=new Date(Date.now()-90_000).toISOString();}
      if(fault.mode==='mismatch'){result.workspaceId=garden.workspaceId;}
      return route.fulfill({json:result});
    }
    return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
  });
  setScopes([studio,garden]);
  await page.evaluate(()=>sessionStorage.clear());
  await reload();
  await picker.selectOption(key(studio));
  await heading('Home').waitFor();
  await visit('Apps');
  const app=page.getByRole('region',{name:'Buzz'});
  const off=app.getByText('Off',{exact:true}),on=app.getByText('On',{exact:true});
  const launch=button('Open Buzz'),enable=button('Enable Buzz'),disable=button('Disable Buzz');
  const check=button('Check Buzz status');
  const absent=async()=>{
    assert.equal(await launch.count(),0);
    assert.equal(await app.locator('a').count(),0);
    const rendered=await app.innerText();
    const history=await page.evaluate(()=>JSON.stringify(window.history.state));
    for(const value of [owner.viewer,owner.sessionId,owner.principal,owner.csrf,mapping.community,
      'Studio planning notes',studio.workspaceId,studio.groupId]){
      assert.ok(!rendered.includes(value)&&!history.includes(value)&&!page.url().includes(value));
    }
    assert.equal(page.url(),origin+'/dashboard');
  };
  await off.waitFor();await absent();
  assert.equal(client.calls,0);
  await fits('Buzz off');await picture('buzz-off');
  await visit('Knowledge');await page.getByText('Studio planning notes').waitFor();
  await visit('Graph');await visit('Review');await visit('Connections');
  await page.getByText(/No registrations available to you here/).waitFor();
  await visit('Settings');await button('Refresh device list').waitFor();
  await visit('Home');assert.deepEqual(reads,['read']);assert.equal(client.calls,0);
  await visit('Apps');await off.waitFor();
  await enable.focus();await page.keyboard.press('Enter');
  const confirm=button('Confirm enable');
  await confirm.waitFor();await focused(confirm);await page.keyboard.press('Escape');
  await enable.waitFor();assert.deepEqual(audit(),[]);
  await enable.click();await confirm.click();
  await on.waitFor();await launch.waitFor();
  assert.equal(audit().length,1);assert.equal(client.calls,0);
  await reload();await visit('Apps');await on.waitFor();
  assert.equal(await picker.inputValue(),key(studio));
  owner.manageBuzz=false;
  await check.click();await on.waitFor();
  assert.equal(await disable.count(),0);
  await focused(app.getByRole('status'));await page.keyboard.press('Tab');await focused(launch);
  await page.keyboard.press('Enter');
  await app.getByText(/Buzz opened in the verified community/).waitFor();
  assert.equal(client.opened,1);
  assert.equal(await picker.inputValue(),key(studio));
  await fits('Buzz on');await picture('buzz-on');
  const deny=async()=>{
    await launch.click();await app.getByText(/Buzz couldn’t verify this launch/).waitFor();await absent();
    assert.equal(client.opened,1);
    assert.equal(await button('Recheck access').count(),0);
    assert.equal(await picker.inputValue(),key(studio));
    await check.click();await on.waitFor();
  };
  client.claim.member=false;await deny();
  client.claim.member=true;client.claim.community='not-selected';await deny();
  client.claim.community=mapping.community;
  const uncertain=async()=>{
    await app.getByText(/outcome is unconfirmed/).waitFor();
    await absent();
    assert.equal(await app.getByText(/Buzz opened/).count(),0);
    assert.equal(await picker.inputValue(),key(studio));
  };
  client.failOpen=true;
  await launch.click();await uncertain();
  assert.equal(client.opened,1);
  client.failOpen=false;
  await check.click();await on.waitFor();
  owner.read=false;
  await launch.click();await button('Recheck access').waitFor();await absent();
  owner.read=true;
  await button('Recheck access').click();await heading('Home').waitFor();
  assert.equal(await picker.inputValue(),'');
  await picker.selectOption(key(studio));await visit('Apps');await on.waitFor();
  const delay=hold();client.delay=delay.promise;
  const began=page.waitForRequest(r=>r.url()===endpoint&&r.postDataJSON().action==='prepare');
  await launch.click();await began;
  await picker.selectOption(key(garden));await heading('Home').waitFor();
  const before=reads.length;
  delay.release();client.delay=undefined;
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(reads.length,before);assert.equal(client.opened,1);
  assert.equal(await picker.inputValue(),key(garden));
  await picker.selectOption(key(studio));await visit('Apps');await on.waitFor();
  outage=true;await check.click();
  await app.getByText(/Workspace apps are unavailable/).waitFor();await absent();
  outage=false;operator.available=false;owner.manageBuzz=true;
  await check.click();await app.getByText(/Buzz is unavailable/).waitFor();await absent();
  await disable.click();await button('Confirm disable').click();
  await off.waitFor();await absent();
  assert.equal(await enable.count(),0);
  operator.available=true;
  await check.click();await enable.waitFor();await absent();
  assert.deepEqual(audit().map(change=>change.enabled),[true,false]);
  assert.equal(client.opened,1);
  assert.equal(reads.filter(action=>action==='open').length,2);
  const hide=async mode=>page.evaluate(kind=>{
    if(kind==='pagehide'){window.dispatchEvent(new Event('pagehide'));return;}
    Object.defineProperty(document,'hidden',{value:true,configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.hidden;
  },mode);
  const interrupt=async(action,mode)=>{
    const latch=['hide','pagehide','navigate'].includes(mode)?hold():undefined;
    const reached=Promise.withResolvers();
    replyFault={action,mode,latch,reached};
    if(action==='open'){await launch.click();}
    else{
      await (action==='enable'?enable:disable).click();
      await button('Confirm '+action).click();
    }
    if(latch){
      await Promise.race([reached.promise,latch.promise]);
      if(mode==='navigate'){
        await visit('Knowledge');await page.getByText('Studio planning notes').waitFor();
        const prior=reads.length;
        latch.release();
        if(width===1440){await page.goBack();await heading('Apps').waitFor();}
        else{await visit('Apps');}
        await uncertain();
        assert.equal(reads.length,prior);
        assert.equal(await enable.count()+await disable.count(),0);
      }else{
        await hide(mode);
        latch.release();
      }
    }
    if(mode==='pagehide'){
      await button('Sign in').waitFor();
      await page.getByText(/An action is unconfirmed/).waitFor();
      assert.equal(await app.count(),0);
      assert.equal(await picker.count(),0);
      return;
    }
    await uncertain();
    await hide('hide');await uncertain();
    await check.click();await (action==='disable'?off:on).waitFor();
  };
  await interrupt('enable','hide');
  await interrupt('open','hide');
  assert.equal(client.opened,2);
  await interrupt('open','navigate');
  assert.equal(client.opened,3);
  if(width===1440){
    await interrupt('disable','offline');
    await interrupt('enable','malformed');
    await interrupt('disable','expired');
    await interrupt('enable','mismatch');
  }
  fixture.clock.advance=60_001;
  await disable.click();await button('Confirm disable').click();
  await app.getByText(/out of date/).waitFor();await absent();
  assert.equal(audit().at(-1).enabled,true);
  fixture.clock.advance=0;
  await check.click();await on.waitFor();
  await disable.click();await button('Confirm disable').click();await off.waitFor();
  await enable.click();await confirm.click();await on.waitFor();
  await interrupt('open','pagehide');
  assert.equal(client.opened,4);
  console.log('PASS',width,'optional Buzz off, memory independent, audited choice, verified launch and denials');
}
