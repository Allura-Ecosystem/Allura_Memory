// Run through the pinned wrapper from the prepared foundation directory.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';

const {chromium}=createRequire(resolve('package.json'))('@playwright/test');
const [bundle,output]=process.argv.slice(2);
const origin='https://workspace.invalid';
const server=await readFile('src/dashboard-server.ts','utf8');
const policy=server.match(/'Content-Security-Policy':"([^"]+)"/)?.[1];
assert.ok(policy?.includes("style-src 'self'"),'Expected the pinned dashboard policy');
const contract='allura-local-identity-v1',displayContract='allura-local-display-v1';
const installation={installationId:randomUUID(),installationLabel:'Studio laptop',location:'laptop',profileDigest:'b'.repeat(64)};
const profile={contract,origin,mode:'identity-only',installationLabel:installation.installationLabel,
  location:'laptop',displayContract,captureContract:'allura-consumer-v2',workspaceSearch:true,
  workspaceAccess:true,workspaceReview:true,workspaceHistory:true,agentProfiles:true};
function workspace(label,capabilities){
  return {groupId:'allura-'+label.toLowerCase(),workspaceId:randomUUID(),label,kind:'business',capabilities,
    policyVersion:'explicit-v2',features:{identity:true,memory:false,review:false,sharing:false,devices:false},
    display:{...installation,format:displayContract,tenantKind:'organization',tenantLabel:label,tenantRevision:1}};
}
const studio=workspace('Studio',['memory:read','review:read','review:approve','workspace:grants:manage']);
const garden=workspace('Garden',['memory:read']);
const blocked=workspace('Archive',['memory:capture']);
const key=item=>item.groupId+'/'+item.workspaceId;
const browser=await chromium.launch({headless:true});
async function scenario(width){
  const page=await browser.newPage({viewport:{width,height:900},reducedMotion:'reduce'});
  page.setDefaultTimeout(5000);
  const errors=[],requests=[];
  const token=randomBytes(32).toString('base64url');
  const id=randomUUID(),proposal=randomUUID();
  let scopes=[blocked,studio],delay,gardenDelay,slowInvite,slowDevices,loginName='tester',mode=profile;
  let logouts=0,submissions=0,sessionReads=0,missing=false,denial='',denyLate=false;
  const second=randomUUID(),imported=randomUUID();
  const denialResponse={status:403,json:{outcome:'denied'}};
  const notFound={status:404,json:{outcome:'not_found'}};
  const eventId=randomUUID(),principal=randomUUID(),receiptId=randomUUID();
  function pendingNote(item,noteId){
    return {
      pending:{id:noteId,version:1,currentVersion:1,state:'pending'},
      source:{eventId,summary:noteId===second?'Captured evidence:\nAnother note\nDifferent synthetic evidence.':'Captured evidence:\nPlan\nRead this synthetic note.'},
      captureReceipt:JSON.stringify({accepted_at:new Date().toISOString(),digest:'0'.repeat(64),
        digest_version:'capture-v1',version:'capture-v1',event_id:eventId,receipt_id:receiptId,
        group_id:item.groupId,workspace_id:item.workspaceId,principal_id:principal,
        indexing:'pending',persistence:'succeeded',promotion:'not_requested',proposal:'not_generated'}),
    };
  }
  let invitations=0,statusReads=0;
  const invitationId=randomUUID(),proposalFormat='allura-invitation-proposal-v2';
  function hold(){
    const latch=Promise.withResolvers();
    const timeout=setTimeout(()=>{errors.push('held request timed out');latch.resolve();},5000);
    return {promise:latch.promise,release:()=>{clearTimeout(timeout);latch.resolve();}};
  }
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname;
    if(url.origin!==origin){errors.push('external request');return route.abort();}
    if(path==='/dashboard'){return route.fulfill({headers:{'Content-Security-Policy':policy},contentType:'text/html',body:
      '<!doctype html><html lang="en"><head><title>Workspace</title><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/assets/app.css"></head><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>'});}
    if(/^\/assets\/[a-zA-Z0-9_.-]+$/.test(path)){
      return route.fulfill({path:join(bundle,path.slice(8))});
    }
    const json=value=>route.fulfill({json:value});
    if(path==='/auth/local/workspace/decision'){
      const {groupId,workspaceId}=req.postDataJSON();
      if(!scopes.some(s=>s.groupId===groupId&&s.workspaceId===workspaceId&&s.capabilities.includes('memory:read'))){
        errors.push('unexpected Home scope');
      }
      return route.fulfill({status:404});
    }
    if(path==='/auth/local/profile'){return json(mode);}
    if(path==='/auth/local/session'){sessionReads++;return json({contract,state:'ready',self:{displayName:'Alex Morgan',loginName},
      installation,checkedAt:new Date().toISOString(),displayContract,accountRevision:1,scopes,csrfToken:token,
      idleExpiresAt:new Date(Date.now()+600000).toISOString(),absoluteExpiresAt:new Date(Date.now()+3600000).toISOString()});}
    if(['/auth/local/enrollment','/auth/local/context'].includes(path)){
      return route.fulfill({status:401,json:{outcome:'unauthorized'}});
    }
    if(path==='/auth/local/logout'){
      logouts++;
      if(req.method()!=='POST'||req.headers()['x-allura-csrf']!==token){errors.push('logout transport');}
      return route.fulfill({status:204});
    }
    if(path==='/auth/local/invitations'){
      invitations++;
      if(slowInvite){await slowInvite.promise;slowInvite=undefined;}
      const data=req.postDataJSON();
      if(data.workspaceId!==studio.workspaceId||req.headers()['x-allura-csrf']!==token){errors.push('invitation scope');}
      return json({invitationId,invitationProof:'synthetic proof'});
    }
    if(path==='/auth/local/invitations/'+invitationId){
      statusReads++;
      return json({contract,displayContract,display:studio.display,proposalFormat,invitationId,
        checkedAt:new Date().toISOString(),inviterDisplayName:'Alex Morgan',revision:1,state:'issued',
        proposal:{display:studio.display,proposalFormat,intendedRecipientLabel:'Test reader',scopeLabel:studio.label,
        revision:1,digest:'a'.repeat(64),capabilities:['memory:read'],capabilityLabels:['Read permitted knowledge']}});
    }
    if(path==='/auth/local/machines'){
      if(slowDevices){await slowDevices.promise;slowDevices=undefined;}
      return json({contract:'allura-local-machine-v1',history:'all-unrevoked-and-eight-recent-revoked',machines:[]});}
    const target=url.searchParams.get('group_id')+'/'+url.searchParams.get('workspace_id');
    requests.push([path,target]);
    const item=scopes.find(s=>key(s)===target);
    if(item?.capabilities.includes('workspace:grants:manage')&&
        ['/auth/local/workspace/agent-profiles','/auth/local/workspace/members'].includes(path)){
      return json({items:[],more:false});
    }
    if(!item||!item.capabilities.includes('memory:read')){errors.push('unexpected scope');return route.abort();}
    if(path==='/auth/local/pending/search'){
      if(item===studio&&delay){
        await delay.promise;delay=undefined;
        if(denyLate){denyLate=false;return route.fulfill(denialResponse);}
      }
      if(denial==='saved'){scopes=[blocked];return route.fulfill(denialResponse);}
      if(item===garden&&gardenDelay){await gardenDelay.promise;gardenDelay=undefined;}
      const alternate=url.searchParams.get('q')==='different';
      return json({items:[{id:alternate?second:id,state:'pending',excerpt:item.label+(alternate?' alternate notes':' planning notes')}],more:false});
    }
    if(path==='/auth/local/pending/'+id||path==='/auth/local/pending/'+second){
      if(missing){return route.fulfill(notFound);}
      return json(pendingNote(item,path.split('/').at(-1)));
    }
    if(path==='/auth/local/workspace/review/submit'&&item.capabilities.includes('proposal:write')){
      const payload=req.postDataJSON();
      if(req.method()!=='POST'||payload.proposalId!==id||payload.version!==1||req.headers()['x-allura-csrf']!==token){
        errors.push('submission transport');
      }
      submissions++;
      return json({outcome:'submitted',version:1,receiptId});
    }
    if(path==='/auth/local/pending/relationships'){return json({nodes:[{id:url.searchParams.get('root'),title:item.label+' plan',state:'pending'}],edges:[],limited:false});}
    if(path==='/auth/local/workspace/review/queue'&&item.capabilities.includes('review:read')){
      return json({items:[{id:proposal,title:'Proposed change',version:1}],recentDecisions:[]});
    }
    if(path==='/auth/local/workspace/review/inspect'&&item.capabilities.includes('review:read')){
      return json({id:proposal,version:1,state:'pending',eventId:randomUUID(),content:'Synthetic evidence',summary:'Synthetic summary'});
    }
    if(path==='/auth/local/workspace/history'&&mode.workspaceHistory){
      if(denial==='imported'){return route.fulfill(denialResponse);}
      if(url.searchParams.has('item')){
        return json({id:imported,sourceKey:['a','b','source','d','e'],content:'Historical fixture detail',
          more:false,createdAt:null,originalActor:null,originalUser:null});
      }
      return json({items:[{id:imported,excerpt:'Past fixture'}],more:false});
    }
    errors.push('unexpected '+path);
    return route.abort();
  });
  const button=name=>page.getByRole('button',{name,exact:true});
  const heading=name=>page.getByRole('heading',{level:1,name,exact:true});
  const picker=page.getByRole('combobox',{name:'Workspace',exact:true});
  const nav=page.getByRole('navigation',{name:'Workspace navigation'});
  const menu=page.getByRole('button',{name:/^Menu ·/});
  const focused=async element=>assert.ok(await element.evaluate(el=>el===document.activeElement&&getComputedStyle(el).outlineStyle!=='none'));
  const fits=async label=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),label+' overflow at '+width);
  async function visit(section){
    await button('Allura Home').focus();
    await page.keyboard.press('Tab');
    if(width<=960){await focused(menu);await page.keyboard.press('Enter');}
    const destination=nav.getByRole('button',{name:section,exact:true});
    if(width<=960){await menu.focus();await page.keyboard.press('Tab');}
    for(let i=0;i<7&&!await destination.evaluate(el=>el===document.activeElement);i++){
      await page.keyboard.press('Tab');
    }
    await focused(destination);
    await page.keyboard.press('Enter');
    await heading(section).waitFor();
    await focused(heading(section));
    assert.equal(await page.locator('#workspace-links [aria-current=page]').textContent(),section);
    if(width<=960){assert.equal(await menu.getAttribute('aria-expanded'),'false');assert.equal(await menu.innerText(),'Menu · '+section);}
    await fits(section);
  }
  async function picture(name){
    await page.screenshot({path:join(output,width+'-'+name+'.png'),fullPage:true});
  }
  async function reload(){
    await page.reload();await heading('Home').waitFor();await button('Sign out').waitFor();
  }
  try{
    const dashboard=await page.goto(origin+'/dashboard');
    assert.equal(dashboard.headers()['content-security-policy'],policy);
    await heading('Home').waitFor();
    await page.getByText('Alex Morgan',{exact:true}).waitFor();
    assert.equal(await picker.inputValue(),key(studio));
    assert.equal(await page.locator('.ux-brand img').evaluate(img=>img.naturalWidth>0),true);
    assert.equal(requests.length,0);
    assert.equal(await page.evaluate(()=>document.adoptedStyleSheets.length),1);
    assert.equal(await page.locator('.ux-shell').evaluate(el=>getComputedStyle(el).display),width>960?'grid':'block');
    await fits('home');await picture('home');
    if(width<=960){
      await menu.focus();await page.keyboard.press('Enter');
      await focused(nav.locator('[aria-current]'));await picture('menu');
      await page.keyboard.press('Escape');
      await page.waitForFunction(()=>document.activeElement?.matches('.ux-menu'));
      await focused(menu);
      await page.keyboard.press('Enter');await picker.focus();await page.keyboard.press('Escape');
      assert.equal(await picker.evaluate(el=>el===document.activeElement),true);
      await page.setViewportSize({width:1024,height:900});
      await page.waitForFunction(()=>document.querySelector('.ux-menu').getAttribute('aria-expanded')==='false');
      await page.setViewportSize({width,height:900});
    }
    await page.evaluate(()=>{
      window.sectionFocus=[];
      document.addEventListener('focusin',event=>{
        if(event.target.matches('main > h1')){window.sectionFocus.push(event.target.textContent);}
      });
    });
    for(const [action,destination] of [['Browse knowledge','Knowledge'],['Explore graph','Graph'],
      ['Check review queue','Review'],['Account settings','Settings']]){
      await page.getByRole('button',{name:new RegExp('^'+action)}).click();
      await heading(destination).waitFor();
      assert.equal(await page.locator('#workspace-links [aria-current=page]').textContent(),destination);
      assert.deepEqual(await page.evaluate(()=>window.sectionFocus.splice(0)),[destination]);
      await button('Allura Home').click();await heading('Home').waitFor();
      assert.deepEqual(await page.evaluate(()=>window.sectionFocus.splice(0)),['Home']);
    }
    await visit('Knowledge');
    await page.getByText('Studio planning notes').waitFor();
    const search=page.getByRole('searchbox',{name:'Find a note'});
    if(width<=960){
      await menu.click();await search.fill('continue typing');
      await page.setViewportSize({width:1024,height:900});
      await page.waitForFunction(()=>document.querySelector('.ux-menu').getAttribute('aria-expanded')==='false');
      assert.ok(await search.evaluate(el=>el===document.activeElement));
      await page.setViewportSize({width,height:900});
    }
    await search.fill('planning');
    await button('Search').click();
    await page.getByText('Studio planning notes').waitFor();
    const modes=page.getByRole('group',{name:'Memory view'});
    await modes.getByRole('button',{name:'Graph'}).click();
    await page.getByRole('region',{name:'Memory graph'}).waitFor();
    await modes.getByRole('button',{name:'Cards'}).click();
    assert.equal(await search.inputValue(),'planning');
    await page.getByText('Studio planning notes').waitFor();
    await picture('knowledge');
    await page.getByText('Studio planning notes').click();
    await page.getByText('Read this synthetic note.',{exact:true}).waitFor();
    assert.equal(await button('Open review queue').count(),0);
    assert.equal(await button('Submit for review').count(),0);
    const selected=await page.evaluate(()=>history.state);
    assert.deepEqual(Object.keys(selected).sort(),['localMemoryEntry','workspacePage']);
    assert.ok(!JSON.stringify(selected).includes(id)&&!JSON.stringify(selected).includes('planning'));
    await visit('Graph');
    await page.getByRole('group',{name:'Knowledge graph of workspace memories'}).waitFor();
    await button('Play motion').waitFor();
    assert.equal(await page.locator('.wk-switch').isVisible(),false);
    assert.equal(await page.locator('.wk-head h1').isVisible(),false);
    await fits('graph');await picture('graph');
    await page.goBack();await heading('Knowledge').waitFor();
    await page.getByText('Read this synthetic note.',{exact:true}).waitFor();
    assert.equal(await search.inputValue(),'planning');
    assert.deepEqual(await page.evaluate(()=>history.state),selected);
    assert.equal(requests.filter(([path])=>path==='/auth/local/pending/'+id).length,2);
    const noteText=page.getByText('Read this synthetic note.',{exact:true});
    const opener=page.locator('[data-note="'+id+'"]');
    async function restored(){
      await noteText.waitFor({state:'detached'});
      await opener.waitFor();
      await page.waitForFunction(value=>document.activeElement?.dataset.note===value,id);
      assert.equal(await search.inputValue(),'planning');
    }
    await page.goBack();await restored();
    await page.goForward();await noteText.waitFor();
    await button('Close note').click();await restored();
    await page.goForward();await noteText.waitFor();
    await page.goForward();await heading('Graph').waitFor();
    if(width===1440){
      await visit('Knowledge');await search.fill('different');await button('Search').click();
      await page.getByText('Studio alternate notes').click();
      const alternate=page.getByText('Different synthetic evidence.',{exact:true});
      await alternate.waitFor();
      const reads=()=>requests.filter(([path])=>path==='/auth/local/pending/'+id).length;
      const before=reads();
      // Skip Graph, Knowledge, and the query entry to the previous visit's selection.
      await page.evaluate(()=>history.go(-4));await noteText.waitFor();
      assert.equal(await search.inputValue(),'planning');
      assert.equal(reads(),before+1);
      assert.deepEqual(await page.evaluate(()=>history.state),selected);
      await page.evaluate(()=>history.go(4));await alternate.waitFor();
      assert.equal(await search.inputValue(),'different');
      missing=true;
      await page.evaluate(()=>history.go(-4));await button('Retry').waitFor();
      const failed=reads();
      await button('Retry').click();await opener.waitFor();
      assert.equal(await search.inputValue(),'planning');
      assert.equal(reads(),failed);
      missing=false;
      console.log('PASS distinct Knowledge visits revalidate, missing note Retry retains search');
    }
    console.log('PASS',width,'Home actions, focus, nested Back, Forward and Close');
    await visit('Review');
    await button('Open review queue').click();await button('Proposed change').click();
    await page.getByText('Synthetic evidence').waitFor();await button('Approve note').waitFor();
    await fits('review');await picture('review');
    await visit('Apps');await page.getByText(/Workspace apps are unavailable/).waitFor();
    await visit('Connections');await button('Open account settings').click();
    await heading('Settings').waitFor();await button('Generate recovery kit').waitFor();
    await button('Refresh device list').click();await page.getByText(/no enrolled devices/i).waitFor();
    await fits('devices');await picture('settings');
    if(width===1440){
      await page.getByLabel('Proposal ID').fill(id);
      await button('Inspect proposal').click();
      const inspection=page.getByRole('article',{name:'Capture inspection'});
      await inspection.waitFor();await button('Refresh current access').click();
      await inspection.waitFor({state:'detached'});
    }
    await button('Policies and roles').click();await page.getByLabel('Intended recipient').waitFor();
    await button('Issue invitation for these capabilities').waitFor();
    await fits('membership');
    await page.getByLabel('Intended recipient').fill('Test reader');
    await button('Issue invitation for these capabilities').click();
    await page.getByText('Choose at least one permission to issue this invitation.').waitFor();
    assert.equal(invitations,0);
    await page.getByRole('checkbox',{name:'Read permitted knowledge'}).check();
    slowInvite=hold();
    const issueRequest=page.waitForRequest('**/auth/local/invitations');
    await button('Issue invitation for these capabilities').click();await issueRequest;
    await page.goBack();
    await heading('Settings').waitFor();
    slowInvite.release();
    await page.getByText('Current status: issued').waitFor();
    const proof=page.getByText('synthetic proof',{exact:true});
    await proof.waitFor();
    await page.waitForFunction(()=>!document.querySelector('.ux-bar select').disabled);
    await heading('Settings').waitFor();
    await proof.waitFor();
    await page.goBack();await heading('Connections').waitFor();
    assert.equal(await proof.count(),0);
    await page.goForward();await heading('Settings').waitFor();
    await button('Policies and roles').click();
    assert.equal(await proof.count(),0);
    await button('Account').click();
    await visit('Home');await visit('Settings');
    await button('Policies and roles').click();
    assert.equal(await proof.count(),0);
    const previousReads=statusReads;
    await button('Refresh invitation status').click();
    await page.getByText('Current status: issued').waitFor();
    await button('Confirm this person').waitFor();await button('Revoke invitation').waitFor();
    assert.ok(statusReads>previousReads);
    assert.equal(invitations,1);
    assert.equal(await page.getByText('synthetic proof').count(),0);
    await button('Agent profiles').click();await page.getByRole('region',{name:'Agent profiles'}).waitFor();
    await fits('profiles');
    await visit('Home');await visit('Settings');
    const prior=await page.evaluate(()=>history.state.workspacePage);
    await page.getByRole('link',{name:'Skip to content'}).focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(()=>history.state.workspacePage),prior);
    await focused(page.getByRole('main'));
    assert.ok(await page.getByRole('main').evaluate(el=>parseInt(getComputedStyle(el).outlineOffset)<0));
    await heading('Settings').waitFor();
    const archive=page.getByText('Archive',{exact:true}).first().locator('..');
    await archive.getByText('Context: Archive').waitFor();
    await archive.locator('time').waitFor();
    await archive.getByText('Add evidence').waitFor();
    assert.equal(await picker.count(),1);
    await button('Review invitation for this account').click();
    await button('Preview invitation').waitFor();
    slowDevices=hold();
    const deviceRequest=page.waitForRequest('**/auth/local/machines');
    await button('Refresh device list').click();await deviceRequest;
    await page.goBack();await heading('Settings').waitFor();
    slowDevices.release();
    await heading('Home').waitFor();
    console.log('PASS',width,'saved map, same-scope invitation, scope details, skip and deferred Back');
    console.log('PASS',width,'all destinations, keyboard, history, role controls, devices, recovery and invitation paths');

    scopes=[studio,garden];requests.length=0;
    await reload();
    assert.equal(await picker.inputValue(),'');
    await visit('Knowledge');await page.getByText(/Choose a workspace to open/).waitFor();
    assert.equal(requests.length,0);
    await picker.selectOption(key(studio));await heading('Home').waitFor();
    delay=hold();
    const started=page.waitForRequest('**/auth/local/pending/search?*');
    await visit('Knowledge');
    await started;
    await picker.selectOption(key(garden));await heading('Home').waitFor();
    assert.equal(await page.getByText('Studio',{exact:true}).filter({visible:true}).count(),0);
    assert.equal(await page.getByRole('button',{name:/Check review queue/}).count(),0);
    const pending=page.waitForResponse(r=>r.url().includes('/pending/search?')&&r.url().includes(studio.workspaceId));
    gardenDelay=hold();
    const gardenRequest=page.waitForRequest(r=>r.url().includes('/pending/search?')&&r.url().includes(garden.workspaceId));
    await visit('Knowledge');await gardenRequest;
    delay.release();await (await pending).finished();
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    assert.equal(await page.getByText('Studio planning notes').count(),0);
    await page.getByText('Loading notes…').waitFor();
    gardenDelay.release();await page.getByText('Garden planning notes').waitFor();
    assert.equal(await page.getByText('Studio planning notes').count(),0);
    assert.equal(requests.filter(([path,target])=>path.endsWith('/relationships')&&target===key(studio)).length,0);
    if(width===1440){
      await picker.selectOption(key(studio));await heading('Home').waitFor();
      const reads=sessionReads;
      denyLate=true;delay=hold();
      const late=page.waitForResponse(r=>r.url().includes('/pending/search?')&&r.url().includes(studio.workspaceId));
      const oldRead=page.waitForRequest(r=>r.url().includes('/pending/search?')&&r.url().includes(studio.workspaceId));
      await visit('Knowledge');await oldRead;
      await picker.selectOption(key(garden));await heading('Home').waitFor();
      await visit('Knowledge');await page.getByText('Garden planning notes').waitFor();
      delay.release();await (await late).finished();
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
      assert.equal(sessionReads,reads);
      assert.equal(await picker.inputValue(),key(garden));
      await page.getByText('Garden planning notes').waitFor();
    }
    await visit('Review');await page.getByText(/queue is unavailable/).waitFor();
    assert.equal(await button('Open review queue').count(),0);
    await visit('Settings');
    assert.equal(await button('Agent profiles').count(),0);
    await button('Policies and roles').click();
    assert.equal(await button('Issue invitation for these capabilities').count(),0);
    await reload();
    await page.waitForFunction(value=>document.querySelector('.ux-bar select')?.value===value,key(garden));
    loginName='other';requests.length=0;await reload();
    await visit('Knowledge');assert.equal(await picker.inputValue(),'');assert.equal(requests.length,0);
    scopes=[studio,{...garden,label:'Studio'}];await reload();
    assert.deepEqual(await picker.locator('option').allTextContents(),['Choose a workspace','Studio · Studio','Studio · Garden']);
    const manager=workspace('Office',['workspace:grants:manage']);
    scopes.push({...workspace('Other',['memory:read']),label:'Studio · Garden'},
      manager,{...workspace('Store',['memory:read']),label:'Office (management only)'});
    await reload();
    const optionMap=()=>picker.evaluate(el=>Object.fromEntries(Array.from(el.options,o=>[o.value,o.textContent])));
    const labels=await optionMap();
    assert.equal(new Set(Object.values(labels)).size,scopes.length+1);
    assert.ok(!Object.values(labels).includes('Studio · Garden'));
    assert.ok(!Object.values(labels).includes('Office (management only)'));
    scopes.reverse();await reload();
    assert.deepEqual(await optionMap(),labels);
    scopes=[blocked];await reload();
    await page.getByText(/no workspace with read access/).waitFor();
    assert.equal(await picker.isDisabled(),true);
    await visit('Settings');await button('Generate recovery kit').waitFor();
    assert.equal(requests.length,0);
    await button('Sign out').click();await button('Sign in').waitFor();
    assert.equal(logouts,1);
    assert.equal(await nav.count(),0);
    await button('Recover access').click();await page.getByLabel('Recovery code',{exact:true}).waitFor();
    await button('Set up Allura').click();await page.getByLabel('Setup code',{exact:true}).waitFor();
    await fits('setup');
    if(width===1440){
      requests.length=0;scopes=[manager];await reload();
      await picker.selectOption(key(manager));await heading('Home').waitFor();
      await visit('Knowledge');await page.getByText(/do not have read access/).waitFor();
      await visit('Settings');await button('Policies and roles').click();
      await button('Refresh member list').waitFor();
      assert.equal(await button('Issue invitation for these capabilities').count(),0);
      await button('Agent profiles').click();await page.getByText('No agents are enrolled in this workspace.').waitFor();
      assert.deepEqual(requests.map(([path])=>path),['/auth/local/workspace/members','/auth/local/workspace/agent-profiles']);

      mode={...profile,workspaceAccess:undefined,workspaceHistory:undefined,workspaceReview:undefined,agentProfiles:undefined};
      scopes=[studio];await reload();
      await visit('Settings');await button('Policies and roles').click();
      await page.getByText('Your access in Studio').waitFor();
      assert.equal(await button('Issue invitation for these capabilities').count(),0);
      scopes=[{...studio,kind:'home'}];await reload();
      await visit('Settings');await button('Policies and roles').click();
      await button('Issue invitation for these capabilities').waitFor();
      assert.equal(invitations,1);
      mode=profile;
      for(const failedPanel of ['saved','imported']){
        scopes=[studio];await reload();
        await visit('Knowledge');await opener.waitFor();
        await button('Imported memories').click();
        await button('Past fixture').click();await page.getByText('Historical fixture detail').waitFor();
        await opener.click();await noteText.waitFor();
        const reads=sessionReads;
        // Keep the same readable grant on the second pass. No prior search,
        // content or action should return from the old visit's history.
        const previousRequests=requests.length;
        denial=failedPanel;
        if(failedPanel==='saved'){await search.fill('test denial');await button('Search').click();}
        else{await button('Back to results').click();}
        await heading('Home').waitFor();
        denial='';
        assert.equal(sessionReads,reads+1);
        assert.equal(await noteText.count(),0);
        assert.equal(await page.getByText('Historical fixture detail').count(),0);
        assert.equal(await button('Back to results').count(),0);
        assert.equal(await button('Close note').count(),0);
        if(failedPanel==='saved'){assert.equal(await picker.isDisabled(),true);}
        await page.goBack();await heading('Home').waitFor();
        assert.equal(requests.length,previousRequests+1);
      }
      console.log('PASS denial clears saved and imported panels, stale denial discarded, invitation capabilities respected');

      scopes=[workspace('Observer',['memory:read','review:read'])];await reload();
      await visit('Review');await button('Open review queue').click();await button('Proposed change').click();
      await page.getByText('Synthetic evidence').waitFor();
      assert.equal(await button('Approve note').count(),0);
      assert.equal(await page.getByLabel('Reason for approval').count(),0);

      scopes=[workspace('Contributor',['memory:read','proposal:write','review:read'])];
      mode={...profile,workspaceHistory:undefined};
      await reload();await visit('Graph');await page.getByRole('region',{name:'Memory graph'}).waitFor();
      assert.equal(await modes.getByRole('button',{name:'Graph'}).getAttribute('aria-pressed'),'true');
      await visit('Knowledge');await page.getByText('Contributor planning notes').click();
      assert.equal(await button('Open review queue').count(),0);
      await button('Submit for review').click();await button('Confirm decision').click();
      await page.getByText('Submitted for independent review.').waitFor();
      assert.equal(submissions,1);
      await visit('Review');await button('Open review queue').waitFor();
      console.log('PASS manager-only, reviewer without approval, contributor submission, no-history graph and refreshed inspection');
    }
    if(process.argv.includes('--resume')){
      mode=profile;
      const {checkResume}=await import('./resume-browser.mjs');
      await checkResume({page,origin,token,installation,studio,garden,blocked,manager,
        setScopes:value=>{scopes=value;},reload,button,picker,focused,fits,picture,hold,width});
      mode={...profile,workspaceGrants:true};
      const {checkConnections}=await import('./connections-browser.mjs');
      await checkConnections({page,origin,studio,garden,manager,key,heading,visit,
        setScopes:value=>{scopes=value;},reload,button,picker,focused,fits,picture,hold,width});
      await page.unroute(origin+'/auth/local/machines**');
      const {checkBuzz}=await import('./buzz-browser.mjs');
      await checkBuzz({page,origin,token,installation,studio,garden,key,heading,visit,
        setScopes:value=>{scopes=value;},reload,button,picker,focused,fits,picture,hold,width});
    }
    scopes=[{...studio,kind:'home'}];
    mode={contract,origin,mode:'identity-only',installationLabel:'Studio laptop',location:'laptop',displayContract};
    await page.reload();
    await heading('Your account and workspaces').waitFor();await button('Refresh current access').waitFor();
    assert.equal(await page.locator('.ux-shell').count(),0);
    assert.equal(await page.evaluate(()=>document.adoptedStyleSheets.length),0);
    await page.locator('.shell').waitFor();
    await button('Issue invitation for these capabilities').waitFor();
    console.log('PASS',width,'pilot CSP, profile-scoped styles and original fallback shell');
    assert.deepEqual(errors,[]);
    console.log('PASS',width,'unresolved/empty scopes, delayed read, read-only restrictions, preferences, sign-out and account-only profile');
  }catch(error){
    console.error('Failed at',width,'px',errors);
    await picture('failure');
    throw error;
  }finally{await page.close();}
}
try{for(const width of [1440,820,390]){await scenario(width);}}
finally{await browser.close();}
