import {test,expect} from 'bun:test';
import {randomUUID} from 'node:crypto';
import {readDashboardContext,sameDashboardAccess,dashboardRows,dashboardNotice,knowledgeQuery,readDashboardSource} from '../src/dashboard-view.ts';
import {evidenceReference} from '../src/dashboard-contract.ts';
test('dashboard presentation binds current context and rejects malformed scope or response shapes',()=>{
 const scope={groupId:'allura-view',workspaceId:randomUUID()},value={scope,kind:'human' as const,principalId:randomUUID(),role:'curator',actions:['memory:read','review:read'],observedAt:new Date().toISOString()};
 expect(readDashboardContext(value,scope)).toEqual(value);for(const bad of [{...value,scope:{...scope,workspaceId:randomUUID()}},{...value,kind:'machine'},{...value,role:'root'},{...value,actions:'memory:read'},{...value,principalId:'1.5'},{...value,observedAt:'yesterday'}]){expect(()=>readDashboardContext(bad,scope)).toThrow('dashboard_unknown');}
 expect(sameDashboardAccess(value,{...value,observedAt:new Date(0).toISOString(),actions:[...value.actions].reverse()})).toBe(true);
 for(const change of [{principalId:randomUUID()},{role:'viewer'},{scope:{...scope,workspaceId:randomUUID()}},{scope:{...scope,groupId:'allura-other'}},{actions:['memory:read']},{actions:['memory:read','proposal:write']},{actions:[...value.actions,'review:approve']}]){
  expect(sameDashboardAccess(value,{...value,...change})).toBe(false);
 }
 expect(()=>readDashboardContext({...value,actions:['memory:read','memory:read']},scope)).toThrow('dashboard_unknown');
 const proposer={...value,actions:[...value.actions,'proposal:write']},eventId=randomUUID();
 const reference=`allura-evidence-v1 ${scope.groupId} ${scope.workspaceId} ${eventId}`;
 const preview={principalId:value.principalId,reference,access:'limited',preview:'The policy lasts 30 days',truncated:false};
 expect(evidenceReference(reference,scope)).toBe(eventId);
 expect(readDashboardSource(preview,proposer,reference)).toEqual({eventId,preview:preview.preview,truncated:false});
 for(const input of [null,eventId,reference+' ',reference+'\n',reference+' extra',reference.replace(scope.workspaceId,randomUUID()),reference.replace(scope.groupId,'allura-elsewhere'),JSON.stringify({event_id:eventId})]){
  expect(evidenceReference(input,scope)).toBeNull();
 }
 for(const change of [{principalId:randomUUID()},{reference:reference.replace(eventId,randomUUID())},{access:'workspace'},{actorId:randomUUID()},{preview:'x'.repeat(257)},{preview:' '},{truncated:1}]){
  expect(()=>readDashboardSource({...preview,...change},proposer,reference)).toThrow('dashboard_unknown');
 }
 expect(()=>readDashboardSource(preview,value,reference)).toThrow('dashboard_unknown');
 expect(dashboardRows('curator',{items:[{id:'review'}],hasMore:true,nextCursor:'continuation'})).toEqual([{id:'review'}]);
 for(const nextCursor of ['',false,{},'x'.repeat(2001)]){expect(()=>dashboardRows('curator',{items:[],hasMore:true,nextCursor})).toThrow('dashboard_unknown');}
 expect(()=>dashboardRows('curator',{items:[],hasMore:false,nextCursor:'stale'})).toThrow('dashboard_unknown');
 expect(dashboardRows('memories',{items:[],hasMore:false,nextCursor:null})).toEqual([]);expect(dashboardRows('curator',{items:[],hasMore:false})).toEqual([]);expect(dashboardRows('devices',{devices:[],truncated:false})).toEqual([]);expect(dashboardRows('audit',[])).toEqual([]);
 for(const bad of [{},null,{items:'private'},{items:[null],hasMore:false},{items:Array.from({length:21},()=>({id:'hidden'})),hasMore:false}]){expect(()=>dashboardRows('memories',bad)).toThrow('dashboard_unknown');}expect(()=>dashboardRows('devices',{devices:[]})).toThrow('dashboard_unknown');
});
test('dashboard search matches federated fields and honestly labels partial failed truncated responses',()=>{
 expect(knowledgeQuery('  handbook  ',true)).toEqual({query:'handbook',status:'approved',limit:20,history:true});expect(knowledgeQuery('rule',false)).not.toHaveProperty('mode');for(const q of ['', 'é'.repeat(1001),'x\u0000y']){expect(()=>knowledgeQuery(q,false)).toThrow('dashboard_invalid');}
 const partial={results:[{id:randomUUID(),content:'Actual fallback'}],degraded:true,outcome:'partial',paths:[{path:'vector',state:'failed'}],candidateTruncated:false};expect(dashboardRows('memories',partial)).toHaveLength(1);expect(dashboardNotice(partial)).toContain('Degraded');expect(dashboardNotice({...partial,outcome:'failed'})).toContain('Unavailable');expect(dashboardNotice({devices:[],truncated:true})).toContain('bounded');expect(dashboardNotice({items:[],hasMore:false})).toContain('Fetched');expect(()=>dashboardRows('memories',{results:[],degraded:'false'})).toThrow('dashboard_unknown');
});
