import {test,expect} from 'bun:test';
import {randomUUID} from 'node:crypto';
import {operatorBrowser} from './dashboard-browser-fixture.ts';
import {capture} from '../src/capture.ts';
import {submitProposal} from '../src/proposals.ts';
import {decideProposal} from '../src/decisions.ts';
import {submitCorrection} from '../src/corrections.ts';
test('browser Memory Map traverses persisted lineage with keyboard filters camera and revoked authority',async()=>{
 const b=await operatorBrowser(),{f}=b;
 try{
  const event=JSON.parse(await capture(f.app,f.identities.machine,f.scope,{content:'Graph source evidence',idempotency_key:randomUUID()})).event_id;
  const approve=async(id:string)=>JSON.parse(await decideProposal(f.app,f.identities.reviewer,f.scope,{proposalId:id,reviewedProposalVersion:1,decision:'approve',rationale:'Independently checked source',evidenceIds:[event],operationKey:randomUUID()})).semantic_version_id as string;
  const p=await submitProposal(f.app,f.identities.machine,f.scope,{summary:'Earlier graph guidance',assertionKind:'observation',evidenceIds:[event]}),old=await approve(p.id);
  const correction=JSON.parse(await submitCorrection(f.app,f.identities.curator,f.scope,{baseMemoryId:old,expectedBaseVersion:'1',content:'Current graph guidance',rationale:'Updated source',evidenceIds:[event],operationKey:randomUUID()})),current=await approve(correction.proposal_id);
  const checks=await b.run({...b.data,current,old,evidence:process.env.ALLURA_UI_EVIDENCE??b.dir},{revoke:async()=>{await f.owner`UPDATE allura.workspace_grants SET active=false WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.author}`;return true;}},async({page,context,expect,data,action,fs,path})=>{
   await context.addCookies([{name:'CF_Authorization',value:data.tokens.author,url:data.origin,httpOnly:true,secure:true,sameSite:'Strict'}]);await page.goto(data.origin+'/dashboard/graph');await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(data.scope.workspaceId);await page.getByRole('button',{name:'Open workspace',exact:true}).click();
   const map=page.getByRole('region',{name:'Memory Map explorer',exact:true});await expect(map.getByRole('button',{name:'Select Current graph guidance current · v2',exact:true})).toBeVisible();expect(await map.getByRole('button',{name:'Select Earlier graph guidance superseded · v1',exact:true}).count()).toBe(0);
   await page.getByLabel('Include graph history', {exact:true}).check();await page.getByLabel('Include source evidence',{exact:true}).check();await page.getByRole('button',{name:'Reload graph',exact:true}).click();await expect(map.getByRole('button',{name:'Select Earlier graph guidance superseded · v1',exact:true})).toBeVisible();await expect(map.locator('svg [data-relation="supersedes"]')).toHaveCount(1);await expect(map.locator('svg [data-relation="evidence"]')).toHaveCount(3);
   const node=map.getByRole('button',{name:'Select Current graph guidance current · v2',exact:true});await node.focus();await page.keyboard.press('Enter');const inspector=page.getByRole('complementary',{name:'Graph inspector'});await expect(inspector).toContainText(data.current);await expect(inspector).toContainText('Exact version: 2');await expect(inspector).toBeFocused();await expect(inspector).toContainText('supersedes');
   await page.getByRole('button',{name:'Zoom in',exact:true}).click();await expect(page.getByLabel('Graph camera')).toContainText('75%');await page.getByRole('button',{name:'Pan right',exact:true}).click();await expect(page.getByLabel('Graph camera')).toContainText('x 80');await page.getByRole('region',{name:'Graph canvas',exact:true}).focus();await page.keyboard.press('ArrowDown');await expect(page.getByLabel('Graph camera')).toContainText('y 80');await page.getByRole('button',{name:'Fit width',exact:true}).click();await expect(page.getByLabel('Graph camera')).toContainText('x 0');
   await page.getByLabel('Relationship filter',{exact:true}).selectOption('supersedes');await expect(map.getByRole('button',{name:'Select evidence: Graph source evidence Source evidence',exact:true})).toHaveCount(0);await expect(map.locator('svg [data-relation="supersedes"]')).toHaveCount(1);await page.getByLabel('Filter loaded nodes',{exact:true}).fill('absent phrase');await expect(map).toContainText('No nodes match');await page.getByLabel('Filter loaded nodes',{exact:true}).fill('');await page.getByLabel('Relationship filter',{exact:true}).selectOption('all');
   await fs.mkdir(data.evidence,{recursive:true});await page.screenshot({path:path.join(data.evidence,'graph-desktop.png'),fullPage:true});await page.getByRole('button',{name:'List',exact:true}).click();await expect(page.getByRole('list',{name:'Graph relationships'})).toContainText('supersedes');await page.getByRole('button',{name:'Select Earlier graph guidance superseded · v1',exact:true}).click();await expect(inspector).toContainText('Exact version: 1');
   await page.setViewportSize({width:390,height:844});await page.reload();await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(data.scope.workspaceId);await page.getByRole('button',{name:'Open workspace',exact:true}).click();await expect(page.getByRole('button',{name:'List',exact:true})).toHaveAttribute('aria-pressed','true');await expect(page.getByRole('list',{name:'Graph nodes'})).toContainText('Current graph guidance');await page.screenshot({path:path.join(data.evidence,'graph-phone.png'),fullPage:true});
   expect(await action('revoke')).toBe(true);await page.getByRole('button',{name:'Select Current graph guidance current · v2',exact:true}).click();await expect(page.getByRole('alert')).toContainText('Access denied');expect(await page.getByText('Current graph guidance',{exact:true}).count()).toBe(0);expect(await page.getByRole('region',{name:'Memory Map explorer',exact:true}).count()).toBe(0);
   await page.goto(data.origin+'/dashboard/graph?focus=1.5');await expect(page.getByRole('heading',{name:'Invalid navigation',exact:true})).toBeVisible();expect(await page.getByRole('region',{name:'Memory Map explorer',exact:true}).count()).toBe(0);
  });expect(checks).toBeGreaterThanOrEqual(25);
 }finally{await b.close();}
},90000);

test('browser graph contains invalid roots malformed responses and evidence denial without stale content',async()=>{
 const b=await operatorBrowser(),{f}=b;
 try{
  const event=JSON.parse(await capture(f.app,f.identities.machine,f.scope,{content:'Do not disclose raw graph evidence',idempotency_key:randomUUID()})).event_id;
  const p=await submitProposal(f.app,f.identities.machine,f.scope,{summary:'Readable graph memory',assertionKind:'observation',evidenceIds:[event]});
  const current=JSON.parse(await decideProposal(f.app,f.identities.reviewer,f.scope,{proposalId:p.id,reviewedProposalVersion:1,decision:'approve',rationale:'Checked source',evidenceIds:[event],operationKey:randomUUID()})).semantic_version_id;
  await f.owner`INSERT INTO allura.workspace_grants(group_id,workspace_id,principal_id,role,issuer)
   VALUES (${f.scope.groupId},${f.foreignWorkspace},${f.ids.curator},'viewer',${f.ids.author})`;
  const checks=await b.run({...b.data,current,missing:randomUUID(),foreign:f.foreignWorkspace},{},async({page,context,expect,data})=>{
   await context.addCookies([{name:'CF_Authorization',value:data.tokens.viewer,url:data.origin,httpOnly:true,secure:true,sameSite:'Strict'}]);await page.goto(data.origin+'/dashboard/graph?focus='+data.current);await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(data.scope.workspaceId);await page.getByRole('button',{name:'Open workspace',exact:true}).click();const map=page.getByRole('region',{name:'Memory Map explorer',exact:true});await expect(map).toContainText('Readable graph memory');await expect(page.getByLabel('Include source evidence',{exact:true})).toBeDisabled();expect(await page.getByText('Do not disclose raw graph evidence',{exact:true}).count()).toBe(0);
   await page.getByLabel('Root semantic UUID (optional)',{exact:true}).fill(data.missing);await page.getByRole('button',{name:'Reload graph',exact:true}).click();await expect(map).toContainText('Not found in the current authorized graph.');expect(await page.getByText('Readable graph memory',{exact:true}).count()).toBe(0);
   await page.getByLabel('Root semantic UUID (optional)',{exact:true}).fill('1.5');await page.getByRole('button',{name:'Reload graph',exact:true}).click();await expect(map).toContainText('Invalid graph request.');await page.getByLabel('Root semantic UUID (optional)',{exact:true}).fill(data.current);
   await page.route('**/api/memory/graph?*',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({nodes:[{id:'bad',content:'UNTRUSTED LABEL'}],edges:[],counts:{nodes:1,edges:0},truncated:false})}));await page.getByRole('button',{name:'Reload graph',exact:true}).click();await expect(map).toContainText('Graph outcome unknown.');expect(await page.getByText('UNTRUSTED LABEL',{exact:true}).count()).toBe(0);await page.unroute('**/api/memory/graph?*');await page.getByRole('button',{name:'Reload graph',exact:true}).click();await expect(map.getByRole('button',{name:'Select Readable graph memory current · v1',exact:true})).toBeVisible();
   await page.getByRole('button',{name:'Select Readable graph memory current · v1',exact:true}).click();await expect(page.getByRole('complementary',{name:'Graph inspector'})).toContainText(data.current);await page.getByRole('button',{name:'Explore selected neighborhood',exact:true}).click();await expect(map).toContainText('Current scoped graph loaded.');await expect(page.getByLabel('Root semantic UUID (optional)',{exact:true})).toHaveValue(data.current);
   const canvas=page.getByRole('region',{name:'Graph canvas',exact:true});await canvas.scrollIntoViewIfNeeded();const box=(await canvas.boundingBox())!;await page.mouse.move(box.x+20,box.y+400);await page.mouse.down();await page.mouse.move(box.x+100,box.y+400);await page.mouse.up();await expect(page.getByLabel('Graph camera')).toContainText('x 80');await page.getByRole('button',{name:'Pan left',exact:true}).click();await page.getByRole('button',{name:'Pan up',exact:true}).click();await page.getByRole('button',{name:'Pan down',exact:true}).click();await expect(page.getByLabel('Graph camera')).toContainText('x 0 · y 0');await page.getByRole('button',{name:'Zoom out',exact:true}).click();await expect(page.getByLabel('Graph camera')).toContainText('50%');
   await page.emulateMedia({forcedColors:'active',reducedMotion:'reduce'});await expect(map.getByRole('button',{name:'Select Readable graph memory current · v1',exact:true})).toBeVisible();await page.getByRole('button',{name:'List',exact:true}).click();await expect(page.getByRole('list',{name:'Graph nodes'})).toContainText('Readable graph memory');
   await page.getByLabel('Workspace UUID').fill(data.foreign);await page.getByRole('button',{name:'Open workspace',exact:true}).click();await expect(page.getByRole('alert')).toContainText('Access denied');expect(await page.getByText('Readable graph memory',{exact:true}).count()).toBe(0);expect(await page.getByText('Do not disclose raw graph evidence',{exact:true}).count()).toBe(0);

   const connect=async(workspace:string)=>{
    await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(workspace);
    await page.getByRole('button',{name:'Open workspace',exact:true}).click();
    await expect(map).toContainText('Current scoped graph loaded.');
   };
   const url=data.origin+'/dashboard/graph?focus='+data.current,root=page.getByLabel('Root semantic UUID (optional)',{exact:true});
   await page.goto(url);await connect(data.scope.workspaceId);await expect(root).toHaveValue(data.current);
   await context.clearCookies();await context.addCookies([{name:'CF_Authorization',value:data.tokens.curator,url:data.origin,httpOnly:true,secure:true,sameSite:'Strict'}]);
   const posts:string[]=[];
   page.on('request',r=>{if(new URL(r.url()).pathname==='/api/memory/graph'){posts.push(r.postData()??'');}});
   await page.getByRole('button',{name:'Refresh current view',exact:true}).click();
   await expect(page.getByLabel('Workspace status')).toContainText('Sign-in changed');
   expect(posts).toEqual([]);await expect(map).toHaveCount(0);

   await page.goto(url);await connect(data.scope.workspaceId);await expect(root).toHaveValue(data.current);
   posts.length=0;await page.reload();await connect(data.foreign);
   expect(new URL(page.url()).search).toBe('');await expect(root).toHaveValue('');
   expect(posts.length).toBeGreaterThan(0);expect(posts.some(body=>body.includes(data.current))).toBe(false);
  });expect(checks).toBeGreaterThanOrEqual(20);
 }finally{await b.close();}
},90000);
