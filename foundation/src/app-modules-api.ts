import {type SQL} from 'bun';
import {type HumanConfig} from './authentication.ts';
import {resolveForReader} from './authority.ts';
import {createGateway,type Route} from './gateway.ts';
import {DatabaseStore} from './persistence.ts';
import {AppModuleError,configureApp,readApps,appRelease} from './app-modules.ts';
import {readBumblebeeInventory} from './bumblebee-persistence.ts';
import {createDashboardRoutes} from './dashboard-api.ts';
function selected(request:Request){if([...new URL(request.url).searchParams.keys()].some(k=>k!=='group_id'&&k!=='workspace_id')){throw new AppModuleError('invalid');}}
export function createAppModulesRoutes(sql:SQL):Route[]{
 const review=createDashboardRoutes(sql).find(r=>r.path==='/api/dashboard/proposals')!;
 type ViewContext=Parameters<Route['handle']>[0];
 // The authenticated shell may show an unavailable module to a viewer.
 // Each embedded view needs its own current authority for the same actor.
 type EmbeddedRead='review:read'|'evidence:read';
 const returning=new WeakMap<ViewContext,EmbeddedRead>();
 const embeddedAuthority=async(c:ViewContext,action:EmbeddedRead)=>{
  c.signal.throwIfAborted();
  const current=await resolveForReader(c.identity,c.scope,action,new DatabaseStore(sql),c.authority);
  c.signal.throwIfAborted();
  return current;
 };
 return [
  {path:'/api/apps',method:'GET',identity:'human',action:'memory:read',handle:c=>{selected(c.request);return readApps(sql,c.identity,c.scope,c.authority);}},
  {path:'/api/apps/configure',method:'POST',identity:'human',action:'workspace:grants:manage',handle:async c=>{selected(c.request);c.signal.throwIfAborted();return JSON.parse(await configureApp(sql,c.identity,c.scope,c.body,c.authority));}},
  {path:'/api/apps/view',method:'POST',identity:'human',action:'memory:read',
  disclosure:async c=>{const action=returning.get(c);if(action){await embeddedAuthority(c,action);}},
  handle:async c=>{
   selected(c.request);if(!c.body||Object.keys(c.body).length!==1||!Object.hasOwn(c.body,'appId')){throw new AppModuleError('invalid');}const id=appRelease(c.body.appId,'1.0.0').id,app=(await readApps(sql,c.identity,c.scope,c.authority)).find(a=>a.id===id)!;c.signal.throwIfAborted();
   // Unavailable module is not a denial of the entire authenticated shell.
   if(app.state!=='available'){return {state:'unavailable',data:null};}
   const action=id==='memory-review'?'review:read':app.configuration?.sourceId?'evidence:read':null;
   const data=action==='review:read'?await review.handle({...c,authority:await embeddedAuthority(c,action),body:{limit:20}}):
    action==='evidence:read'?await readBumblebeeInventory(sql,c.identity,c.scope,app.configuration!.sourceId as string,await embeddedAuthority(c,action)):
    {source:null,current:null,notice:'No source selected; no scan or health is inferred.'};
   c.signal.throwIfAborted();const after=(await readApps(sql,c.identity,c.scope,c.authority)).find(a=>a.id===id);if(after?.state!=='available'||after.revision!==app.revision){return {state:'unavailable',data:null};}
   if(action){returning.set(c,action);}
   return {state:'available',app,data};
  }},
 ];
}
export function createAppModulesGateway(sql:SQL,human:HumanConfig,origin:string){const store=new DatabaseStore(sql);return createGateway({human,origin,store,machineLookup:d=>store.lookupMachine(d),routes:createAppModulesRoutes(sql)});}
