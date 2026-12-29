import {test,expect} from 'bun:test';
import {operatorBrowser} from './dashboard-browser-fixture.ts';
import {deviceCommand} from '../src/devices.ts';
import {deviceChallenge} from '../src/device-contract.ts';
import {randomBytes,randomUUID} from 'node:crypto';
import {capture} from '../src/capture.ts';
test('browser access requests need independent current admin and never imply a content grant',async()=>{
 const b=await operatorBrowser(),{f}=b;
 try{
  await f.owner`UPDATE allura.workspace_grants SET active=false WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.viewer}::uuid`;
  const checks=await b.run(b.data,{
   pending:async()=>{const [request]=await f.owner`SELECT id,state FROM allura.access_requests WHERE group_id=${f.scope.groupId}`;expect(request.state).toBe('pending');expect((await f.owner`SELECT active FROM allura.workspace_grants WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.viewer}::uuid`)[0].active).toBe(false);return request.id;},
   approved:async()=>{expect((await f.owner`SELECT role,active FROM allura.workspace_grants WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.viewer}::uuid`)[0]).toMatchObject({role:'curator',active:true});return true;}
  },async({page,context,expect,data,action})=>{
   const signIn=async(name:keyof typeof data.tokens)=>{await context.clearCookies();await context.addCookies([{name:'CF_Authorization',value:data.tokens[name],url:data.origin,httpOnly:true,secure:true,sameSite:'Strict'}]);};
   const scope=async()=>{await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(data.scope.workspaceId);};
   const execute=async()=>{await page.getByRole('button',{name:'Review access action',exact:true}).click();await page.getByRole('button',{name:'Confirm decision',exact:true}).click();};
   const tenant=page.getByLabel('Tenant namespace'),workspace=page.getByLabel('Workspace UUID');
   const open=page.getByRole('button',{name:'Open workspace',exact:true});
   const drafts:string[]=[];
   page.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api/')){drafts.push(r.url());}});
   await signIn('viewer');await page.goto(data.origin+'/dashboard/settings');await scope();
   await expect(page.getByLabel('Access reason')).toBeDisabled();expect(drafts).toEqual([]);

   // One paste avoids a trip back to setup instructions, which clears drafts.
   await expect(tenant).toHaveAccessibleDescription(/Switching tabs.*unsaved changes/);
   const paste=async(value:string)=>{
    await tenant.focus();
    await page.evaluate(`{
     const clipboardData=new DataTransfer();
     clipboardData.setData('text/plain',${JSON.stringify(value)});
     document.activeElement.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
    }`);
   };
   const pair=data.scope.groupId+' '+data.scope.workspaceId;
   await paste(pair+' extra');await expect(tenant).toHaveValue('');await expect(workspace).toHaveValue('');
   await paste(pair);await expect(tenant).toHaveValue(data.scope.groupId);await expect(workspace).toHaveValue(data.scope.workspaceId);
   await expect(page.getByLabel('Access reason')).toBeDisabled();expect(drafts).toEqual([]);
   expect(page.url()).toBe(data.origin+'/dashboard/settings');

   // A denied content request still allows membership verification. Edits while
   // it is in flight must discard the old identity without probing any draft.
   let release=()=>{};
   const hold=new Promise<void>(r=>{release=r;});
   await page.route('**/api/access/identity?*',async route=>{
    await hold;await route.fulfill({status:200,json:{principalId:data.scope.workspaceId}});
   },{times:1});
   const identity=page.waitForRequest(r=>new URL(r.url()).pathname==='/api/access/identity');
   await open.click();await identity;await expect(page.getByRole('alert')).toContainText('Access denied');
   const cancelled=page.waitForEvent('requestfailed',r=>new URL(r.url()).pathname==='/api/access/identity');
   drafts.length=0;await tenant.fill('allura-draft');release();await cancelled;
   await expect(page.getByLabel('Access reason')).toBeDisabled();
   await workspace.fill('11111111-1111-4111-8111-111111111111');
   await expect(page.getByLabel('Access reason')).toBeDisabled();
   await workspace.fill(data.scope.workspaceId);await tenant.fill(data.scope.groupId);
   await expect(page.getByLabel('Access reason')).toBeDisabled();expect(drafts).toEqual([]);
   await open.click();await expect(page.getByRole('alert')).toContainText('Access denied');
   await page.getByLabel('Access action',{exact:true}).selectOption('request');await page.getByLabel('Requested role',{exact:true}).selectOption('curator');await page.getByLabel('Access reason',{exact:true}).fill('Need scoped review responsibilities');await execute();await expect(page.getByLabel('Access outcome',{exact:true})).toContainText('pending');const request=String(await action('pending'));
   await page.getByLabel('Access action',{exact:true}).selectOption('request_status');
   await expect(page.getByLabel('Request or invitation UUID',{exact:true})).toHaveValue(request);
   await execute();await expect(page.getByLabel('Access outcome',{exact:true})).toContainText('pending');
   await expect(page.getByText(request,{exact:true})).toBeVisible();

   // A member can have a private pending outcome without a content grant.
   await context.clearCookies();
   const memberCheck=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/access/identity');
   await page.evaluate("window.dispatchEvent(new Event('focus'))");
   expect((await memberCheck).status()).toBe(401);
   await expect(page.getByLabel('Workspace status')).toContainText('Workspace closed');
   await expect(tenant).toHaveValue('');await expect(workspace).toHaveValue('');
   await expect(page.getByText(request,{exact:true})).toHaveCount(0);
   await expect(page.getByLabel('Access result details')).toHaveCount(0);
   await signIn('viewer');await scope();await open.click();
   await expect(page.getByRole('alert')).toContainText('Access denied');
   await page.getByLabel('Access action',{exact:true}).selectOption('decide_request');await page.getByLabel('Request or invitation UUID',{exact:true}).fill(request);await execute();await expect(page.getByLabel('Access outcome',{exact:true})).toContainText('denied');expect(await action('pending')).toBe(request);
   await signIn('author');await page.reload();await scope();await open.click();await expect(page.getByText('Current role: workspace_admin',{exact:true})).toBeVisible();await page.getByLabel('Access action',{exact:true}).selectOption('decide_request');await page.getByLabel('Request or invitation UUID',{exact:true}).fill(request);await page.getByLabel('Requested role',{exact:true}).selectOption('curator');await execute();await expect(page.getByLabel('Access outcome',{exact:true})).toContainText('approved');expect(await action('approved')).toBe(true);
   await signIn('viewer');await page.reload();await scope();await page.getByRole('button',{name:'Open workspace',exact:true}).click();await expect(page.getByText('Current role: curator',{exact:true})).toBeVisible();
  });expect(checks).toBeGreaterThanOrEqual(7);
 }finally{await b.close();}
},90000);
test('browser approves exact device enrollment revokes current credential and runs one bounded index job',async()=>{
 const b=await operatorBrowser(),{f}=b;
 try{
  const verifier=randomBytes(32).toString('base64url'),token=randomBytes(32).toString('base64url'),pending=await deviceCommand(f.app,f.identities.curator,f.scope,{kind:'begin',label:'Browser-approved fixture',challenge:deviceChallenge(verifier),actions:['memory:read'],operationKey:randomUUID()});let deviceId='';
  const checks=await b.run({...b.data,enrollmentId:String(pending.enrollmentId),token},{
   complete:async()=>{const complete=await deviceCommand(f.app,f.identities.curator,f.scope,{kind:'complete',enrollmentId:pending.enrollmentId,verifier,token});deviceId=String(complete.deviceId);return true;},
   revoked:async()=>{expect((await f.owner`SELECT revoked FROM allura.device_owners WHERE group_id=${f.scope.groupId} AND device_id=${deviceId}::uuid`)[0].revoked).toBe(true);return true;},
   capture:async()=>{await capture(f.app,f.identities.machine,f.scope,{content:'Bounded browser indexing evidence',idempotency_key:randomUUID()});return true;},
   indexed:async()=>{expect(Number((await f.owner`SELECT count(*) AS n FROM allura.source_vectors WHERE group_id=${f.scope.groupId}`)[0].n)).toBe(1);return true;}
  },async({page,context,expect,data,action})=>{
   const signIn=async(name:keyof typeof data.tokens)=>{await context.clearCookies();await context.addCookies([{name:'CF_Authorization',value:data.tokens[name],url:data.origin,httpOnly:true,secure:true,sameSite:'Strict'}]);};
   const connect=async()=>{await page.getByLabel('Tenant namespace').fill(data.scope.groupId);await page.getByLabel('Workspace UUID').fill(data.scope.workspaceId);await page.getByRole('button',{name:'Open workspace',exact:true}).click();};
   await signIn('author');await page.goto(data.origin+'/dashboard/devices');await connect();await page.getByLabel('Enrollment UUID',{exact:true}).fill(data.enrollmentId);await page.getByRole('button',{name:'Read enrollment',exact:true}).click();await expect(page.getByLabel('Enrollment details',{exact:true})).toContainText('pending');await page.getByRole('button',{name:'Review enrollment approval',exact:true}).click();await page.getByRole('button',{name:'Confirm decision',exact:true}).click();await expect(page.getByText('Server receipt',{exact:true})).toBeVisible();
   expect(await action('complete')).toBe(true);await signIn('curator');await page.reload();await connect();await page.getByRole('button',{name:'Review revocation',exact:true}).click();await page.getByRole('button',{name:'Confirm decision',exact:true}).click();await expect(page.getByText('Server receipt',{exact:true})).toBeVisible();expect(await action('revoked')).toBe(true);expect(await page.locator('body').innerText()).not.toContain(data.token);
   // A refused or failed read cannot tell an operator that no devices exist.
   const empty=page.getByText('No devices returned for this owner.',{exact:true});
   const refresh=page.getByRole('button',{name:'Refresh current view',exact:true});
   const list=async(status:number)=>{
    await page.route('**/api/devices/command?*',route=>route.fulfill({status,json:{devices:[],truncated:false}}),{times:1});
    await refresh.click();
   };
   await list(200);await expect(empty).toBeVisible();
   await list(503);await expect(page.getByLabel('Workspace status')).toContainText('Outcome unknown');
   await expect(empty).toHaveCount(0);
   await list(403);await expect(page.getByRole('alert')).toContainText('Access denied');
   await expect(empty).toHaveCount(0);
   expect(await action('capture')).toBe(true);await signIn('author');await page.goto(data.origin+'/dashboard/embeddings');await connect();await page.getByRole('button',{name:'Review indexing action',exact:true}).click();await page.getByRole('button',{name:'Confirm decision',exact:true}).click();await expect(page.getByText('Server receipt',{exact:true})).toBeVisible();const receipt=page.getByRole('region',{name:'Decision outcome',exact:true}).getByRole('region',{name:'Structured service data',exact:true});expect(JSON.parse(await receipt.innerText()).jobs).toHaveLength(1);expect(await action('indexed')).toBe(true);
  });expect(checks).toBeGreaterThanOrEqual(10);
 }finally{await b.close();}
},90000);