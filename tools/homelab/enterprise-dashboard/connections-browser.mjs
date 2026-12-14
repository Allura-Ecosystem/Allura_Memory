// Synthetic native responses for edge cases. The native empty case runs
// separately against the disposable 052 identity service.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

export async function checkConnections({page,origin,studio,garden,manager,key,heading,visit,
  setScopes,reload,button,picker,focused,fits,picture,hold,width}){
  await page.unroute(origin+'/auth/local/workspace/decision');
  const selected={...studio,display:{...studio.display,tenantLabel:'North'},capabilities:['memory:read','memory:capture']};
  const other={...garden,display:{...garden.display,tenantLabel:'South'},label:studio.label};
  const subject=[selected,other,manager];
  const read=['memory:read'],both=[...read,'memory:capture'];
  const time=ms=>new Date(Date.now()+ms).toISOString();
  const row=(label,{groupId,workspaceId}=selected)=>({
    machineId:randomUUID(),label,generation:1,groupId,workspaceId,status:'current',
    expiresAt:time(86400000),ceiling:both,credentialCeiling:both,grants:[],
  });
  const direct=row('Studio assistant');
  const shared={...row('Research tools',other),generation:2,grants:[{groupId:selected.groupId,
    workspaceId:selected.workspaceId,ceiling:read,approvedSearch:true}]};
  const expired={...row('Archive reader'),status:'expired',expiresAt:time(-86400000),ceiling:[]};
  const revoked={...row('Former contractor'),status:'revoked',ceiling:[]};
  const hidden=row('Other workspace only',other);
  const scoped=[direct,shared,expired,revoked,hidden,row('Same ID other group',{...selected,groupId:other.groupId})];
  const path=origin+'/auth/local/machines';
  let rows=scoped,action='',delay,requests=0;
  const writes=[];
  await page.route(path+'**',async route=>{
    const request=route.request();
    if(request.url()!==path||request.method()!=='GET'||request.postData()){
      writes.push(request.method());return route.abort();
    }
    requests++;
    const machines=rows,mode=action,wait=delay;
    delay=undefined;
    if(wait){await wait.promise;}
    if(mode==='offline'){return route.abort('failed');}
    if(mode==='denied'){return route.fulfill({status:403,json:{outcome:'denied'}});}
    if(mode==='unavailable'){return route.fulfill({status:503,json:{outcome:'unavailable'}});}
    return route.fulfill({json:{contract:'allura-local-machine-v1',history:'all-unrevoked-and-eight-recent-revoked',machines}});
  });
  const section=page.getByRole('region',{name:'Workspace registrations'});
  const list=section.getByRole('list',{name:'Registrations'});
  const refresh=button('Refresh registrations');
  const retry=button('Retry');
  const clear=async()=>{
    assert.equal(await list.count(),0);
    assert.equal(await section.locator('time').count(),0);
    assert.equal(await page.getByText(direct.label,{exact:true}).count(),0);
  };
  const visible=async()=>{
    await section.getByText(direct.label,{exact:true}).waitFor();
    assert.equal(await list.getByRole('listitem').count(),4);
    assert.equal(await section.locator('time').count(),4);
    const content=await section.innerText();
    for(const value of [hidden.label,'Same ID other group',other.groupId,other.workspaceId,selected.groupId,
      selected.workspaceId,...scoped.map(r=>r.machineId),'Generation','slots','machineSecret']){
      assert.ok(!content.includes(value));
    }
    const item=label=>list.getByRole('listitem').filter({hasText:label}).innerText();
    const first=await item(direct.label),second=await item(shared.label);
    assert.match(first,/Enrollment workspace/);assert.match(first,/Read memories · Save for review if policy allows/);
    assert.doesNotMatch(first,/Search approved/);assert.match(first,/Approved search status unknown/);
    assert.match(second,/Additional workspace grant/);assert.match(second,/Read memories · Search approved memories/);
    assert.doesNotMatch(second,/Save for review/);
    assert.match(await item(expired.label),/Expired/);assert.match(await item(revoked.label),/Revoked/);
    for(const {label} of [expired,revoked]){assert.doesNotMatch(await item(label),/Read memories|Save for review|Granted|Approved search/);}
  };
  const switchTo=async target=>{await picker.selectOption(key(target));await heading('Home').waitFor();};
  setScopes(subject);
  await page.evaluate(()=>sessionStorage.clear());
  await reload();
  await visit('Connections');
  assert.equal(requests,0);await clear();
  await switchTo(manager);await visit('Connections');await page.getByText(/do not have read access/).waitFor();
  assert.equal(requests,0);await clear();
  await switchTo(selected);await visit('Connections');await visible();
  await fits('registration list');await picture('connections');
  const recovery=button('Open account settings');
  await refresh.focus();await page.keyboard.press('Tab');await focused(recovery);
  await page.keyboard.press('Enter');await heading('Settings').waitFor();
  await button('Refresh device list').waitFor();
  await page.goBack();await heading('Connections').waitFor();await visible();
  rows=[row('Unbroken'+'W'.repeat(72))];await refresh.click();
  await section.getByText(rows[0].label).waitFor();await fits('long registration');
  rows=[{...shared,grants:[{...shared.grants[0],approvedSearch:false}]},{...hidden,label:'Other\u202emachine'}];
  await refresh.click();await section.getByText(shared.label).waitFor();
  assert.doesNotMatch(await section.innerText(),/Search approved|machine|Save for review/);
  rows=[{...direct,ceiling:[]}];await refresh.click();
  await section.getByText('No current access').waitFor();
  assert.doesNotMatch(await section.innerText(),/Read memories|Save for review/);
  rows=[];await refresh.click();await section.getByText(/No registrations available to you here/).waitFor();
  for(const error of ['offline','unavailable']){
    action=error;await refresh.click();
    await section.getByText(/couldn’t verify registrations/).waitFor();await clear();
    assert.equal(await picker.inputValue(),key(selected));
    action='';rows=scoped;await retry.click();await visible();
  }
  const malformed=[[direct,direct],[{...direct,machineSecret:'synthetic secret'}],
    [{...direct,credentialCeiling:read}],[{...shared,grants:shared.grants.concat(shared.grants)}],
    [{...direct,label:direct.machineId}],[{...shared,generation:1}],
    [{...direct,label:'Look up '+other.workspaceId}],[{...direct,label:hidden.machineId.toUpperCase()}],
    [{...direct,label:'Chosen\u202emachine'}],[{...revoked,ceiling:both}],[{...direct,machineId:'invalid'}]];
  for(const bad of malformed){
    rows=bad;await refresh.click();
    await section.getByText(/couldn’t verify registrations/).waitFor();await clear();
    assert.equal(await page.getByText(/synthetic secret/).count(),0);
    rows=scoped;await retry.click();await visible();
  }
  rows=[direct,{...hidden,expiresAt:time(6000)}];await refresh.click();
  await section.getByText(direct.label).waitFor();
  await page.clock.fastForward(7000);
  assert.equal(await list.getByRole('listitem').count(),1);
  await page.clock.setSystemTime(new Date(Date.now()+500));
  for(const ceiling of [read,[]]){
    rows=[{...direct,ceiling,expiresAt:time(6000)}];await refresh.click();
    await section.getByText(ceiling.length?'Granted':'No current access',{exact:true}).waitFor();
    await section.getByText(/Expires/).waitFor();
    await page.clock.fastForward(7000);
    await section.getByText(/out of date/).waitFor();await clear();
    await page.clock.setSystemTime(new Date(Date.now()+500));
    rows=scoped;await retry.click();await visible();
  }
  await page.clock.fastForward(60_001);
  await section.getByText(/out of date/).waitFor();await clear();
  await page.clock.setSystemTime(new Date(Date.now()+500));
  await retry.click();await visible();
  await page.evaluate(()=>{
    Object.defineProperty(document,'hidden',{value:true,configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.hidden;
  });
  await section.getByText(/out of date/).waitFor();await clear();
  const latch=hold();delay=latch;
  const began=page.waitForRequest(path);
  await retry.click();await began;await clear();
  assert.equal(await refresh.isDisabled(),true);
  await switchTo(other);await visit('Connections');
  await section.getByText(hidden.label).waitFor();
  assert.doesNotMatch(await section.innerText(),/Save for review|Search approved|Studio assistant/);
  const ended=page.waitForResponse(path);latch.release();await (await ended).finished();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await picker.inputValue(),key(other));
  assert.doesNotMatch(await section.innerText(),/Save for review|Search approved|Studio assistant/);
  action='denied';await refresh.click();await button('Recheck access').waitFor();await clear();
  const reads=requests;
  action='';await button('Recheck access').click();await heading('Home').waitFor();
  assert.equal(await picker.inputValue(),'');assert.equal(requests,reads);
  await switchTo(selected);await visit('Connections');await visible();
  const pending=hold();delay=pending;
  const started=page.waitForRequest(path);await refresh.click();await started;
  setScopes([other,manager]);pending.release();
  await button('Recheck access').waitFor();await clear();
  assert.deepEqual(writes,[]);
  console.log('PASS',width,'registration permissions, recovery, expiry, late switch, invalid responses and loss of access');
}
