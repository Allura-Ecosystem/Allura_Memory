// Synthetic Playwright route. Never imported by the dashboard.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createDecisionStore} from './resume.ts';

export async function checkResume({page,origin,token,installation,studio,garden,blocked,manager,
  setScopes,reload,button,picker,focused,fits,picture,hold,width}){
  const session=randomUUID();
  await page.context().addCookies([{url:origin,name:'fixture',value:session,httpOnly:true,secure:true,sameSite:'Strict'}]);
  const grant={groupId:studio.groupId,workspaceId:studio.workspaceId,installationId:installation.installationId,
    principal:'principal',account:'account',owner:'account',device:'browser',kind:'human',rights:['capture','read'],
    policy:{revision:1,requested:'Auto',enabled:true,rule:'december-business'},coverage:'complete',accountRevision:1};
  const source={title:'Freight agreement',decision:'Ship freight by rail.',why:'Lower transport costs.',
    change:'Replaced road delivery.',owner:'Alex',next:'Confirm the departure date.',content:'Full source.\n'+'x'.repeat(1500)+'\nEnd of evidence.',
    state:'available',readers:['account','peer'],author:'account',assessment:{classification:'routine',verified:true,score:0.91},folderEnabled:true};
  const peer=randomUUID();
  const reviewed={...source,decision:'Use the coastal route.',why:'The mountain pass is closed.',title:'Route update'};
  const newer={...source,decision:'Inspect freight twice.',title:'Inspection schedule'};
  const twin={...newer,content:'Second inspection record.'};
  const solo={...source,decision:'Use reusable containers.',title:'Packaging policy',why:'Less waste.'};
  const spacedId='rail  order-'+'a'.repeat(70);
  const rail={...source,decision:'Use the evening train.',title:'New rail order'};
  const links=[];
  const store=createDecisionStore({
    links:()=>links,
    resolve:proof=>proof===session?grant:proof===peer?{...grant,principal:'reviewer',account:'peer',rights:['read','approve']}:undefined,
    source:(_,ref)=>ref.sourceId===spacedId?rail:ref.sourceId==='twin'?twin:ref.sourceId==='packaging'?solo:ref.sourceId==='inspection'?newer:ref.sourceId==='memo'?(ref.version===1?source:ref.version===2?reviewed:undefined):undefined,
  });
  let status='',delay,reads=0;
  const scope={groupId:studio.groupId,workspaceId:studio.workspaceId};
  await page.route(origin+'/auth/local/workspace/decision',async route=>{
    const req=route.request(),headers=await req.allHeaders();
    reads++;
    if(req.method()!=='POST'||headers.origin!==origin||headers['x-allura-csrf']!==token||headers.cookie!=='fixture='+session){
      return route.fulfill({status:401});
    }
    const body=req.postDataJSON();
    const pending=delay;
    delay=undefined;
    if(pending){await pending.promise;}
    if(status==='unavailable'){return route.fulfill({status:404});}
    if(status==='expired'){return route.fulfill({status:401});}
    if(status==='abort'){return route.abort('failed');}
    if(status==='offline'){return route.fulfill({status:503});}
    try{
      const result=store.read(session,body);
      if(status==='mismatch'){result.groupId= garden.groupId;}
      if(status==='stale'){result.requestId=randomUUID();}
      if(status==='held'){result.item.state='pending';}
      if(status==='long'){result.item.title='A'.repeat(400);}
      return route.fulfill({json:result});
    }catch(error){
      return route.fulfill({status:error.message==='stale'?409:403});
    }
  });
  const decision=page.getByText(source.decision,{exact:true});
  const queue=page.locator('.ux-actions').getByRole('button',{name:/^Check review queue/});
  async function quietHome(){
    assert.equal(await queue.count(),0,'Home should not prompt for routine review');
    assert.equal(await page.locator('#workspace-links button').filter({hasText:/^Review$/}).count(),1);
  }
  const absent=async()=>{
    assert.equal(await decision.count(),0);
    assert.equal(await page.getByText(/End of evidence/).count(),0);
    assert.equal(await page.getByText(source.title,{exact:true}).count(),0);
  };
  setScopes([blocked,studio,garden,manager]);
  await page.evaluate(()=>sessionStorage.clear());
  await reload();
  await page.getByText('Choose a workspace',{exact:true}).filter({visible:true}).first().waitFor();
  await picker.selectOption(manager.groupId+'/'+manager.workspaceId);
  await page.getByText(/You can manage this workspace/).waitFor();
  assert.equal(reads,0);
  await picker.selectOption(studio.groupId+'/'+studio.workspaceId);
  await page.getByText('No approved decisions available to you.').waitFor();
  await quietHome();
  const receipt=store.capture(session,scope,{operationKey:'first',sourceId:'memo',version:1});
  await reload();
  await decision.waitFor();
  await page.getByText('Not recorded',{exact:true}).waitFor();
  await page.getByText(/Requested Auto · Effective Auto/).waitFor();
  await quietHome();
  await page.getByText(/Lower transport costs/).waitFor();
  await page.getByText(/Version 1 · Decided/).waitFor();
  assert.equal(await page.locator('.ux-resume time').count(),2);
  await fits('resume');await picture('resume');
  await page.getByText(/Automated decision · Receipt/).click();
  assert.equal(await page.locator('.ux-resume details code').isVisible(),true);
  await page.getByText(new RegExp(receipt.receiptId)).waitFor();
  const open=button('Open source');
  const inspection=store.capture(session,scope,{operationKey:'second',sourceId:'inspection',version:1});
  status='offline';
  await open.focus();
  await page.keyboard.press('Enter');
  await page.getByText(/reach this workspace/).waitFor();
  status='';
  await page.locator('.ux-resume').getByRole('button',{name:'Retry',exact:true}).click();
  const evidence=page.getByRole('heading',{name:'Source evidence'});
  await evidence.waitFor();await focused(evidence);
  await page.getByText(/Selected decision/).waitFor();
  await quietHome();
  await decision.waitFor();
  await page.getByText(/End of evidence/).waitFor();
  await fits('full evidence');
  await page.keyboard.press('Escape');
  await open.waitFor();await focused(open);
  assert.equal(await evidence.count(),0);
  await page.getByText(/Latest decision/).waitFor();
  await page.getByText(newer.decision,{exact:true}).waitFor();
  const from={sourceId:'memo',version:1,receiptId:receipt.receiptId};
  const to={sourceId:'inspection',version:1,receiptId:inspection.receiptId};
  links.push({...scope,installationId:installation.installationId,from,to});
  store.capture(session,scope,{operationKey:'third',sourceId:'packaging',version:1});
  const cards=page.getByRole('region',{name:'Approved decisions',exact:true});
  const graph=page.getByRole('region',{name:'Decision relationships',exact:true});
  const freight=cards.getByRole('article').filter({hasText:source.decision});
  async function checkReceipt(article,approval,sourceId,version,actions){
    const actor=approval.actor.kind==='policy'?'Automated decision':'Independent human review';
    const row=article.locator('.ux-verified');
    assert.equal(await row.isVisible(),true,'Approval details must be visible before opening Receipt');
    const metadata=await row.innerText();
    assert.ok(metadata.includes(actor),'Missing '+actor+' for '+sourceId);
    assert.equal(metadata.includes(approval.actor.kind==='policy'?'Independent human review':'Automated decision'),false);
    assert.ok(metadata.includes('Version '+version+' · Decided'));
    assert.equal(await row.locator('time').getAttribute('datetime'),approval.at);
    const details=article.locator('details');
    const summary=details.locator('summary');
    assert.deepEqual(await article.locator('.ux-card-actions button,summary').allTextContents(),[...actions,'Receipt']);
    assert.equal(await details.getAttribute('open'),null);
    assert.equal(await details.locator('code').isVisible(),false);
    const requests=[];
    const record=request=>requests.push(new URL(request.url()).pathname);
    page.on('request',record);
    try{
      await summary.press('Enter');await focused(summary);
      assert.equal(await details.locator('code').isVisible(),true);
      assert.equal(await details.locator('code').textContent(),approval.receiptId);
      assert.equal(await details.locator('p').isVisible(),true,'Receipt source and policy must be visible');
      assert.equal(await details.locator('p').innerText(),'Source '+sourceId+' · Policy revision '+approval.policyRevision);
      await fits('open receipt');
      await summary.press('Space');
      assert.equal(await details.getAttribute('open'),null);
      assert.deepEqual(requests,[],'Receipt disclosure should use only the selected decision');
    }finally{page.off('request',record);}
  }
  const cardActions=['Open source','View in graph'];
  const beforeOverview=reads;
  await button('Browse knowledge').focus();await page.keyboard.press('Enter');
  await freight.waitFor();
  assert.equal(await cards.getByRole('article').count(),3);
  assert.equal(reads,beforeOverview+1);
  await focused(cards.getByRole('heading',{name:newer.decision}));
  const savedSearch=page.getByRole('searchbox',{name:'Find a note'});
  if(width===390){
    const layout=await savedSearch.evaluate(input=>{
      const box=input.getBoundingClientRect(),modes=document.querySelector('.lm-modes').getBoundingClientRect();
      return box.top>=modes.bottom&&box.width>=150;
    });
    assert.equal(layout,true,'the complete saved-note search must fit on its own line');
  }
  await cards.getByText(/Version 1 · Decided/).first().waitFor();
  await page.getByRole('heading',{name:'Saved notes and history'}).waitFor();
  assert.equal(await cards.getByText(/End of evidence/).count(),0);
  await fits('approved decision cards');await picture('decision-cards');
  await checkReceipt(freight,receipt,'memo',1,cardActions);
  status='offline';
  await freight.getByRole('button',{name:'Open source'}).focus();await page.keyboard.press('Enter');
  await cards.getByText(/reach this workspace/).waitFor();
  status='';
  await cards.getByRole('button',{name:'Retry decisions'}).click();
  await cards.getByText(/End of evidence/).waitFor();
  await checkReceipt(freight,receipt,'memo',1,['Close source']);
  await page.keyboard.press('Escape');
  await freight.waitFor();await focused(freight.getByRole('heading'));
  const show=freight.getByRole('button',{name:'View in graph'});
  await show.focus();await page.keyboard.press('Enter');
  const root=graph.getByRole('heading',{name:source.decision});
  await root.waitFor();await focused(root);
  const outgoing=graph.getByRole('listitem').filter({hasText:'Links to'});
  const incoming=graph.getByRole('listitem').filter({hasText:'Linked from'});
  const neighbor=outgoing.getByRole('button',{name:newer.title,exact:true});
  await neighbor.waitFor();
  assert.equal(await graph.getByRole('listitem').count(),1);
  await fits('decision graph');await picture('decision-graph');
  await checkReceipt(graph.getByRole('article'),receipt,'memo',1,['Open source']);
  await neighbor.focus();await page.keyboard.press('Enter');
  await graph.getByRole('heading',{name:newer.decision}).waitFor();
  await incoming.getByRole('button',{name:source.title,exact:true}).waitFor();
  assert.equal(await outgoing.count(),0);
  await graph.getByRole('combobox').selectOption({label:solo.title+' · '+solo.decision});
  await graph.getByText('No recorded relationships available to you.').waitFor();
  assert.equal(await graph.getByRole('listitem').count(),0);
  await graph.getByRole('combobox').selectOption({label:source.title+' · '+source.decision});
  await root.waitFor();
  // A failed read retries the selected endpoint, even if another decision
  // becomes the newest. Do not silently substitute a different approval.
  status='offline';await neighbor.click();
  await graph.getByText(/reach this workspace/).waitFor();
  status='';await graph.getByRole('button',{name:'Retry decisions'}).click();
  await incoming.getByRole('button',{name:source.title,exact:true}).waitFor();
  await graph.getByRole('heading',{name:newer.decision}).waitFor();
  const duplicate=store.capture(session,scope,{operationKey:'twin',sourceId:'twin',version:1});
  links.push({...scope,installationId:installation.installationId,from,
    to:{sourceId:'twin',version:1,receiptId:duplicate.receiptId}});
  await incoming.getByRole('button',{name:source.title,exact:true}).click();
  await graph.getByRole('heading',{name:'Decision 4 · '+source.decision,exact:true}).waitFor();
  const options=await graph.getByRole('combobox').locator('option').allTextContents();
  assert.equal(options.length,4);
  assert.equal(new Set(options).size,4);
  for(const position of [1,3]){
    const label='Decision '+position+' · '+newer.title;
    assert.equal(options[position-1],label+' · '+newer.decision);
    await outgoing.getByRole('button',{name:label,exact:true}).waitFor();
  }
  await outgoing.getByRole('button',{name:'Decision 1 · '+newer.title,exact:true}).click();
  const duplicateHeading=graph.getByRole('heading',{name:'Decision 1 · '+newer.decision,exact:true});
  await duplicateHeading.waitFor();await focused(duplicateHeading);
  await checkReceipt(graph.getByRole('article'),duplicate,'twin',1,['Open source']);
  await graph.getByRole('button',{name:'Open source'}).click();
  await graph.getByText(twin.content,{exact:true}).waitFor();
  await checkReceipt(graph.getByRole('article'),duplicate,'twin',1,['Close source']);
  await graph.getByRole('heading',{name:newer.decision,exact:true}).waitFor();
  twin.state='withdrawn';
  await graph.getByRole('button',{name:'Close source'}).click();
  await graph.getByText(/no longer in this result/).waitFor();
  await graph.getByRole('button',{name:'Show available decisions'}).click();
  await graph.getByRole('combobox').selectOption({label:source.title+' · '+source.decision});
  await root.waitFor();
  status='offline';await neighbor.click();await graph.getByText(/reach this workspace/).waitFor();
  newer.state='withdrawn';
  status='';await graph.getByRole('button',{name:'Retry decisions'}).click();
  await graph.getByText(/no longer in this result/).waitFor();
  assert.equal(await graph.getByText(newer.title,{exact:true}).count(),0);
  await page.goBack();await freight.waitFor();await focused(freight.getByRole('heading'));
  const serialized=await page.evaluate(()=>JSON.stringify([history.state,location.href,localStorage,sessionStorage]));
  for(const value of ['memo',receipt.receiptId,source.decision,source.content]){assert.ok(!serialized.includes(value));}
  grant.coverage='partial';
  await show.click();await graph.getByText(/partial result/).waitFor();
  assert.equal(await graph.getByText(/No recorded/).count(),0);
  grant.coverage='complete';
  status='offline';
  await page.goBack();await cards.getByText(/reach this workspace/).waitFor();await absent();
  const delayedRetry=hold();delay=delayedRetry;
  const waiting=page.waitForRequest(origin+'/auth/local/workspace/decision');
  status='';await cards.getByRole('button',{name:'Retry decisions'}).click();await waiting;
  await savedSearch.focus();await savedSearch.fill('Studio');
  delayedRetry.release();
  await freight.waitFor();await focused(savedSearch);
  const empty=route=>route.fulfill({json:{items:[],more:false}});
  await page.route(origin+'/auth/local/pending/search**',empty,{times:1});
  await page.route(origin+'/auth/local/workspace/history**',empty,{times:1});
  await show.click();
  await page.getByText('No saved notes or imported history are visible to you here.').waitFor();
  await graph.getByRole('button',{name:'Open source'}).click();
  await graph.getByText(/End of evidence/).waitFor();
  await page.route(origin+'/auth/local/pending/search**',route=>route.fulfill({status:403,json:{outcome:'denied'}}),{times:1});
  const notes=page.getByRole('searchbox',{name:'Search workspace memories'});
  await notes.fill('test denial');await notes.press('Enter');
  await page.getByText('Choose a workspace',{exact:true}).filter({visible:true}).first().waitFor();
  assert.equal(await picker.inputValue(),'');await absent();
  await picker.selectOption(studio.groupId+'/'+studio.workspaceId);
  await page.getByRole('heading',{name:solo.decision,exact:true}).waitFor();
  await button('Browse knowledge').click();await freight.waitFor();
  const blockedOverview=hold();delay=blockedOverview;
  const pendingOverview=page.waitForRequest(origin+'/auth/local/workspace/decision');
  await show.click();await pendingOverview;
  await picker.selectOption(garden.groupId+'/'+garden.workspaceId);
  await page.getByText(/Access could not be verified/).waitFor();
  blockedOverview.release();
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  await absent();
  await picker.selectOption(studio.groupId+'/'+studio.workspaceId);
  solo.state='withdrawn';
  await reload();await decision.waitFor();
  console.log('PASS',width,'Cards, exact evidence, directed graph, Back, partial results, withdrawal, delay and focus');
  assert.ok(!(await page.url()).includes('memo'));
  assert.ok(!JSON.stringify(await page.evaluate(()=>history.state)).includes('memo'));
  grant.coverage='partial';
  status='long';await reload();
  await page.getByText('Some decisions could not be verified.',{exact:true}).waitFor();
  await decision.waitFor();await fits('long source');
  grant.coverage='complete';
  for(const [event,text] of [['mismatch',/verify this workspace/],['stale',/verify a current decision/],
    ['held',/verify a current decision/],['offline',/reach this workspace/]]){
    status=event;await reload();
    await page.getByText(text).waitFor();await absent();
    await quietHome();
    status='';await button('Retry').focus();await page.keyboard.press('Enter');
    await decision.waitFor();
  }
  const hide=()=>page.evaluate(()=>{
    Object.defineProperty(document,'hidden',{value:true,configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.hidden;
  });
  status='abort';await reload();
  const offline=page.getByText(/reach this workspace/);
  await offline.waitFor();
  await hide();
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  assert.ok(await offline.isVisible());await absent();
  status='unavailable';await reload();
  const unavailable=page.getByText(/Decision lookup is unavailable/);
  await unavailable.waitFor();
  await hide();
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  assert.ok(await unavailable.isVisible());
  status='';await reload();await decision.waitFor();
  await hide();
  await page.getByText(/verify a current decision/).waitFor();await absent();
  await button('Retry').click();await decision.waitFor();
  source.state='withdrawn';
  await open.click();await page.getByText(/verify a current decision/).waitFor();await absent();
  source.state='available';
  await button('Retry').click();await decision.waitFor();
  await evidence.waitFor();
  await page.getByText(/End of evidence/).waitFor();
  await button('Close source').click();await open.waitFor();
  grant.rights=[];
  await open.click();await page.getByText(/Access could not be verified/).waitFor();await absent();
  await quietHome();
  const recover=async()=>{
    const before=reads;
    const session=page.waitForResponse(origin+'/auth/local/session');
    await button('Recheck access').click();await session;
    await page.getByText('Choose a workspace',{exact:true}).filter({visible:true}).first().waitFor();
    assert.equal(await picker.inputValue(),'');
    assert.equal(reads,before);
    await picker.selectOption(studio.groupId+'/'+studio.workspaceId);
  };
  grant.rights=['read'];
  status='expired';await recover();
  await button('Recheck access').waitFor();await absent();
  status='';await recover();await decision.waitFor();
  const latch=hold();delay=latch;
  const started=page.waitForRequest(origin+'/auth/local/workspace/decision');
  await open.click();await started;
  await quietHome();
  await picker.selectOption(garden.groupId+'/'+garden.workspaceId);
  await page.getByText(/Access could not be verified/).waitFor();
  latch.release();
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  await absent();
  await picker.selectOption(studio.groupId+'/'+studio.workspaceId);
  await decision.waitFor();
  grant.rights=['read','capture','submit'];
  const correction={sourceId:'memo',version:2};
  store.capture(session,scope,{...correction,operationKey:'correction'});
  store.submit(session,scope,{...correction,operationKey:'submit'});
  await reload();
  await decision.waitFor();
  const second=page.getByText(reviewed.decision,{exact:true});
  assert.equal(await second.count(),0);
  grant.policy={revision:7,requested:'SOC 2',enabled:true,rule:null};
  await reload();
  await page.getByText('No approved decisions available to you.').waitFor();
  await queue.waitFor();
  await absent();
  assert.equal(await second.count(),0);
  const independent=store.approve(peer,scope,{...correction,operationKey:'approve'});
  assert.equal(independent.policyRevision,7);
  await reload();
  await second.waitFor();
  await page.getByText(/Version 2 · Decided/).waitFor();
  await page.getByText(/Independent human review · Receipt/).waitFor();
  await page.getByText(/Requested SOC 2 · Effective SOC 2/).waitFor();
  await queue.waitFor();
  assert.equal(await decision.count(),0);
  const reviewedCard=cards.getByRole('article').filter({hasText:reviewed.decision});
  await button('Browse knowledge').click();await reviewedCard.waitFor();
  await checkReceipt(reviewedCard,independent,'memo',2,cardActions);
  await reviewedCard.getByRole('button',{name:'Open source'}).click();
  await reviewedCard.getByText(/End of evidence/).waitFor();
  await checkReceipt(reviewedCard,independent,'memo',2,['Close source']);
  await reviewedCard.getByRole('button',{name:'Close source'}).click();
  await reviewedCard.getByRole('button',{name:'View in graph'}).click();
  const reviewedGraph=graph.getByRole('article').filter({hasText:reviewed.decision});
  await reviewedGraph.waitFor();
  await checkReceipt(reviewedGraph,independent,'memo',2,['Open source']);
  await reviewedGraph.getByRole('button',{name:'Open source'}).click();
  await reviewedGraph.getByText(/End of evidence/).waitFor();
  await checkReceipt(reviewedGraph,independent,'memo',2,['Close source']);
  await page.goBack();await reviewedCard.waitFor();
  await page.goBack();await second.waitFor();await open.waitFor();
  // A policy change does not relabel the earlier independent decision.
  grant.policy={revision:8,requested:'Auto',enabled:true,rule:'december-business'};
  const automatic=store.capture(session,scope,{operationKey:'rail',sourceId:spacedId,version:1});
  assert.equal(automatic.policyRevision,8);
  await reload();
  await page.getByText(/Requested Auto · Effective Auto/).waitFor();
  await quietHome();
  const homeReceipt=page.locator('.ux-resume details');
  await homeReceipt.getByText('Automated decision · Receipt',{exact:true}).press('Enter');
  assert.equal(await homeReceipt.locator('code').isVisible(),true);
  const rendered=await homeReceipt.locator('code').innerText();
  await fits('Home receipt');
  await button('Browse knowledge').click();await reviewedCard.waitFor();
  const automaticCard=cards.getByRole('article').filter({hasText:rail.decision});
  await checkReceipt(reviewedCard,independent,'memo',2,cardActions);
  await checkReceipt(automaticCard,automatic,spacedId,1,cardActions);
  assert.equal(rendered,'Receipt '+automatic.receiptId+'\nSource '+spacedId+'\nPolicy revision 8');
  await reviewedCard.getByRole('button',{name:'View in graph'}).click();await reviewedGraph.waitFor();
  await checkReceipt(reviewedGraph,independent,'memo',2,['Open source']);
  await graph.getByRole('combobox').selectOption({label:rail.title+' · '+rail.decision});
  const automaticGraph=graph.getByRole('article').filter({hasText:rail.decision});
  await automaticGraph.waitFor();
  await checkReceipt(automaticGraph,automatic,spacedId,1,['Open source']);
  await automaticGraph.getByRole('button',{name:'Open source'}).click();
  await automaticGraph.getByText(/End of evidence/).waitFor();
  await checkReceipt(automaticGraph,automatic,spacedId,1,['Close source']);
  grant.policy={revision:9,requested:'SOC 2',enabled:true,rule:null};
  await page.goBack();await reviewedCard.waitFor();
  await page.goBack();await second.waitFor();await open.waitFor();
  await page.getByText(/Requested SOC 2 · Effective SOC 2/).waitFor();
  await page.clock.install({time:new Date(Date.now()+500)});
  await open.press('Enter');
  const staleDecision=page.locator('.ux-resume').getByRole('status').filter({hasText:/verify a current decision/});
  for(const preserve of [false,true]){
    await evidence.waitFor();await focused(evidence);
    const signOut=button('Sign out');
    if(preserve){await signOut.focus();await focused(signOut);}
    const beforeExpiry=reads;
    await page.clock.fastForward(60_001);
    await staleDecision.waitFor();
    await absent();assert.equal(await second.count(),0);
    assert.equal(await evidence.count(),0);
    await focused(preserve?signOut:staleDecision);
    assert.equal(reads,beforeExpiry);
    await page.clock.setSystemTime(new Date(Date.now()+500));
    await button('Retry').press('Enter');await second.waitFor();
  }
  await evidence.waitFor();
  await page.getByText(/Version 2 · Decided/).waitFor();
  await button('Close source').click();await open.waitFor();
  const logoutLatch=hold();delay=logoutLatch;
  const opening=page.waitForRequest(origin+'/auth/local/workspace/decision');
  await open.click();await opening;
  const slowLogout=hold();
  await page.route(origin+'/auth/local/logout',async route=>{
    await slowLogout.promise;
    return route.fallback();
  },{times:1});
  await button('Sign out').click();
  await page.getByText('Signing out…').waitFor();
  logoutLatch.release();
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  await absent();
  assert.equal(await second.count(),0);
  slowLogout.release();
  await button('Sign in').waitFor();
  await absent();
  console.log('PASS',width,'signed-in decision, source, focus, states, no-read, revocation, switch and sign-out');
}
