import {test,expect} from 'bun:test';
import {loadLocalEmbedder} from '../../../foundation/src/embedding.ts';
import {createDecisionStore,type Grant,type PinnedLink} from './resume.ts';
import {createAssessmentAdapter,sourceBinding,type Folder,type FirstPartySource,type CompletedAudit} from './resume-assessment.ts';

const scope={installationId:'test-install',groupId:'test-group',workspaceId:'project-one'};
const ref={sourceId:'memo',version:1};
const capture={...ref,operationKey:'capture'};
const submit={...ref,operationKey:'submit'};
const approve={...ref,operationKey:'approve'};
const request={groupId:scope.groupId,workspaceId:scope.workspaceId,requestId:'verified'};
const fixtureProjects=()=>['project-one','project-two','project-three'].map(workspaceId=>({...scope,workspaceId}));
const setup=(businessWorkspaces:(()=>readonly (typeof scope)[])|null=fixtureProjects)=>{
  const now=Date.now();
  const folder:Folder={...scope,folder:'shipping',category:'decision',system:'test-journal',policyRevision:3,
    audienceRevision:4,consentRevision:5,readers:['owner','peer'],enabled:true,consent:true};
  const owner:Grant={...scope,principal:'human',device:'local',kind:'human',account:'owner',owner:'owner',accountRevision:1,
    rights:['capture','read','submit','approve'],coverage:'complete',policy:{requested:'Auto',enabled:true,revision:3,rule:'december-business'}};
  const sessions=new Map<string,Grant>([['original',owner],['agent',{...owner,principal:'agent',kind:'agent',rights:['read']}],
    ['peer',{...owner,account:'peer',principal:'reviewer',rights:['read','approve']}],['outside',{...owner,account:'guest',principal:'guest',rights:['read']}]]);
  const source:FirstPartySource={...ref,context:structuredClone(folder),principal:'human',author:'owner',readers:['owner','peer'],
    title:'Shipping policy',content:'Keep freight on the railway.',decision:'Ship freight by rail.',why:'Lower transport costs.',
    classification:'routine',firstParty:true,createdAt:now-1000,state:'available'};
  const records=new Map([[ref.sourceId+'/1',{source,binding:sourceBinding(source)}]]);
  const audit:CompletedAudit={context:structuredClone(folder),startedAt:now-5000,completedAt:now-2000,expiresAt:now+60_000,
    status:'complete',outcomes:Array.from({length:9},(_,index)=>({id:'r'+index,sourceId:'past'+index,
      reviewer:'auditor',reviewerPrincipal:'auditor-id',authorPrincipal:'prior-author-id',reviewerKind:'human',authorized:true,author:'prior-author',at:now-3000,result:'approved'}))};
  const links:PinnedLink[]=[];
  const audits={read:(cutoff:number)=>cutoff>0?audit:undefined};
  const store=createDecisionStore(createAssessmentAdapter({
    ...(businessWorkspaces?{businessWorkspaces}:{}),
    resolve:proof=>sessions.get(proof),folder:()=>folder,audit:(_,cutoff)=>audits.read(cutoff),
    record:(_,version)=>records.get(version.sourceId+'/'+version.version),links:()=>links,
  }));
  const save=()=>store.capture('original',scope,capture);
  const read=()=>store.read('agent',request);
  return {store,folder,source,records,audit,audits,links,sessions,owner,read,save,now};
};

test('audit selection receives the source cutoff after a newer audit completes',()=>{
  const {audit,source,audits,save,read}=setup();
  const receipt=save();
  const later={...audit,completedAt:source.createdAt+1};
  audits.read=cutoff=>later.completedAt<cutoff?later:audit;
  expect(read().item?.receiptId).toBe(receipt.receiptId);
  audit.expiresAt=Date.now()-1;
  expect(read().item).toBeNull();
});

test('synthetic Auto requires a scoped completed audit and recovers the exact receipt through a fresh agent',async()=>{
  const {store,save,sessions,source}=setup();
  const receipt=save();
  expect(receipt.actor.kind).toBe('policy');
  const {audit}=store.inspect('original',scope,capture.operationKey);
  expect(audit.assessment.score).toBeCloseTo(0.70084,4);
  expect(audit.assessment.stamp?.inputDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(audit.assessment.stamp?.ruleRevision).toBe('wilson-95-v1');
  expect(audit.assessment.stamp?.assessedAt).toBeGreaterThan(source.createdAt);
  expect(audit.readers).toEqual(source.readers);
  expect(audit.author).toBe(source.principal);
  expect(save()).toEqual(receipt);
  sessions.delete('original');
  const answer=await store.ask('agent',request,'Why transport cargo by train?',await loadLocalEmbedder());
  expect(answer.item?.receiptId).toBe(receipt.receiptId);
  expect(answer.item?.why).toBe(source.why);
},15_000);

test('8 of 8 is below the business threshold, rejections and evidence requests count against it',()=>{
  for(const outcome of [undefined,'rejected','evidence_requested'] as const){
    const {audit,save,store,read}=setup();
    if(outcome){audit.outcomes[0]!.result=outcome;}else{audit.outcomes.pop();}
    expect(save().reason).toBe('below threshold');
    expect(store.inspect('original',scope,'capture').audit.assessment.score).toBeCloseTo(outcome?0.565:0.67558,3);
    expect(read().item).toBeNull();
  }
});

test('only three exact tuples use the business rule, other scopes require an explicit policy',()=>{
  const exercise=(replacement:Partial<typeof scope>,rule:Grant['policy']['rule'])=>{
    const {folder,owner,source,audit,records,store}=setup();
    Object.assign(folder,replacement);
    Object.assign(owner,replacement);
    Object.assign(source.context,replacement);
    Object.assign(audit.context,replacement);
    records.set('memo/1',{source,binding:sourceBinding(source)});
    owner.policy.rule=rule;
    return store.capture('original',{...scope,...replacement},capture);
  };
  for(const workspaceId of ['project-one','project-two','project-three']){
    expect(exercise({workspaceId},'december-business').state).toBe('approved');
    expect(exercise({workspaceId},{above:0}).state).toBe('held');
  }
  for(const replacement of [{workspaceId:'different'},{groupId:'different'},{installationId:'different'}]){
    expect(exercise(replacement,'december-business').state).toBe('held');
    expect(exercise(replacement,null).state).toBe('held');
    expect(exercise(replacement,{above:0.6}).state).toBe('approved');
    expect(exercise(replacement,{above:0.9}).state).toBe('held');
  }
});

test('only the current owner selection grants the reserved rule, regardless of fixture names',()=>{
  expect(setup(null).save().state).toBe('held');
  const generic=setup(null);
  generic.owner.policy.rule={above:0.6};
  expect(generic.save().state).toBe('approved');
  const installationId=crypto.randomUUID();
  const selected=Array.from({length:3},()=>({installationId,groupId:crypto.randomUUID(),workspaceId:crypto.randomUUID()}));
  const exercise=(target:typeof scope,rule:Grant['policy']['rule'],count=9)=>{
    const {store,owner,source,folder,records,audit}=setup(()=>selected);
    for(const item of [owner,folder,source.context,audit.context]){Object.assign(item,target);}
    owner.policy.rule=rule;
    audit.outcomes.length=count;
    records.set('memo/1',{source,binding:sourceBinding(source)});
    return store.capture('original',target,capture).state;
  };
  for(const target of selected){
    expect(exercise(target,'december-business')).toBe('approved');
    expect(exercise(target,'december-business',8)).toBe('held');
    expect(exercise(target,{above:0})).toBe('held');
    for(const key of ['installationId','groupId','workspaceId']){
      expect(exercise({...target,[key]:crypto.randomUUID()},'december-business')).toBe('held');
    }
  }
  expect(exercise(scope,'december-business')).toBe('held');
  expect(exercise(scope,{above:0.6})).toBe('approved');
});

test('malformed or unavailable project selections cannot supply an automatic rule or fallback',()=>{
  const valid=fixtureProjects(),tail=valid.slice(1);
  for(const rows of [[],tail,[...valid,scope],[scope,scope,scope],
    [{...scope,groupId:''},...tail],[{...scope,workspaceId:' '},...tail],
    [{...scope,installationId:'another'},...tail],[{...scope,extra:'unexpected'},...tail],
    [{...scope,workspaceId:' '+scope.workspaceId},...tail],[{...scope,workspaceId:'w'.repeat(201)},...tail],
    null,undefined,'missing',[scope,undefined,null]]){
    for(const rule of ['december-business',{above:0}] as const){
      const {save,owner,read}=setup(()=>rows as unknown as (typeof scope)[]);
      owner.policy.rule=rule;
      expect(save().state).toBe('held');
      expect(read().item).toBeNull();
    }
  }
  const broken=setup(()=>{throw new Error('unavailable');});
  expect(broken.save().state).toBe('held');
  broken.store.submit('original',scope,submit);
  const human=broken.store.approve('peer',scope,approve);
  expect(broken.read().item?.receiptId).toBe(human.receiptId);
});

test('project withdrawal during assessment stops Auto and restoration cannot release a prior hold',()=>{
  let selection=fixtureProjects();
  const held=setup(()=>selection);
  const withdraw=()=>{selection=selection.map(row=>({...row,groupId:'replaced'}));};
  held.audits.read=()=>{withdraw();return held.audit;};
  const receipt=held.save();
  expect(receipt.state).toBe('held');
  held.audits.read=()=>held.audit;
  selection=fixtureProjects();
  expect(held.save()).toEqual(receipt);
  expect(held.read().item).toBeNull();
  const accepted=setup(()=>selection);
  const approved=accepted.save();
  expect(accepted.read().item?.receiptId).toBe(approved.receiptId);
  accepted.audits.read=()=>{withdraw();return accepted.audit;};
  expect(accepted.read().item).toBeNull();
  expect(accepted.store.graph('agent',scope).nodes).toEqual([]);
});

test('bad audit chronology, substitution, repeated samples and non-independent outcomes hold',()=>{
  const cases:((a:CompletedAudit)=>void)[]=[
    a=>a.status='pending',a=>a.completedAt=Date.now()+1000,a=>a.startedAt=a.completedAt,
    a=>a.expiresAt=Date.now()-1,a=>a.outcomes[0]!.at=a.completedAt+1,
    a=>a.outcomes[0]!.at=a.startedAt-1,a=>a.outcomes[0]!.sourceId='memo',
    a=>a.outcomes[0]!.id=a.outcomes[1]!.id,a=>a.outcomes[0]!.sourceId=a.outcomes[1]!.sourceId,
    a=>a.outcomes[0]!.reviewer=a.outcomes[0]!.author,a=>a.outcomes[0]!.reviewer='owner',
    a=>a.outcomes[0]!.authorized=false,a=>a.outcomes[0]!.reviewerKind='agent',
    a=>a.outcomes[0]!.reviewerPrincipal='human',a=>a.outcomes[0]!.reviewerPrincipal='prior-author-id',
    a=>a.context.consent=false,a=>a.context.enabled=false,
    a=>a.context.folder='other',a=>a.context.policyRevision++,a=>a.context.category='other',
    a=>a.context.system='other',a=>a.context.audienceRevision++,a=>a.context.consentRevision++,
    a=>a.context.groupId='other',a=>a.context.installationId='other',a=>a.context.workspaceId='other',
    a=>a.context.readers.push('visitor'),
  ];
  for(const change of cases){
    const {audit,save,read}=setup();
    change(audit);
    expect(save().reason).toBe('unscored');
    expect(read().item).toBeNull();
  }
});

test('untrusted fields, changed source bytes, actor substitution and disabled scope cannot release a decision',()=>{
  for(const change of [{principal:'other'},{author:'other'},{version:2},{sourceId:'other'},{why:'different'},
    {content:'changed'},{readers:['owner']},{classification:'private'}]){
    const {source,save}=setup();
    Object.assign(source,change);
    expect(save).toThrow('denied');
  }
  for(const flag of ['consent','folder','policy','scope','classification','firstParty','createdAt'] as const){
    const {folder,owner,save,read,source,records}=setup();
    if(flag==='consent'){folder.consent=false;}
    if(flag==='folder'){folder.enabled=false;}
    if(flag==='policy'){owner.policy.rule=null;}
    if(flag==='scope'){owner.policy.enabled=false;}
    if(flag==='classification'){source.classification='unknown';}
    if(flag==='firstParty'){source.firstParty=false;}
    if(flag==='createdAt'){source.createdAt=Date.now()+100_000;}
    records.set('memo/1',{source,binding:sourceBinding(source)});
    expect(save().state).toBe('held');
    expect(read().item).toBeNull();
  }
  const {owner,store,save}=setup();
  owner.principal='substitute';
  expect(save).toThrow('denied');
  expect(()=>store.capture('original',scope,{...capture,...{score:1}})).toThrow('invalid');
});

test('loss of trusted Auto eligibility removes every disclosure without promoting a hold',async()=>{
  for(const change of ['score','expired','consent','folder','policy','audience','withdrawn','revision','source'] as const){
    const {store,audit,folder,source,save,read,owner}=setup();
    const receipt=save();
    const evidence={...ref,receiptId:receipt.receiptId};
    expect(store.read('agent',{...request,evidence}).item?.content).toBe(source.content);
    if(change==='score'){audit.outcomes.pop();}
    if(change==='expired'){audit.expiresAt=Date.now()-1;}
    if(change==='consent'){folder.consent=false;}
    if(change==='folder'){folder.enabled=false;}
    if(change==='policy'){owner.policy.enabled=false;}
    if(change==='audience'){folder.readers=['peer'];}
    if(change==='withdrawn'){source.state='withdrawn';}
    if(change==='revision'){folder.audienceRevision++;}
    if(change==='source'){source.content='substituted';}
    expect(read().item).toBeNull();
    expect(store.graph('agent',scope)).toEqual({nodes:[],links:[]});
    expect(()=>store.read('agent',{...request,evidence})).toThrow('stale');
    const result=await store.ask('agent',request,'Why transport cargo by train?',await loadLocalEmbedder());
    expect(result.item).toBeNull();
  }
},15_000);

test('SOC 2 human approval needs a current source and independent role but remains valid after audit expiry',async()=>{
  const {store,owner,read,audit,source,save,folder}=setup();
  owner.policy.requested='SOC 2';
  expect(save().state).toBe('held');
  store.submit('original',scope,submit);
  expect(read().item).toBeNull();
  expect(()=>store.approve('original',scope,approve)).toThrow('denied');
  expect(()=>store.approve('agent',scope,approve)).toThrow('denied');
  folder.consent=false;
  expect(()=>store.approve('peer',scope,approve)).toThrow('denied');
  folder.consent=true;
  const result=store.approve('peer',scope,approve);
  expect(result.actor.kind).toBe('human');
  audit.expiresAt=Date.now()-1;
  expect((await store.ask('agent',request,'Why transport cargo by train?',await loadLocalEmbedder())).item?.receiptId).toBe(result.receiptId);
  source.state='withdrawn';
  expect(read().item).toBeNull();
},15_000);

test('exceptions group only authorized current versions, and new confidence cannot release existing holds',()=>{
  const {store,records,source,save,read,audit}=setup();
  audit.status='pending';
  const first=save();
  for(const sourceId of ['second','third']){
    const next={...source,sourceId};
    records.set(sourceId+'/1',{source:next,binding:sourceBinding(next)});
    store.capture('original',scope,{sourceId,operationKey:sourceId,version:1});
  }
  expect(store.exceptions('original',scope)).toEqual([{reason:'unscored',count:3}]);
  expect(store.exceptions('outside',scope)).toEqual([]);
  expect(store.exceptions('peer',scope)).toEqual([]);
  expect(store.exceptions('agent',scope)).toEqual([]);
  store.submit('original',scope,submit);
  expect(store.exceptions('peer',scope)).toEqual([{reason:'independent review',count:1}]);
  audit.status='complete';
  expect(save()).toEqual(first);
  expect(read().item).toBeNull();
  source.state='withdrawn';
  expect(store.exceptions('peer',scope)).toEqual([]);
  expect(store.exceptions('original',scope)).toEqual([{reason:'unscored',count:2}]);
});

test('pinned graph checks both ends, tenant identity, receipt and version, preserving only current visible nodes',()=>{
  const {store,source,records,links,save}=setup();
  const from={...ref,receiptId:save().receiptId};
  const right={...source,sourceId:'right'};
  records.set('right/1',{source:right,binding:sourceBinding(right)});
  const to={sourceId:'right',version:1,receiptId:store.capture('original',scope,{...capture,operationKey:'right',sourceId:'right'}).receiptId};
  const link={...scope,from,to};
  links.push(link,{...link,installationId:'other'},{...link,groupId:'other'},{...link,workspaceId:'other'},
    {...link,from:{...from,receiptId:'stale'}},{...link,to:{...to,version:2}});
  const graph=()=>store.graph('agent',scope);
  expect(graph()).toEqual({nodes:[from,to],links:[{from,to}]});
  expect(store.graph('outside',scope)).toEqual({nodes:[],links:[]});
  source.state='withdrawn';
  expect(graph()).toEqual({nodes:[to],links:[]});
  source.state='available';
  right.state='disputed';
  expect(graph()).toEqual({nodes:[from],links:[]});
  right.state='available';
  const corrected={...source,version:2,why:'New rates.'};
  records.set('memo/2',{source:corrected,binding:sourceBinding(corrected)});
  const update={...capture,version:2,operationKey:'correction'};
  expect(store.capture('original',scope,update).state).toBe('held');
  expect(graph().links).toHaveLength(1);
  store.submit('original',scope,{...submit,version:2});
  const replacement=store.approve('peer',scope,{...approve,version:2});
  expect(replacement.supersedes).toBe(from.receiptId);
  expect(graph().links).toEqual([]);
  expect(()=>store.read('agent',{...request,evidence:from})).toThrow('stale');
});

test('an unavailable or malformed audit holds Auto without suppressing independent human decisions',()=>{
  for(const broken of [()=>{throw new Error('offline');},()=>({outcomes:undefined}),()=>({outcomes:'broken'}),()=>({outcomes:[null]})]){
    const {read,save,store,audit,audits,owner}=setup();
    audits.read=()=>({...audit,...broken()}) as unknown as CompletedAudit;
    expect(save().reason).toBe('unscored');
    expect(read().item).toBeNull();
    owner.policy.requested='SOC 2';
    store.submit('original',scope,submit);
    const decision=store.approve('peer',scope,approve);
    expect(read().item?.receiptId).toBe(decision.receiptId);
  }
});

test('loss of consent closes private inspection and changing the first-party record invalidates its binding',()=>{
  const {folder,source,store,save,read}=setup();
  save();
  folder.consent=false;
  expect(()=>store.inspect('original',scope,'capture')).toThrow('denied');
  expect(save).toThrow('denied');
  expect(()=>store.submit('original',scope,submit)).toThrow('denied');
  expect(read().item).toBeNull();
  folder.consent=true;
  expect(()=>store.inspect('original',scope,'submit')).toThrow('denied');
  source.context.consent=false;
  expect(read().item).toBeNull();
  expect(()=>store.inspect('original',scope,'capture')).toThrow('denied');
});

test('switch to SOC 2 requires explicit submission and one independent endorsement without a new version',async()=>{
  for(const retain of [true,false]){
    const {store,read,save,owner,audit}=setup();
    const auto=save();
    owner.policy.requested='SOC 2';
    if(!retain){owner.policy.rule=null;}
    const evidence={...ref,receiptId:auto.receiptId};
    expect(read().item).toBeNull();
    expect(store.graph('agent',scope).nodes).toEqual([]);
    expect(()=>store.read('agent',{...request,evidence})).toThrow('stale');
    expect((await store.ask('agent',request,'Why transport cargo by train?',await loadLocalEmbedder())).item).toBeNull();
    expect(store.exceptions('original',scope)).toEqual([{reason:'awaiting submission',count:1}]);
    expect(store.exceptions('peer',scope)).toEqual([]);
    expect(()=>store.approve('peer',scope,approve)).toThrow('conflict');
    const submitted=store.submit('original',scope,submit);
    expect(store.submit('original',scope,submit)).toEqual(submitted);
    expect(store.exceptions('peer',scope)).toEqual([{reason:'independent review',count:1}]);
    expect(()=>store.approve('original',scope,approve)).toThrow('denied');
    audit.status='pending';
    const human=store.approve('peer',scope,approve);
    expect(human.supersedes).toBe(auto.receiptId);
    expect(store.approve('peer',scope,approve)).toEqual(human);
    expect(()=>store.approve('peer',scope,{...approve,operationKey:'another'})).toThrow('conflict');
    expect(read().item).toMatchObject({version:1,receiptId:human.receiptId,actor:'human'});
    expect(store.inspect('original',scope,'capture').receipt).toEqual(auto);
    expect(store.exceptions('peer',scope)).toEqual([]);
  }
},15_000);

test('two authorized projects with colliding source IDs cannot lend graph edges or operation receipts',()=>{
  const {store,source,save,folder,owner,sessions,records,links,audit}=setup();
  const previous=save();
  const from={...ref,receiptId:previous.receiptId};
  const secondScope={...scope,workspaceId:'project-two'};
  const secondOwner={...owner,...secondScope};
  sessions.set('elsewhere',secondOwner);
  Object.assign(folder,secondScope);
  Object.assign(audit.context,secondScope);
  const other={...source,decision:'Different project.',context:structuredClone(folder)};
  records.set('memo/1',{source:other,binding:sourceBinding(other)});
  const second=store.capture('elsewhere',secondScope,capture);
  expect(second.receiptId).not.toBe(previous.receiptId);
  const to={...ref,receiptId:second.receiptId};
  links.push({...secondScope,from,to},{...scope,from:to,to});
  expect(store.graph('elsewhere',secondScope)).toEqual({nodes:[to],links:[]});
  expect(()=>store.read('elsewhere',{...request,workspaceId:secondScope.workspaceId,evidence:from})).toThrow('stale');
  expect(store.inspect('elsewhere',secondScope,'capture').receipt).toEqual(second);
  expect(store.graph('original',scope)).toEqual({nodes:[],links:[]});
});

test('returning to Auto cannot release or orphan a submitted endorsement',()=>{
  const {store,read,save,owner}=setup();
  const original=save();
  owner.policy.requested='SOC 2';
  store.submit('original',scope,submit);
  owner.policy.requested='Auto';
  expect(read().item).toBeNull();
  expect(store.graph('agent',scope)).toEqual({nodes:[],links:[]});
  expect(store.exceptions('peer',scope)).toEqual([{reason:'independent review',count:1}]);
  expect(()=>store.approve('original',scope,approve)).toThrow('denied');
  const human=store.approve('peer',scope,approve);
  expect(human.supersedes).toBe(original.receiptId);
  expect(read().item?.receiptId).toBe(human.receiptId);
  expect(store.exceptions('peer',scope)).toEqual([]);
});

test('zero approvals have exact score zero even for an explicit zero threshold',()=>{
  const {folder,owner,source,audit,records,store}=setup();
  const other={...scope,workspaceId:'distinct'};
  for(const target of [folder,owner,source.context,audit.context]){Object.assign(target,other);}
  owner.policy.rule={above:0};
  audit.outcomes=Array.from({length:11},(_,index)=>({...audit.outcomes[0]!,result:'rejected',id:'r'+index,sourceId:'other'+index}));
  records.set('memo/1',{source,binding:sourceBinding(source)});
  expect(store.capture('original',other,capture).state).toBe('held');
  expect(store.inspect('original',other,'capture').audit.assessment.score).toBe(0);
});

test('changing a registered creation time under the same version makes prior evidence stale',()=>{
  const {source,records,store,save,read}=setup();
  const original=save();
  source.createdAt+=1;
  records.set('memo/1',{source,binding:sourceBinding(source)});
  expect(read().item).toBeNull();
  expect(store.graph('agent',scope)).toEqual({nodes:[],links:[]});
  expect(()=>store.read('agent',{...request,evidence:{...ref,receiptId:original.receiptId}})).toThrow('stale');
  expect(save).toThrow('conflict');
});
