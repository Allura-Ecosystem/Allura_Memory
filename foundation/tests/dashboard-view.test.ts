import {test,expect} from 'bun:test';
import {randomUUID} from 'node:crypto';
import {readDashboardContext,sameDashboardAccess,dashboardRows,dashboardNotice,knowledgeQuery,readDashboardSource,proposalSources,decisionBarrier,reviewOutcome,readSubmissionCheck} from '../src/dashboard-view.ts';
import {evidenceReference} from '../src/dashboard-contract.ts';
test('dashboard presentation binds current context and rejects malformed scope or response shapes',()=>{
 const scope={groupId:'allura-view',workspaceId:randomUUID()},value={scope,kind:'human' as const,principalId:randomUUID(),role:'curator',actions:['memory:read','review:read'],observedAt:new Date().toISOString()};
 expect(readDashboardContext(value,scope)).toEqual(value);for(const bad of [{...value,scope:{...scope,workspaceId:randomUUID()}},{...value,kind:'machine'},{...value,role:'root'},{...value,actions:'memory:read'},{...value,principalId:'1.5'},{...value,observedAt:'yesterday'}]){expect(()=>readDashboardContext(bad,scope)).toThrow('dashboard_unknown');}
 expect(sameDashboardAccess(value,{...value,observedAt:new Date(0).toISOString(),actions:[...value.actions].reverse()})).toBe(true);
 const named=readDashboardContext({...value,workspaceName:'North team'},scope);
 expect(named.workspaceName).toBe('North team');
 expect(sameDashboardAccess(named,{...named})).toBe(true);
 expect(sameDashboardAccess(named,value)).toBe(false);
 expect(sameDashboardAccess(value,named)).toBe(false);
 expect(sameDashboardAccess(named,{...named,workspaceName:'South team'})).toBe(false);
 for(const workspaceName of [null,'',' A','x\u202ey','x\ny','é'.repeat(101),['North team']]){
  expect(()=>readDashboardContext({...value,workspaceName},scope)).toThrow('dashboard_unknown');
 }
 expect(()=>readDashboardContext({...value,workspaces:[scope]},scope)).toThrow('dashboard_unknown');
 expect(()=>readDashboardContext({...value,scope:{...scope,workspaceName:'North team'}},scope)).toThrow('dashboard_unknown');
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
 const reviewer={...proposer,actions:[...proposer.actions,'review:approve']};
 const candidate={id:randomUUID(),version:1,currentVersion:2,state:'approved'};
 const match={scope,principalId:proposer.principalId,matches:[candidate],hasMore:false};
 expect(readSubmissionCheck(match,proposer).matches[0]?.currentVersion).toBe(2);
 for(const change of [{scope:{...scope,groupId:'allura-other'}},{principalId:randomUUID()},{hasMore:true},{matches:[candidate,candidate]},
  {matches:[{...candidate,version:2}]},{matches:[{...candidate,actor:randomUUID()}]}]){
  expect(()=>readSubmissionCheck({...match,...change},proposer)).toThrow('dashboard_unknown');
 }
 const proposal={id:randomUUID(),version:1,currentVersion:1,state:'pending',requesterId:randomUUID(),producerId:randomUUID(),
  summary:'Proposed policy',evidenceIds:[eventId],correction:null};
 const linked=[{id:eventId,actorId:randomUUID()}];
 expect(proposalSources(proposal,proposal.id)).toEqual([eventId]);
 expect(()=>proposalSources(proposal,randomUUID())).toThrow('dashboard_unknown');
 expect(decisionBarrier(reviewer,proposal,linked,'approve')).toBeNull();
 expect(decisionBarrier(proposer,proposal,linked,'approve')).toContain('entitlement');
 expect(decisionBarrier(reviewer,proposal,[{id:eventId,actorId:reviewer.principalId}],'approve')).toContain('contributed evidence');
 expect(decisionBarrier(reviewer,{...proposal,producerId:reviewer.principalId},linked,'reject')).toContain('different eligible reviewer');
 expect(decisionBarrier(reviewer,{...proposal,currentVersion:2},linked,'approve')).toContain('no longer');
 const base={baseMemoryId:randomUUID(),currentHeadId:randomUUID(),headLifecycle:'current',restoration:null};
 expect(decisionBarrier(reviewer,{...proposal,correction:base},linked,'approve')).toContain('base changed');
 const decision={proposalId:proposal.id,reviewedProposalVersion:1,decision:'approve',rationale:'Verified',evidenceIds:[eventId]};
 const outcome={version:'decision-v1',proposal_id:proposal.id,group_id:scope.groupId,workspace_id:scope.workspaceId,
  reviewer_id:reviewer.principalId,reviewed_proposal_version:1,receipt_id:randomUUID(),accepted_at:value.observedAt,
  evidence_ids:[eventId],outcome:'approved',decision:'approve',rationale:'Verified',semantic_version_id:randomUUID(),knowledge_id:randomUUID()};
 expect(reviewOutcome('/api/review/decision',decision,outcome,reviewer)).toContain('Approved for this workspace');
 for(const change of [{proposal_id:randomUUID()},{reviewed_proposal_version:2},{evidence_ids:[randomUUID()]},{workspace_id:randomUUID()},{reviewer_id:randomUUID()},{outcome:'rejected'}]){
  expect(()=>reviewOutcome('/api/review/decision',decision,{...outcome,...change},reviewer)).toThrow('dashboard_unknown');
 }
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
