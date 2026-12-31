import {test,expect} from 'bun:test';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {operatorBrowser} from './dashboard-browser-fixture.ts';
import {capture} from '../src/capture.ts';
import {submitProposal} from '../src/proposals.ts';
import {decideProposal} from '../src/decisions.ts';
test('browser discards late inspector work and keeps evidence requests and rejection unpromoted',async()=>{
 const b=await operatorBrowser(),{f}=b;
 try{
  const event=JSON.parse(await capture(f.app,f.identities.machine,f.scope,{content:'Source needing independent assessment',idempotency_key:randomUUID()})).event_id;
  const proposal=await submitProposal(f.app,f.identities.machine,f.scope,{summary:'Need additional source evidence',assertionKind:'inference',evidenceIds:[event]});
  const verify=async(state:string)=>{expect((await f.owner`SELECT state FROM allura.proposal_state WHERE group_id=${f.scope.groupId} AND id=${proposal.id}::uuid`)[0].state).toBe(state);expect(Number((await f.owner`SELECT count(*) AS n FROM allura.semantic_versions WHERE group_id=${f.scope.groupId}`)[0].n)).toBe(0);return true;};
  let guardedId:string;
  const checks=await b.run(b.data,{needs:()=>verify('needs_evidence'),rejected:()=>verify('rejected'),
   twoReviewers:async()=>{
    await f.owner`UPDATE allura.workspace_grants SET review_approve=true WHERE group_id=${f.scope.groupId} AND workspace_id=${f.scope.workspaceId} AND principal_id=${f.ids.curator}`;
    const reviewers=await f.owner`SELECT principal_id FROM allura.workspace_grants WHERE group_id=${f.scope.groupId} AND workspace_id=${f.scope.workspaceId} AND active AND review_approve`;
    expect(reviewers.map((r:{principal_id:string})=>r.principal_id).sort()).toEqual([f.ids.reviewer,f.ids.curator].sort());
    const eventId=JSON.parse(await capture(f.app,f.identities.machine,f.scope,{content:'Source for principal binding',idempotency_key:randomUUID()})).event_id;
    guardedId=(await submitProposal(f.app,f.identities.machine,f.scope,{summary:'Review under one identity',assertionKind:'observation',evidenceIds:[eventId]})).id;
    return true;
   },
   fillQueue:async()=>{
    // The pending, guarded proposal plus these nineteen fill a single page.
    for(let i=1;i<=19;i++){
     await submitProposal(f.app,f.identities.machine,f.scope,{summary:'Review item '+i,assertionKind:'observation',evidenceIds:[event]});
    }
    return event;
   },
   untouched:async()=>{
    expect((await f.owner`SELECT state FROM allura.proposal_state WHERE group_id=${f.scope.groupId} AND id=${guardedId}`)[0].state).toBe('pending');
    expect(await f.owner`SELECT id FROM allura.decision_receipts WHERE group_id=${f.scope.groupId} AND proposal_id=${guardedId}`).toHaveLength(0);
    return true;
   }
  },async({page,context,expect,data,action})=>{
   await context.addCookies([{name:'CF_Authorization',value:data.tokens.reviewer,url:data.origin,httpOnly:true,secure:true,sameSite:'Strict'}]);await page.goto(data.origin+'/dashboard/curator');await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(data.scope.workspaceId);await page.getByRole('button',{name:'Open workspace',exact:true}).click();
   let release=()=>{},arrived=()=>{},evidenceRequests=0;const hold=new Promise<void>(r=>{release=r;}),reached=new Promise<void>(r=>{arrived=r;});page.on('request',r=>{if(new URL(r.url()).pathname==='/api/review/evidence'){evidenceRequests++;}});
   await page.route('**/api/review/proposal?*',async route=>{const headers=await route.request().allHeaders();const response=await route.fetch({headers:{...headers,Origin:data.origin,'Sec-Fetch-Site':'same-origin'}});expect(response.status()).toBe(200);arrived();await hold;await route.fulfill({response});});await page.getByRole('button',{name:'Need additional source evidence',exact:true}).click();await reached;await page.getByRole('link',{name:'Company Knowledge',exact:true}).click();await expect(page.getByRole('heading',{name:'Company Knowledge',exact:true})).toBeVisible();const late=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/review/proposal');release();await late;await page.waitForTimeout(150);expect(evidenceRequests).toBe(0);expect(await page.getByText('Source needing independent assessment',{exact:true}).count()).toBe(0);await page.unroute('**/api/review/proposal?*');
   await page.getByRole('link',{name:'Review changes',exact:true}).click();await page.getByRole('button',{name:'Need additional source evidence',exact:true}).click();await expect(page.getByText('Source needing independent assessment',{exact:true})).toBeVisible();await page.getByLabel('Decision',{exact:true}).selectOption('request_evidence');await page.getByLabel('Decision reason',{exact:true}).fill('Need a second independent source.');await page.getByRole('button',{name:'Review decision',exact:true}).click();const dialog=page.getByRole('alertdialog');for(let i=0;i<5;i++){await page.keyboard.press('Tab');await expect(dialog.locator(':focus')).toHaveCount(1);}await page.getByRole('button',{name:'Confirm decision',exact:true}).click();await expect(page.getByLabel('Decision outcome',{exact:true})).toContainText('needs_evidence');expect(await action('needs')).toBe(true);
   await page.getByRole('button',{name:'Refresh current view',exact:true}).click();await page.getByRole('button',{name:'Need additional source evidence',exact:true}).click();await page.getByLabel('Decision',{exact:true}).selectOption('reject');await page.getByLabel('Decision reason',{exact:true}).fill('Source does not support this inference.');await page.getByRole('button',{name:'Review decision',exact:true}).click();await page.getByRole('button',{name:'Confirm decision',exact:true}).click();await expect(page.getByLabel('Decision outcome',{exact:true})).toContainText('rejected');expect(await action('rejected')).toBe(true);

   // Both reviewers are eligible. Neither may unknowingly confirm the other's form.
   expect(await action('twoReviewers')).toBe(true);
   const signIn=async(value:string)=>{
    await context.clearCookies();
    await context.addCookies([{name:'CF_Authorization',value,url:data.origin,httpOnly:true,secure:true,sameSite:'Strict'}]);
   };
   const prepare=async()=>{
    await signIn(data.tokens.reviewer);await page.goto(data.origin+'/dashboard/curator');
    await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(data.scope.workspaceId);
    await page.getByRole('button',{name:'Open workspace',exact:true}).click();
    await page.getByRole('button',{name:'Review under one identity',exact:true}).click();
    await page.getByLabel('Decision reason').fill('Reviewed by the original principal.');
    await page.getByRole('button',{name:'Review decision',exact:true}).click();
   };
   const confirm=page.getByRole('button',{name:'Confirm decision',exact:true}),retry=page.getByRole('button',{name:'Retry exact decision',exact:true});
   const decisions:string[]=[];
   page.on('request',r=>{if(new URL(r.url()).pathname==='/api/review/decision'){decisions.push(r.url());}});
   for(const secondAttempt of [false,true]){
    await prepare();
    if(secondAttempt){
     await page.route('**/api/review/decision?*',route=>route.abort('failed'),{times:1});
     await confirm.click();await expect(retry).toBeVisible();
     await page.getByRole('button',{name:'Refresh current view',exact:true}).click();
     await expect(retry).toBeEnabled();
     await page.getByRole('button',{name:'Review under one identity',exact:true}).click();
     await page.getByLabel('Decision reason').fill('This would be a second write.');
     await expect(page.getByRole('button',{name:'Review decision',exact:true})).toBeDisabled();
     await expect(retry).toBeEnabled();
    }
    await signIn(data.tokens.curator);decisions.length=0;
    await (secondAttempt?retry:confirm).click();
    await expect(page.getByLabel('Workspace status')).toContainText('Sign-in changed');
    expect(decisions).toEqual([]);await expect(retry).toHaveCount(0);await expect(page.getByLabel('Decision reason')).toHaveCount(0);
    expect(await action('untouched')).toBe(true);
   }

   // Switch cookies after the client's last identity check. Only server admission
   // can prevent a commit in the interval between that check and the POST.
   await prepare();
   await page.route('**/api/dashboard/context?*',async route=>{
    const checked=await route.fetch();expect(checked.status()).toBe(200);
    await signIn(data.tokens.curator);await route.fulfill({response:checked});
   },{times:1});
   const denied=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/review/decision');
   await confirm.click();expect((await denied).status()).toBe(403);
   await expect(page.getByRole('alert')).toContainText('Access denied');
   await expect(retry).toHaveCount(0);expect(await action('untouched')).toBe(true);

   // Lose one successful response. Reconcile across pages without resubmission.
   const source=String(await action('fillQueue'));
   await signIn(data.tokens.author);await page.goto(data.origin+'/dashboard/curator');
   await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(data.scope.workspaceId);
   await page.getByRole('button',{name:'Open workspace',exact:true}).click();
   const queue=page.getByRole('region',{name:'Pending proposals'}),items=queue.locator('li button');
   await expect(items).toHaveCount(20);
   const title='Reconcile a lost proposal reply';
   await page.getByLabel('Proposal summary',{exact:true}).fill(title);
   await page.getByLabel('Proposal evidence UUIDs',{exact:true}).fill(source);
   let submitted=0;
   await page.route('**/api/review/submit?*',async route=>{
    submitted++;const headers=await route.request().allHeaders();
    expect(headers['x-allura-proposal-revision']).toMatch(/^[0-9a-f]{64}$/);
    const response=await route.fetch({headers:{...headers,Origin:data.origin,'Sec-Fetch-Site':'same-origin'}});
    expect(response.status()).toBe(200);await route.abort('failed');
   });
   // Lose only the preparation header. A fresh matching context keeps the
   // draft editable, while a different actor must clear every field.
   const contextPath='**/api/dashboard/context?*',review=page.getByRole('button',{name:'Review proposal',exact:true});
   let prepared=0;
   await page.route(contextPath,async route=>{
    const headers=await route.request().allHeaders();
    if(headers['x-allura-proposal-revision']!=='prepare'){await route.continue();return;}
    const response=await route.fetch({headers});
    expect(response.status()).toBe(200);
    expect(response.headers()['x-allura-proposal-revision']).toMatch(/^[0-9a-f]{64}$/);
    const current=await response.json();
    expect(current.principalId).toBe(headers['x-allura-expected-principal']);
    if(++prepared===2){current.principalId=source;}
    await route.fulfill({json:current});
   });
   const attempt=async()=>{
    await review.press('Enter');
    await page.getByRole('checkbox',{name:'I verified the full evidence and metadata for this review audience',exact:true}).check();
    await confirm.press('Enter');
   };
   await attempt();
   const unsent=page.getByRole('region',{name:'Proposal composer'}).getByText('No proposal was sent.');
   await expect(unsent).toBeFocused();await expect(unsent).toBeInViewport({ratio:1});
   await page.keyboard.press('Tab');await expect(page.getByLabel('Proposal summary',{exact:true})).toBeFocused();
   await expect(page.getByLabel('Proposal summary',{exact:true})).toHaveValue(title);
   await expect(page.getByLabel('Proposal evidence UUIDs',{exact:true})).toHaveValue(source);
   await expect(review).toBeEnabled();expect(submitted).toBe(0);
   await attempt();
   await expect(page.getByLabel('Workspace status')).toContainText('Sign-in changed. No proposal was sent.');
   await expect(page.getByLabel('Tenant namespace')).toBeFocused();
   await expect(page.getByLabel('Tenant namespace')).toHaveValue('');await expect(page.getByLabel('Workspace UUID')).toHaveValue('');
   await expect(page.getByLabel('Proposal summary',{exact:true})).toHaveCount(0);
   await expect(page.getByLabel('Proposal evidence UUIDs',{exact:true})).toHaveCount(0);
   expect(prepared).toBe(2);expect(submitted).toBe(0);await page.unroute(contextPath);
   await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(data.scope.workspaceId);
   await page.getByRole('button',{name:'Open workspace',exact:true}).click();
   await expect(items).toHaveCount(20);
   await page.getByLabel('Proposal summary',{exact:true}).fill(title);
   await page.getByLabel('Proposal evidence UUIDs',{exact:true}).fill(source);
   // A definitive refusal unlocks this draft only. Confirm again by hand
   // before exercising the lost-reply path on a separate submission.
   await page.route('**/api/review/submit?*',route=>route.fulfill({status:400,json:{outcome:'invalid'}}),{times:1});
   await attempt();
   const refused=page.getByRole('region',{name:'Proposal composer'}).getByText('Proposal not accepted.');
   await expect(refused).toBeFocused();await expect(refused).toBeInViewport({ratio:1});
   await page.keyboard.press('Tab');
   const summary=page.getByLabel('Proposal summary',{exact:true});
   await expect(summary).toBeFocused();await expect(summary).toHaveValue(title);
   await expect(page.getByLabel('Proposal evidence UUIDs',{exact:true})).toHaveValue(source);
   await expect(review).toBeEnabled();expect(submitted).toBe(0);
   await summary.fill(title+' revised');await expect(summary).toHaveValue(title+' revised');await summary.fill(title);
   await page.getByRole('button',{name:'Review proposal',exact:true}).click();
   await expect(page.getByRole('alertdialog')).toContainText('including ordinary curators');
   await expect(page.getByRole('button',{name:'Confirm decision',exact:true})).toBeDisabled();
   await page.getByRole('checkbox',{name:'I verified the full evidence and metadata for this review audience',exact:true}).check();
   await page.getByRole('button',{name:'Confirm decision',exact:true}).click();
   await expect(page.getByLabel('Workspace status')).toContainText('Outcome unknown');
   await expect(page.getByRole('button',{name:'Review proposal',exact:true})).toBeDisabled();
   const unresolved=page.getByLabel('Unresolved review'),checkOriginal=unresolved.getByRole('button',{name:'Check matching submissions',exact:true});
   await expect(unresolved).toContainText('Initial proposals have no replay key');
   await expect(checkOriginal).toBeFocused();await expect(checkOriginal).toBeInViewport({ratio:1});
   await expect(unresolved.getByRole('button',{name:/retry/i})).toHaveCount(0);
   await checkOriginal.click();
   await expect(page.getByLabel('Possible submissions')).toContainText('One possible match');
   await expect(page.getByLabel('Possible submissions')).toContainText('current version 1 · pending');
   expect(submitted).toBe(1);
   await page.getByRole('button',{name:'Refresh current view',exact:true}).click();
   const next=queue.getByRole('button',{name:'Next page',exact:true});
   await expect(next).toBeVisible();await expect(items).toHaveCount(20);
   const names=await items.allTextContents();
   await next.focus();await page.keyboard.press('Enter');
   await expect(items).toHaveCount(1);await expect(next).toHaveCount(0);await expect(queue).toBeFocused();
   const second=await items.allTextContents();
   expect(new Set([...names,...second]).size).toBe(21);
   expect([...names,...second].filter(name=>name===title)).toEqual([title]);
   await items.first().click();await expect(page.getByRole('heading',{name:'Proposal details'})).toBeVisible();
   expect(submitted).toBe(1);expect(await action('untouched')).toBe(true);
   await expect(checkOriginal).toBeEnabled();
   await expect(page.getByRole('button',{name:'Review proposal',exact:true})).toBeDisabled();
   await page.getByRole('button',{name:'Open workspace',exact:true}).click();
   await expect(checkOriginal).toBeEnabled();
   expect(submitted).toBe(1);
   await page.route('**/api/dashboard/submission-check?*',async route=>{
    const headers=await route.request().allHeaders();
    const result=await route.fetch({headers:{...headers,Origin:data.origin,'Sec-Fetch-Site':'same-origin'}});
    expect(result.status()).toBe(200);await signIn(data.tokens.curator);await route.fulfill({response:result});
   },{times:1});
   await checkOriginal.click();
   await expect(page.getByLabel('Workspace status')).toContainText('Sign-in changed');
   await expect(unresolved).toHaveCount(0);await expect(page.getByLabel('Possible submissions')).toHaveCount(0);
   expect(submitted).toBe(1);expect(await action('untouched')).toBe(true);
  });expect(checks).toBeGreaterThanOrEqual(13);
 }finally{await b.close();}
},90000);
test('real browser reviews signed scoped evidence and preserves stale denial and responsive navigation',async()=>{
 const b=await operatorBrowser(undefined,'Lifecycle fixture'),{f}=b;
 try{
  const captured=JSON.parse(await capture(f.app,f.identities.machine,f.scope,{content:'Verified handbook evidence <script>window.stolen=true</script>',idempotency_key:randomUUID()})) as {event_id:string};
  const proposal=await submitProposal(f.app,f.identities.machine,f.scope,{summary:'Handbook onboarding rule',assertionKind:'observation',evidenceIds:[captured.event_id]});
  await f.owner`INSERT INTO allura.workspace_grants(group_id,workspace_id,principal_id,role,issuer)
   VALUES (${f.scope.groupId},${f.foreignWorkspace},${f.ids.author},'viewer',${f.ids.author})`;
  const checks=await b.run({...b.data,other:f.foreignWorkspace,screenshots:process.env.ALLURA_UI_EVIDENCE??join(b.dir,'evidence')},{
   advance:async()=>submitProposal(f.app,f.identities.machine,f.scope,{proposalId:proposal.id,expectedVersion:1,summary:'Handbook onboarding rule',assertionKind:'observation',evidenceIds:[captured.event_id]}),
   pending:async()=>{expect((await f.owner`SELECT state FROM allura.proposal_state WHERE group_id=${f.scope.groupId} AND id=${proposal.id}::uuid`)[0].state).toBe('pending');return true;},
   approved:async()=>{expect((await f.owner`SELECT state FROM allura.proposal_state WHERE group_id=${f.scope.groupId} AND id=${proposal.id}::uuid`)[0].state).toBe('approved');expect(Number((await f.owner`SELECT count(*) AS n FROM allura.decision_receipts WHERE group_id=${f.scope.groupId}`)[0].n)).toBe(1);return true;},
   demote:async()=>{await f.owner`UPDATE allura.workspace_grants SET role='viewer',review_approve=false WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.reviewer}::uuid`;return true;},
   revoke:async()=>{await f.owner`UPDATE allura.workspace_grants SET active=false WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.reviewer}::uuid`;return true;}
  },async({page,context,expect,data,action,fs,path})=>{
   await context.addCookies([{name:'CF_Authorization',value:data.tokens.reviewer,url:data.origin,httpOnly:true,secure:true,sameSite:'Strict'}]);const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
   const shell=await page.goto(data.origin+'/dashboard');expect(shell?.headers()['content-security-policy']).toContain("frame-ancestors 'none'");await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(data.scope.workspaceId);await page.getByRole('button',{name:'Open workspace',exact:true}).click();await expect(page.getByText('Current role: curator',{exact:true})).toBeVisible();
   await page.getByRole('link',{name:'Review changes',exact:true}).click();await page.getByRole('button',{name:'Handbook onboarding rule',exact:true}).click();await expect(page.getByText('Verified handbook evidence <script>window.stolen=true</script>',{exact:true})).toBeVisible();expect(await page.evaluate(()=>Object.hasOwn(globalThis,'stolen'))).toBe(false);
   await page.getByLabel('Decision reason').fill('Checked the captured source and approved this exact version.');await page.getByRole('button',{name:'Review decision',exact:true}).click();await expect(page.getByRole('alertdialog')).toBeVisible();await page.getByRole('button',{name:'Cancel',exact:true}).click();await expect(page.getByRole('button',{name:'Review decision',exact:true})).toBeFocused();
   await action('advance');await page.getByRole('button',{name:'Review decision',exact:true}).click();await page.getByRole('button',{name:'Confirm decision',exact:true}).click();await expect(page.getByRole('status',{name:'Workspace status',exact:true})).toContainText('Conflict.');expect(await action('pending')).toBe(true);
   await page.getByRole('button',{name:'Refresh current view',exact:true}).click();await page.getByRole('button',{name:'Handbook onboarding rule',exact:true}).click();await page.getByLabel('Decision reason').fill('Re-read changed exact version and linked evidence.');
   await page.route('**/api/review/decision?*',async route=>{await route.fetch();await route.abort('failed');});await page.getByRole('button',{name:'Review decision',exact:true}).click();await page.getByRole('button',{name:'Confirm decision',exact:true}).click();await expect(page.getByRole('status',{name:'Workspace status',exact:true})).toContainText('Outcome unknown.');expect(await page.getByText('Server receipt',{exact:true}).count()).toBe(0);await page.unroute('**/api/review/decision?*');await page.getByRole('button',{name:'Retry exact decision',exact:true}).click();await expect(page.getByText('Server receipt',{exact:true})).toBeVisible();expect(await action('approved')).toBe(true);
   await page.getByRole('link',{name:'Company Knowledge',exact:true}).click();await page.getByLabel('Search company knowledge').fill('Handbook');const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/memory/search');await page.getByRole('button',{name:'Search',exact:true}).click();expect((await response).status()).toBe(200);await page.getByRole('button',{name:'Handbook onboarding rule',exact:true}).click();await expect(page.getByRole('heading',{name:'Memory details'})).toBeVisible();
   const focused=await page.getByRole('complementary',{name:'Record inspector'}).locator('dd code').innerText();
   await fs.mkdir(data.screenshots,{recursive:true});await page.screenshot({path:path.join(data.screenshots,'memories-desktop.png'),fullPage:true});await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(data.screenshots,'memories-phone.png'),fullPage:true});expect(await page.evaluate(()=>{const w=globalThis as unknown as {document:{documentElement:{scrollWidth:number}};innerWidth:number};return w.document.documentElement.scrollWidth<=w.innerWidth;})).toBe(true);
   const priorHistory=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/memory/search');
   await page.getByLabel('Include immutable history').check();expect((await priorHistory).status()).toBe(200);
   await expect(page.getByRole('button',{name:'Refresh current view',exact:true})).toBeEnabled();
   await page.getByLabel('Search company knowledge').fill('Prior role private query');
   const staleRequests:string[]=[];
   page.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api/memory/')){staleRequests.push(r.url());}});
   await action('demote');await page.getByRole('button',{name:'Refresh current view',exact:true}).click();await expect(page.getByText('Current role: viewer',{exact:true})).toBeVisible();
   await expect(page.getByLabel('Workspace status')).toContainText('Previous content cleared');
   await expect(page.getByLabel('Search company knowledge')).toHaveValue('');
   await expect(page.getByLabel('Include immutable history')).not.toBeChecked();
   await expect(page.getByText('Handbook onboarding rule',{exact:true})).toHaveCount(0);
   expect(new URL(page.url()).pathname).toBe('/dashboard');expect(new URL(page.url()).search).toBe('');
   expect(staleRequests).toEqual([]);
   await page.getByText('Menu',{exact:true}).click();await page.getByRole('link',{name:'Security & Trust',exact:true}).click();await expect(page.getByRole('heading',{name:'Security & Trust',exact:true})).toBeVisible();
   await expect(page.getByRole('status',{name:'Workspace status',exact:true})).toHaveText('Fetched from the authorized service. Not a live stream.');await action('revoke');await page.getByRole('button',{name:'Refresh current view',exact:true}).click();await expect(page.getByRole('alert')).toContainText('Access denied');expect(await page.getByText('Handbook onboarding rule',{exact:true}).count()).toBe(0);
   await page.goto(data.origin+'/dashboard/graph?focus=1.5');await expect(page.getByRole('alert')).toContainText('Invalid navigation');await page.getByRole('link',{name:'Return Home',exact:true}).click();await expect(page.getByRole('heading',{name:'Home',exact:true})).toBeVisible();expect(errors).toEqual([]);

   // Use two authorized workspaces. A 403 alone would mask an accidental replay in B.
   const signIn=async(value:string)=>{
    await context.clearCookies();
    await context.addCookies([{name:'CF_Authorization',value,url:data.origin,httpOnly:true,secure:true,sameSite:'Strict'}]);
   };
   await signIn(data.tokens.author);
   await page.goto(data.origin+'/dashboard/memories?focus='+focused);
   const workspace=page.getByLabel('Workspace UUID'),open=page.getByRole('button',{name:'Open workspace',exact:true});
   const search=page.getByLabel('Search company knowledge'),history=page.getByLabel('Include immutable history');
   const label=page.getByText('Lifecycle fixture',{exact:true});
   await expect(label).toHaveCount(0);
   await page.getByLabel('Tenant namespace').fill(data.scope.groupId);
   await workspace.fill(data.scope.workspaceId);await open.click();
   await expect(page.getByRole('heading',{name:'Memory details'})).toBeVisible();
   await expect(label).toBeVisible();
   const otherRequests:string[]=[];
   page.on('request',r=>{
    const url=new URL(r.url());
    if(url.searchParams.get('workspace_id')===data.other){otherRequests.push(url.href+' '+(r.postData()??''));}
   });
   const sent=page.waitForRequest(r=>new URL(r.url()).pathname==='/api/memory/search');
   await search.fill('Handbook');await history.check();
   expect((await sent).postDataJSON()).toMatchObject({query:'Handbook',history:true});
   await workspace.fill(data.other);await open.click();
   await expect(page.getByText('No records returned in this bounded result.',{exact:true})).toBeVisible();
   await expect(label).toHaveCount(0);
   await expect(search).toHaveValue('');await expect(history).not.toBeChecked();
   expect(new URL(page.url()).search).toBe('');
   expect(otherRequests.some(r=>r.includes('/api/memory/list?'))).toBe(true);
   expect(otherRequests.filter(r=>r.includes(focused)||r.includes('Handbook')||r.includes('"history":true'))).toEqual([]);
   expect(await page.getByText('Handbook onboarding rule',{exact:true}).count()).toBe(0);
   await page.getByRole('button',{name:'Close workspace',exact:true}).click();
   await expect(workspace).toHaveValue('');await expect(search).toHaveCount(0);
   await expect(page.getByLabel('Tenant namespace')).toBeFocused();
   await expect(page.getByRole('status',{name:'Workspace status'})).toContainText('Your identity provider may still be signed in.');

   // Both identities can read A. A successful context refresh can still change the principal.
   await page.goto(data.origin+'/dashboard/memories?focus='+focused);
   await page.getByLabel('Tenant namespace').fill(data.scope.groupId);
   await workspace.fill(data.scope.workspaceId);await open.click();
   await expect(page.getByRole('heading',{name:'Memory details'})).toBeVisible();
   await search.fill('Unsent private text');
   const replay:string[]=[];
   page.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api/memory/')){replay.push(r.url());}});
   await signIn(data.tokens.viewer);
   await page.getByRole('button',{name:'Refresh current view',exact:true}).click();
   await expect(page.getByLabel('Workspace status')).toContainText('Sign-in changed');
   expect(new URL(page.url()).search).toBe('');await expect(search).toHaveCount(0);expect(replay).toEqual([]);
   await expect(label).toHaveCount(0);
   await open.click();await expect(page.getByText('Current role: viewer',{exact:true})).toBeVisible();
   await expect(page.getByLabel('Workspace status')).toHaveText('Fetched from the authorized service. Not a live stream.');
   expect(replay.map(url=>new URL(url).pathname)).toEqual(['/api/memory/list']);
   await expect(search).toHaveValue('');await expect(history).not.toBeChecked();expect(errors).toEqual([]);

   // Simulate a tab losing visibility while an authenticated result is open.
   await search.fill('Private unsent query');replay.length=0;
   await page.evaluate(`{
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.visibilityState;
   }`);
   await expect(search).toHaveCount(0);await expect(workspace).toHaveValue('');
   await expect(page.getByLabel('Tenant namespace')).toHaveValue('');
   await expect(page.getByText('Handbook onboarding rule',{exact:true})).toHaveCount(0);
   await signIn(data.tokens.author);
   await page.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
   await expect(page.getByLabel('Workspace status')).toContainText('Workspace closed');
   expect(replay).toEqual([]);expect(errors).toEqual([]);

   // Keep this page visible while the shared HttpOnly login disappears. A
   // successful check must not reload content or erase an in-progress query.
   await page.getByLabel('Tenant namespace').fill(data.scope.groupId);
   await workspace.fill(data.scope.workspaceId);await open.click();
   await expect(page.getByText('Handbook onboarding rule',{exact:true})).toBeVisible();
   await search.fill('Private visible-window draft');replay.length=0;
   const checkFocus=async()=>{
    const checked=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/dashboard/context');
    await page.evaluate("window.dispatchEvent(new Event('focus'))");
    return (await checked).status();
   };
   expect(await checkFocus()).toBe(200);
   await expect(search).toHaveValue('Private visible-window draft');
   await expect(label).toBeVisible();
   await context.clearCookies();
   expect(await page.evaluate('document.visibilityState')).toBe('visible');
   expect(await checkFocus()).toBe(401);
   await expect(page.getByLabel('Workspace status')).toContainText('Workspace closed');
   await expect(workspace).toHaveValue('');await expect(page.getByLabel('Tenant namespace')).toHaveValue('');
   await expect(search).toHaveCount(0);
   await expect(page.getByText('Handbook onboarding rule',{exact:true})).toHaveCount(0);
   expect(replay).toEqual([]);expect(errors).toEqual([]);
   await expect(label).toHaveCount(0);

   // A changed label also invalidates the old view before any query is replayed.
   await signIn(data.tokens.viewer);
   await page.getByLabel('Tenant namespace').fill(data.scope.groupId);
   await workspace.fill(data.scope.workspaceId);await open.click();
   await expect(page.getByRole('button',{name:'Refresh current view',exact:true})).toBeEnabled();
   await expect(page.getByLabel('Workspace status')).toHaveText('Fetched from the authorized service. Not a live stream.');
   await expect(label).toBeVisible();await search.fill('Old label private query');replay.length=0;
   await page.route('**/api/dashboard/context?*',async route=>{
    const response=await route.fetch();expect(response.status()).toBe(200);
    await route.fulfill({response,json:{...await response.json(),workspaceName:'Unverified change'}});
   },{times:1});
   await page.getByRole('button',{name:'Refresh current view',exact:true}).click();
   await expect(search).toHaveCount(0);await expect(label).toHaveCount(0);
   await expect(page.getByText('Unverified change',{exact:true})).toHaveCount(0);
   expect(replay).toEqual([]);expect(errors).toEqual([]);
  });expect(checks).toBeGreaterThanOrEqual(23);
 }finally{await b.close();}
},90000);
test('real operator drafts correction and exports only freshly authorized audit observations',async()=>{
 const b=await operatorBrowser(undefined,'Lifecycle fixture'),{f}=b;
 try{
  const captured=JSON.parse(await capture(f.app,f.identities.machine,f.scope,{content:'Operator source observation',metadata:{source:'private-metadata-marker'},idempotency_key:randomUUID()}));let approvedId='';let proposalId='';
  const checks=await b.run({...b.data,eventId:captured.event_id},{
   pending:async()=>{const [proposal]=await f.owner`SELECT id,state FROM allura.proposal_state WHERE group_id=${f.scope.groupId}`;expect(proposal.state).toBe('pending');proposalId=proposal.id;return true;},
   approve:async()=>{const value=JSON.parse(await decideProposal(f.app,f.identities.reviewer,f.scope,{proposalId,reviewedProposalVersion:1,decision:'approve',rationale:'Independent fixture review',evidenceIds:[captured.event_id],operationKey:randomUUID()}));approvedId=value.semantic_version_id;return true;},
   correction:async()=>{expect((await f.owner`SELECT current_version_id FROM allura.semantic_heads WHERE group_id=${f.scope.groupId}`)[0].current_version_id).toBe(approvedId);expect((await f.owner`SELECT state FROM allura.proposal_state WHERE group_id=${f.scope.groupId} AND id<>${proposalId}::uuid`)[0].state).toBe('pending');return true;},
   demote:async()=>{await f.owner`UPDATE allura.workspace_grants SET role='viewer' WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.author}::uuid`;return true;}
  },async({page,context,expect,data,action,fs,path})=>{
   await context.addCookies([{name:'CF_Authorization',value:data.tokens.author,url:data.origin,httpOnly:true,secure:true,sameSite:'Strict'}]);await page.goto(data.origin+'/dashboard/curator');await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(data.scope.workspaceId);await page.getByRole('button',{name:'Open workspace',exact:true}).click();await expect(page.getByText('Current role: workspace_admin',{exact:true})).toBeVisible();
   const reference=`allura-evidence-v1 ${data.scope.groupId} ${data.scope.workspaceId} ${data.eventId}`;
   const field=page.getByLabel('Evidence reference',{exact:true}),check=page.getByRole('button',{name:'Check evidence',exact:true});
   const selected=page.getByLabel('Proposal evidence UUIDs',{exact:true});
   await page.getByLabel('Proposal evidence UUIDs',{exact:true}).fill(data.eventId);
   await expect(selected).toHaveValue(data.eventId);await selected.fill('');
   let sourceReads=0;
   page.on('request',request=>{if(new URL(request.url()).pathname==='/api/dashboard/source'){sourceReads++;}});
   await field.fill(reference.replace(data.scope.groupId,'allura-foreign'));
   await expect(field).toHaveValue('');await expect(check).toBeDisabled();expect(sourceReads).toBe(0);
   await field.focus();
   await page.evaluate(`{
    const clipboardData=new DataTransfer();
    clipboardData.setData('text/plain',${JSON.stringify(reference)});
    document.activeElement.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
   }`);
   await expect(field).toHaveValue(reference);
   await page.route('**/api/dashboard/source?*',route=>route.fulfill({status:200,json:{
    reference,access:'workspace',principalId:data.eventId,preview:'Foreign preview',truncated:false
   }}),{times:1});
   await check.click();await expect(page.getByLabel('Evidence check')).toContainText('could not be verified');
   await expect(page.getByText('Foreign preview',{exact:true})).toHaveCount(0);await expect(selected).toHaveValue('');
   await check.click();await expect(page.getByText('Operator source observation',{exact:true})).toBeVisible();
   await expect(selected).toHaveValue('');await expect(page.locator('body')).not.toContainText('private-metadata-marker');
   const use=page.getByRole('button',{name:'Use this event',exact:true});
   await use.focus();await page.keyboard.press('Enter');await expect(selected).toHaveValue(data.eventId);
   await expect(field).toHaveValue('');await expect(use).toHaveCount(0);expect(sourceReads).toBe(3);
   await page.getByLabel('Proposal summary',{exact:true}).fill('Operator submitted knowledge');await page.getByRole('button',{name:'Review proposal',exact:true}).click();
   await expect(page.getByRole('alertdialog')).toContainText('Lifecycle fixture');
   await expect(page.getByRole('alertdialog')).toContainText('including ordinary curators');
   await expect(page.getByRole('button',{name:'Confirm decision',exact:true})).toBeDisabled();
   await page.getByRole('checkbox',{name:'I verified the full evidence and metadata for this review audience',exact:true}).check();
   await page.getByRole('button',{name:'Confirm decision',exact:true}).click();await expect(page.getByText('Server receipt',{exact:true})).toBeVisible();expect(await action('pending')).toBe(true);
   await page.getByRole('button',{name:'Refresh current view',exact:true}).click();await page.getByRole('button',{name:'Operator submitted knowledge',exact:true}).click();await expect(page.getByLabel('Record inspector')).toContainText('You requested or produced this proposal');await expect(page.getByLabel('Record inspector')).toContainText('private-metadata-marker');await page.getByLabel('Decision reason').fill('Must not approve own proposal');await expect(page.getByRole('button',{name:'Review decision',exact:true})).toBeDisabled();
   await action('approve');await page.getByRole('link',{name:'Company Knowledge',exact:true}).click();await page.getByRole('button',{name:'Operator submitted knowledge',exact:true}).click();await page.getByLabel('Correction text',{exact:true}).fill('Operator corrected knowledge');await page.getByLabel('Correction evidence UUIDs',{exact:true}).fill(data.eventId);await page.getByLabel('Correction reason',{exact:true}).fill('More precise interpretation');const baseId=String(await page.getByRole('complementary',{name:'Record inspector'}).locator('dd code').textContent());await page.getByRole('button',{name:'Review correction',exact:true}).click();
   await expect(page.getByRole('alertdialog')).toContainText('including ordinary curators');
   await expect(page.getByRole('button',{name:'Confirm decision',exact:true})).toBeDisabled();
   await page.getByRole('checkbox',{name:'I verified the full evidence and metadata for this review audience',exact:true}).check();
   await expect(page.getByRole('alertdialog')).toContainText('More precise interpretation');
   await expect(page.getByRole('alertdialog')).toContainText('Lifecycle fixture');
   await expect(page.getByRole('alertdialog')).toContainText('Proposal version 1');
   await expect(page.getByRole('alertdialog')).toContainText('Base '+baseId+' · version 1');
   await page.route('**/api/review/correction?*',route=>route.fulfill({status:429,json:{outcome:'unavailable'}}),{times:1});
   await page.getByRole('button',{name:'Confirm decision',exact:true}).click();
   await expect(page.getByRole('region',{name:'Correction composer'}).getByText('Proposal not accepted.')).toBeFocused();
   await expect(page.getByLabel('Correction text',{exact:true})).toHaveValue('Operator corrected knowledge');
   await expect(page.getByLabel('Correction reason',{exact:true})).toHaveValue('More precise interpretation');
   await expect(page.getByRole('textbox',{name:'Correction reason',exact:true})).toBeEditable();
   await expect(page.getByLabel('Correction evidence UUIDs',{exact:true})).toHaveValue(data.eventId);
   await page.getByRole('button',{name:'Review correction',exact:true}).click();
   await expect(page.getByRole('button',{name:'Confirm decision',exact:true})).toBeDisabled();
   await page.getByRole('checkbox',{name:'I verified the full evidence and metadata for this review audience',exact:true}).check();
   await page.getByRole('button',{name:'Confirm decision',exact:true}).click();await expect(page.getByText('Server receipt',{exact:true})).toBeVisible();expect(await action('correction')).toBe(true);
   await page.getByRole('link',{name:'Audit & Operations',exact:true}).click();const downloadPromise=page.waitForEvent('download');await page.getByRole('button',{name:'Export visible observations',exact:true}).click();const download=await downloadPromise,exportPath=path.join(data.dir,'observations.json');await download.saveAs(exportPath);const result=JSON.parse(await fs.readFile(exportPath,'utf8'));expect(result.scope).toEqual(data.scope);expect(result.observations.length).toBeGreaterThan(0);
   let exportsAfterChange=0;
   page.on('request',r=>{if(new URL(r.url()).pathname==='/api/operations'){exportsAfterChange++;}});
   let downloads=0;page.on('download',()=>{downloads++;});await action('demote');await page.getByRole('button',{name:'Export visible observations',exact:true}).click();await expect(page.getByRole('alert')).toContainText('Access denied');expect(downloads).toBe(0);expect(exportsAfterChange).toBe(0);
   await context.addCookies([{name:'CF_Authorization',value:data.tokens.reviewer,url:data.origin,httpOnly:true,secure:true,sameSite:'Strict'}]);
   await page.goto(data.origin+'/dashboard/curator');await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(data.scope.workspaceId);
   await page.getByRole('button',{name:'Open workspace',exact:true}).click();
   await page.getByRole('button',{name:'Operator corrected knowledge',exact:true}).click();
   await expect(page.getByLabel('Change under review')).toContainText('Operator submitted knowledge');
   await page.getByLabel('Decision reason',{exact:true}).fill('Compare the old and proposed policy.');
   await page.getByRole('button',{name:'Review decision',exact:true}).click();
   const dialog=page.getByRole('alertdialog');
   await expect(dialog).toContainText('Lifecycle fixture');
   await expect(dialog).toContainText('Source actor IDs do not establish device ownership');
   await expect(dialog).toContainText('proposal version 1');await expect(dialog).toContainText('Approved base version 1');
   await expect(dialog).toContainText('More precise interpretation');await expect(dialog).toContainText('Operator corrected knowledge');
   await dialog.getByRole('button',{name:'Cancel',exact:true}).click();expect(await action('correction')).toBe(true);
  });expect(checks).toBeGreaterThanOrEqual(10);
 }finally{await b.close();}
},90000);