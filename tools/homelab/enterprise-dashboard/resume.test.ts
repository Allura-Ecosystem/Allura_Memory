import {loadLocalEmbedder} from '../../../foundation/src/embedding.ts';
import {test, expect} from 'bun:test';
import {createDecisionStore, type Grant, type Evidence, type PinnedLink} from './resume.ts';
import {validateResume,validateApps,type AppSummary} from './resume-contract.ts';

const scope={groupId:'studio',workspaceId:'project'};
const selection={sourceId:'memo',version:1,operationKey:'review'};
const capture={...selection,operationKey:'original'};
function setup(){
  const grant:Grant={...scope,installationId:'laptop',accountRevision:1,principal:'p1',account:'alex',
    device:'local',kind:'human',owner:'alex',rights:['capture','read','submit','approve'],coverage:'complete',
    policy:{revision:1,requested:'Auto',enabled:true,rule:'december-business'}};
  const source:Evidence={title:'Shipping agreement',content:'Use rail to cut costs.',decision:'Ship freight by rail.',
    why:'Lower transport costs.',readers:['alex','pat','sam'],author:'alex',state:'available',
    assessment:{score:0.71,classification:'routine',verified:true},folderEnabled:true};
  const sessions=new Map([['first',grant],['second',{...grant,device:'new'}],
    ['peer',{...grant,account:'pat',principal:'p2'}],['other',{...grant,account:'sam',principal:'p3'}]]);
  const sources=new Map([['memo/1',source]]);
  const links:PinnedLink[]=[];
  const store=createDecisionStore({
    links:()=>links,
    resolve:proof=>sessions.get(proof),
    source:(_,ref)=>sources.get(ref.sourceId+'/'+ref.version),
  });
  const read=(proof='first')=>store.read(proof,{...scope,requestId:'ask'});
  return {grant,source,sessions,sources,store,read,links};
}

test('a new proof can recover the exact automatic decision with different words',async()=>{
  const {sessions,store,read,sources,source}=setup();
  const receipt=store.capture('first',scope,capture);
  const audit=store.inspect('first',scope,capture.operationKey);
  expect(audit.receipt).toEqual(receipt);
  expect(audit.audit).toMatchObject({...scope,version:1,sourceId:'memo',author:'p1',account:'alex',device:'local',
    readers:source.readers,policy:{revision:1,rule:'december-business'},assessment:{score:0.71}});
  expect(audit.audit.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(audit.audit.eventId).toBeTruthy();
  audit.audit.readers.length=0;
  expect(store.inspect('first',scope,capture.operationKey).audit.readers).toEqual(source.readers);
  expect(()=>store.inspect('peer',scope,capture.operationKey)).toThrow('denied');
  expect(receipt.actor.kind).toBe('policy');
  sources.set('other/1',{...source,decision:'Select the new label.',why:'Cleaner layout.'});
  store.capture('first',scope,{...capture,operationKey:'later',sourceId:'other'});
  sessions.delete('first');
  expect(()=>read()).toThrow('denied');
  const model=await loadLocalEmbedder();
  const ask=(query:string)=>store.ask('second',{...scope,requestId:'question'},query,model);
  const item=(await ask('Why transport cargo by train?')).item!;
  expect(item.receiptId).toBe(receipt.receiptId);
  expect(item.version).toBe(1);
  expect(item.why).toBe(source.why);
  expect(item.sourceId).toBe('memo');
  expect(item).not.toHaveProperty('owner');
  expect((await ask('How many birds live on this island?')).item).toBeNull();
  expect(store.capture('second',scope,capture)).toEqual(receipt);
  expect(()=>store.capture('second',scope,{...capture,sourceId:'other'})).toThrow('conflict');
  expect(()=>store.capture('second',scope,{...capture,operationKey:'copy'})).toThrow('conflict');
},15_000);

test('revocations during inference hide the source or deny the whole result',async()=>{
  const {store,sessions,source}=setup();
  store.capture('first',scope,capture);
  const ask=(revoke:()=>void)=>store.ask('first',{...scope,requestId:'question'},'question',{
    async embed(){revoke();return [1,...Array(383).fill(0)];},
  });
  expect((await ask(()=>{source.readers=[];})).item).toBeNull();
  source.readers=['alex'];
  await expect(ask(()=>{sessions.delete('first');})).rejects.toThrow('denied');
});

test('caller cannot choose trust, actor, author, modes or workspace',()=>{
  const {store,source,read}=setup();
  source.assessment.score=0.2;
  const forged={...capture,mode:'Auto',score:1,author:'admin',principal:'admin'};
  expect(()=>store.capture('first',scope,forged)).toThrow('invalid');
  expect(()=>store.capture('first',{...scope,groupId:'elsewhere'},capture)).toThrow('denied');
  expect(()=>store.capture('first',{...scope,workspaceId:'elsewhere'},capture)).toThrow('denied');
  expect(read().item).toBeNull();
});

test('business threshold is strict, applies only to its own policy and requires trusted evidence',()=>{
  for(const score of [0.70,0,-1,1.01,NaN,Infinity,null]){
    const {source,store,read}=setup();
    source.assessment.score=score;
    expect(store.capture('first',scope,capture).state).toBe('held');
    expect(read().item).toBeNull();
  }
  for(const condition of ['folder','scope','restricted','unverified','unconfigured','other'] as const){
    const {source,grant,store,read}=setup();
    if(condition==='folder'){source.folderEnabled=false;}
    if(condition==='scope'){grant.policy.enabled=false;}
    if(condition==='restricted'){source.assessment.classification='restricted';}
    if(condition==='unverified'){source.assessment.verified=false;}
    if(condition==='unconfigured'){grant.policy.rule=null;}
    if(condition==='other'){grant.policy.rule={above:0.9};}
    expect(store.capture('first',scope,capture).state).toBe('held');
    expect(read().item).toBeNull();
  }
  const {source,grant,store}=setup();
  source.assessment.score=0.60;
  grant.policy.rule={above:0.5};
  expect(store.capture('first',scope,capture).state).toBe('approved');
});

test('SOC 2 requires exact submission, independent human approval and current rights',()=>{
  const {grant,store,sessions,source,read,sources}=setup();
  grant.policy.requested='SOC 2';
  const receipt=store.capture('first',scope,capture);
  expect(receipt.state).toBe('held');
  expect(()=>store.approve('peer',scope,selection)).toThrow();
  const submission=store.submit('first',scope,selection);
  expect(store.submit('first',scope,selection)).toEqual(submission);
  grant.policy.requested='Auto';
  grant.policy.revision++;
  expect(store.capture('second',scope,capture)).toEqual(receipt);
  expect(read().item).toBeNull();
  expect(()=>store.approve('second',scope,selection)).toThrow('denied');
  const peer=sessions.get('peer')!;
  peer.kind='agent';
  expect(()=>store.approve('peer',scope,selection)).toThrow('denied');
  peer.kind='human';
  peer.rights=['read'];
  expect(()=>store.approve('peer',scope,selection)).toThrow('denied');
  peer.rights=['approve','read'];
  sources.set('memo/2',{...source,decision:'Use the canal.'});
  store.capture('first',scope,{...capture,version:2,operationKey:'correction'});
  expect(()=>store.approve('peer',scope,selection)).toThrow('conflict');
  expect(store.submit('first',scope,selection)).toEqual(submission);
  expect(read().item).toBeNull();
  const version={...selection,version:2,operationKey:'review-2'};
  store.submit('first',scope,version);
  const receipt2=store.approve('peer',scope,version);
  expect(receipt2.actor.kind).toBe('human');
  expect(()=>store.approve('peer',scope,{...version,operationKey:'duplicate'})).toThrow('conflict');
  expect(store.approve('peer',scope,version)).toEqual(receipt2);
  expect(read().item?.decision).toBe('Use the canal.');
  expect(read().item?.receiptId).toBe(receipt2.receiptId);
});

test('owner and submitter are excluded independently, including a second principal',()=>{
  const {store,sessions,grant,source}=setup();
  grant.policy.requested='SOC 2';
  source.author='pat';
  sessions.get('peer')!.kind='agent';
  store.capture('peer',scope,capture);
  store.submit('peer',scope,selection);
  sessions.set('alias',{...sessions.get('peer')!,principal:'p4',kind:'human'});
  expect(()=>store.approve('first',scope,selection)).toThrow('denied');
  expect(()=>store.approve('alias',scope,selection)).toThrow('denied');
  expect(store.approve('other',scope,selection).state).toBe('approved');
});

test('pending correction preserves head, approval supersedes, exact read rechecks current visibility',()=>{
  const {store,source,sources,read,sessions}=setup();
  const first=store.capture('first',scope,capture);
  const open=()=>store.read('first',{...scope,requestId:'open',evidence:{sourceId:selection.sourceId,version:1,receiptId:first.receiptId}});
  expect(open().item?.content).toBe(source.content);
  expect(read().item).not.toHaveProperty('content');
  const correction={...source,decision:'Switch to trucks.'};
  sources.set('memo/2',correction);
  store.capture('first',scope,{...capture,version:2,operationKey:'update'});
  expect(read().item?.version).toBe(1);
  correction.state='disputed';
  expect(read().item).toBeNull();
  correction.state='available';
  const ref={...selection,version:2};
  store.submit('first',scope,ref);
  expect(store.approve('peer',scope,ref).supersedes).toBe(first.receiptId);
  expect(()=>open()).toThrow('stale');
  expect(read().item?.version).toBe(2);
  correction.state='disputed';
  expect(read().item).toBeNull();
  correction.state='withdrawn';
  expect(read().item).toBeNull();
  correction.state='available';
  correction.assessment.classification='restricted';
  expect(read().item).toBeNull();
  correction.assessment.classification='routine';
  correction.readers=['pat'];
  expect(read().item).toBeNull();
  sessions.get('peer')!.rights=[];
  expect(()=>read('peer')).toThrow('denied');
  expect(()=>read('stranger')).toThrow('denied');
});

test('changing source bytes under a version hides it and conflicts with replay',()=>{
  const {source,store,read}=setup();
  store.capture('first',scope,capture);
  source.content='changed';
  expect(read().item).toBeNull();
  expect(()=>store.capture('first',scope,capture)).toThrow('conflict');
});

test('wrong scope, late nonce, inconsistent or stale envelopes never validate',()=>{
  const {store,read}=setup();
  store.capture('first',scope,capture);
  const answer=read();
  const expected={...scope,requestId:'ask',installationId:'laptop',accountRevision:1};
  expect(validateResume(answer,expected)).toEqual(answer);
  for(const bad of [{workspaceId:'other'},{groupId:'other'},{requestId:'old'},{installationId:'other'},
    {accountRevision:2},{verifiedAt:new Date(Date.now()+30_000).toISOString()},{coverage:'empty'},{verifiedAt:'2001-01-01T00:00:00.000Z'},{effective:'unknown'},{requested:'SOC 2',effective:'SOC 2'},{effective:'Held'},
    {item:{...answer.item,state:'pending'}},{item:{...answer.item,content:'private'}},{item:{...answer.item,why:null}}]){
    expect(()=>validateResume({...answer,...bad},expected)).toThrow();
  }
});

test('a project recap returns the Home decision in a new session even if the older text is closer',async()=>{
  const {store,sessions,source,sources,read}=setup();
  store.capture('first',scope,capture);
  sources.set('latest/1',{...source,decision:'Keep the current service running.',why:'Recovery needs verification.',
    owner:'Operations',next:'Run the restore.',change:'Updated the dashboard.',blocker:'Review pending.'});
  const latest=store.capture('first',scope,{...capture,operationKey:'current',sourceId:'latest'});
  sources.set('draft/1',{...source,decision:'Where did we leave off?',assessment:{...source.assessment,score:null}});
  const draft=store.capture('first',scope,{...capture,operationKey:'private',sourceId:'draft'});
  expect(draft.state).toBe('held');
  sessions.delete('first');
  const request={...scope,requestId:'continue'};
  let calls=0;
  const model={async embed(text:string){
    calls++;
    return [text.startsWith('Keep')?0:1,...Array(383).fill(0)];
  }};
  const result=await store.ask('second',request,'Where did we leave off?',model);
  expect(result.item).toEqual(read('second').item);
  expect(result.item?.receiptId).toBe(latest.receiptId);
  expect(result.item).not.toHaveProperty('content');
  expect(calls).toBe(0);
  expect((await store.ask('second',request,'Where did we leave off with shipping?',model)).item?.sourceId).toBe('memo');
  expect(calls).toBe(3);
});

test('recap rechecks visibility, identity, coverage and native eligibility',async()=>{
  const {store,source,sessions,grant}=setup();
  const ask=(recheck?:()=>Promise<void>,filter?:()=>Promise<boolean>)=>store.ask(
    'first',{...scope,requestId:'continue'},'Where did we leave off?',{async embed(){return null;}},recheck,filter);
  expect((await ask()).item).toBeNull();
  store.capture('first',scope,capture);
  expect((await ask(undefined,async()=>true)).item).toBeNull(); // This entry has no native receipt.
  grant.coverage='partial';
  const partial=await ask();
  expect(partial.coverage).toBe('partial');
  expect(partial.item?.sourceId).toBe('memo');
  expect((await ask(async()=>{source.readers=[];})).item).toBeNull();
  await expect(ask(async()=>{sessions.delete('first');})).rejects.toThrow('denied');
});

test('an explicit SOC 2 recap needs the current independently approved version',async()=>{
  const {store,grant,sources,source}=setup();
  grant.policy.requested='SOC 2';
  const ask=()=>store.ask('second',{...scope,requestId:'continue'},'Where did we leave off?',{async embed(){return null;}});
  store.capture('first',scope,capture);
  store.submit('first',scope,selection);
  expect((await ask()).item).toBeNull();
  const approved=store.approve('peer',scope,selection);
  expect((await ask()).item).toMatchObject({receiptId:approved.receiptId,actor:'human'});
  const changed={...source,decision:'Use the canal.'};
  sources.set('memo/2',changed);
  store.capture('first',scope,{...capture,version:2,operationKey:'correction'});
  expect((await ask()).item).toMatchObject({receiptId:approved.receiptId,version:1,decision:source.decision});
  const update={...selection,version:2,operationKey:'review-next'};
  store.submit('first',scope,update);
  const replacement=store.approve('peer',scope,update);
  expect((await ask()).item).toMatchObject({receiptId:replacement.receiptId,version:2,decision:changed.decision});
  changed.state='withdrawn';
  expect((await ask()).item).toBeNull();
});

test('semantic relevance precedes recency, unlike Home',async()=>{
  const {store,source,sources,read}=setup();
  const first=store.capture('first',scope,capture);
  sources.set('later/1',{...source,decision:'Later and weaker.'});
  store.capture('first',scope,{...capture,operationKey:'later',sourceId:'later'});
  const result=await store.ask('first',{...scope,requestId:'search'},'question',{
    async embed(text){return [...(text.startsWith('Later')?[0.6,0.8]:[1,0]),...Array(382).fill(0)];},
  });
  expect(result.item?.receiptId).toBe(first.receiptId);
  expect(read().item?.sourceId).toBe('later');
});

test('a failed later vector never makes the first match definitive',async()=>{
  const {store,source,sources}=setup();
  store.capture('first',scope,capture);
  sources.set('later/1',{...source,decision:'Later candidate.'});
  store.capture('first',scope,{...capture,operationKey:'later',sourceId:'later'});
  let calls=0;
  const result=await store.ask('first',{...scope,requestId:'partial'},'question',{
    async embed(){return ++calls===3?null:[1,...Array(383).fill(0)];},
  });
  expect(calls).toBe(3);
  expect(result).toMatchObject({item:null,coverage:'partial'});
});

test('unrenderable app expiry never reaches Connections',()=>{
  const request={...scope,requestId:'test'};
  const summary:AppSummary={...request,installationId:'local',accountRevision:1,verifiedAt:new Date().toISOString(),
    observedAt:Date.now(),limit:25,occupied:1,system:false,rows:[{handle:'a'.repeat(64),rights:[],allowed:[],
      searchUnverified:false,canRetire:false,expiresAt:Date.now()+1000,nativeUntil:null,state:'unavailable',client:null}]};
  expect(validateApps(summary,request,'local',1)).toBe(summary);
  for(const expiry of [0,-1,8_640_000_000_000_001]){
    summary.rows[0]!.expiresAt=expiry;
    expect(()=>validateApps(summary,request,'local',1)).toThrow();
  }
});

test('source inspection binds each part of the citation independently',()=>{
  const {store}=setup();
  const {receiptId}=store.capture('first',scope,capture);
  const evidence={sourceId:'memo',version:1,receiptId};
  const input={...scope,requestId:'inspect',evidence};
  const result=store.read('first',input);
  const expected={...input,accountRevision:1,installationId:'laptop'};
  expect(validateResume(result,expected)).toEqual(result);
  for(const mismatch of [{sourceId:'different'},{version:2},{receiptId:'different'}]){
    expect(()=>store.read('first',{...input,evidence:{...evidence,...mismatch}})).toThrow('stale');
    expect(()=>validateResume({...result,item:{...result.item,...mismatch}},expected)).toThrow('stale');
  }
});

test('changing an authorized identity or its revision during ranking denies the entire result',async()=>{
  for(const change of [{principal:'another'},{account:'pat'},{accountRevision:2},{device:'rotated'},{installationId:'other'}]){
    const {store,sessions,grant}=setup();
    store.capture('first',scope,capture);
    await expect(store.ask('first',{...scope,requestId:'question'},'question',{
      async embed(){
        sessions.set('first',{...grant,...change});
        return [1,...Array(383).fill(0)];
      },
    })).rejects.toThrow('denied');
  }
});

test('a revoked source is never passed to the model after embedding the question',async()=>{
  const {store,source}=setup();
  store.capture('first',scope,capture);
  const seen:string[]=[];
  const answer=await store.ask('first',{...scope,requestId:'question'},'question',{
    async embed(text){
      seen.push(text);
      source.readers=[];
      return [1,...Array(383).fill(0)];
    },
  });
  expect(seen).toEqual(['question']);
  expect(answer.item).toBeNull();
});

test('exact approval retry after correction returns only the original receipt',()=>{
  const {store,source,sources,grant,read}=setup();
  grant.policy.requested='SOC 2';
  store.capture('first',scope,capture);
  store.submit('first',scope,selection);
  const original=store.approve('peer',scope,selection);
  sources.set('memo/2',{...source,decision:'New decision.'});
  store.capture('first',scope,{...capture,version:2,operationKey:'new'});
  expect(store.approve('peer',scope,selection)).toEqual(original);
  expect(()=>store.approve('peer',scope,{...selection,operationKey:'other'})).toThrow('conflict');
  expect(read().item?.receiptId).toBe(original.receiptId);
});

test('same-time decisions use serialized approval order before source ID',()=>{
  const {store,sources,source,read}=setup();
  const original=Date.prototype.toISOString;
  const fixed=new Date().toISOString();
  try{
    Date.prototype.toISOString=()=>fixed;
    store.capture('first',scope,capture);
    sources.set('z/1',{...source,decision:'Last decision.'});
    store.capture('first',scope,{...capture,sourceId:'z',operationKey:'after'});
    expect(read().item?.sourceId).toBe('z');
  }finally{Date.prototype.toISOString=original;}
});

test('ineligible correction cannot silently replace a readable decision',()=>{
  const {store,sources,source,read}=setup();
  const prior=store.capture('first',scope,capture);
  const correction={...source,assessment:{...source.assessment},decision:'Update.'};
  sources.set('memo/2',correction);
  const version={...selection,version:2};
  store.capture('first',scope,{...capture,version:2,operationKey:'new'});
  store.submit('first',scope,version);
  correction.assessment.verified=false;
  expect(()=>store.approve('peer',scope,version)).toThrow('denied');
  expect(read().item?.receiptId).toBe(prior.receiptId);
  correction.assessment.verified=true;
  correction.assessment.classification='restricted';
  expect(()=>store.approve('peer',scope,version)).toThrow('denied');
  expect(read().item?.receiptId).toBe(prior.receiptId);
});

test('an account alias of either the author or the submitter cannot independently review',()=>{
  const {grant,store,sessions}=setup();
  grant.policy.requested='SOC 2';
  store.capture('first',scope,capture);
  sessions.set('delegate',{...grant,principal:'submitter',kind:'agent'});
  store.submit('delegate',scope,selection);
  for(const principal of [grant.principal,'submitter']){
    sessions.set('alias',{...sessions.get('peer')!,principal});
    expect(store.exceptions('alias',scope)).toEqual([]);
    expect(()=>store.approve('alias',scope,selection)).toThrow('denied');
  }
  expect(store.approve('peer',scope,selection).state).toBe('approved');
});

test('pending correction with changed bytes suppresses a previously valid head',()=>{
  const {store,source,sources,read}=setup();
  store.capture('first',scope,capture);
  const correction={...source,decision:'Later.'};
  sources.set('memo/2',correction);
  store.capture('first',scope,{...capture,version:2,operationKey:'change'});
  expect(read().item?.version).toBe(1);
  correction.content='Other data';
  expect(read().item).toBeNull();
  expect(store.graph('first',scope).nodes).toEqual([]);
});

test('approved overview binds the current pair, unrelated decision and exact source without a body',()=>{
  const {store,source,sources,links,grant,read,sessions}=setup();
  function save(id:string){
    const ref={sourceId:id,version:1};
    sources.set(id+'/1',{...source,title:id,decision:'Decision for '+id});
    return {...ref,receiptId:store.capture('first',scope,{...ref,operationKey:id}).receiptId};
  }
  const from=save('memo'),to=save('related'),unlinked=save('other');
  const link={...scope,installationId:grant.installationId,from,to};
  links.push(link,link,{...link,from:unlinked,installationId:'other'},{...link,from:unlinked,groupId:'other'},
    {...link,from:unlinked,workspaceId:'other'},{...link,to:{...unlinked,version:2}},
    {...link,to:{...unlinked,receiptId:to.receiptId}},{...link,to:from});
  const request={...scope,requestId:'overview',overview:true} as const;
  const expected={...request,installationId:grant.installationId,accountRevision:grant.accountRevision};
  const browse=()=>validateResume(store.read('first',request),expected);
  const result=browse();
  expect(result.overview?.items).toHaveLength(3);
  expect(result.overview?.items[0]).toEqual(read().item!);
  expect(result.overview?.items[0]).toMatchObject(unlinked);
  expect(result.overview?.links).toEqual([{from,to}]);
  expect(result.overview?.items.every(item=>!Object.hasOwn(item,'content'))).toBe(true);
  expect(store.read('first',{...scope,requestId:'open',evidence:to}).item?.content).toBe(source.content);
  for(const field of ['requestId','groupId','accountRevision','workspaceId','installationId','coverage']){
    expect(()=>validateResume({...result,[field]:'wrong'},expected)).toThrow('stale');
  }
  const {items}=result.overview!;
  for(const patch of [{links:[{from,to:{...to,version:2}}]},{links:[{from,to:{...to,receiptId:from.receiptId}}]},
    {items:[items[0],...items]},{items:[{...items[0],content:'private'},...items.slice(1)]},{items:[items[0]]}]){
    expect(()=>validateResume({...result,overview:{...result.overview,...patch}},expected)).toThrow('stale');
  }
  expect(()=>store.read('first',{...request,evidence:from})).toThrow('invalid');
  sources.get('related/1')!.state='withdrawn';
  expect(browse().overview?.items).toHaveLength(2);
  expect(browse().overview?.links).toEqual([]);
  sources.get('related/1')!.state='available';
  sources.set('memo/2',{...source,title:'Corrected'});
  const next={sourceId:'memo',version:2};
  store.capture('first',scope,{...next,operationKey:'new'});
  store.submit('first',scope,{...next,operationKey:'send'});
  expect(browse().overview?.links).toHaveLength(1);
  store.approve('peer',scope,{...next,operationKey:'review'});
  expect(browse().overview?.links).toEqual([]);
  expect(browse().overview?.items[0]).toMatchObject(next);
  expect(()=>store.read('first',{...scope,requestId:'open',evidence:from})).toThrow('stale');
  sessions.delete('first');
  expect(browse).toThrow('denied');
});

test('bounded overviews report partial coverage whenever decisions or links are omitted',()=>{
  const {store,source,sources,links,grant}=setup();
  const request={...scope,overview:true,requestId:'bounded'} as const;
  const browse=()=>validateResume(store.read('first',request),{...request,installationId:grant.installationId,accountRevision:1});
  const add=(i:number)=>{
    const sourceId='note-'+i;
    sources.set(sourceId+'/1',source);
    return {sourceId,version:1,receiptId:store.capture('first',scope,{sourceId,version:1,operationKey:sourceId}).receiptId};
  };
  const refs=Array.from({length:8},(_,i)=>add(i));
  for(const from of refs){for(const to of refs){if(from!==to){links.push({...scope,installationId:grant.installationId,from,to});}}}
  expect(browse().coverage).toBe('partial');
  expect(browse().overview?.links).toHaveLength(40);
  links.length=0;
  expect(browse().coverage).toBe('complete');
  for(let i=8;i<21;i++){add(i);}
  expect(browse().coverage).toBe('partial');
  expect(browse().overview?.items).toHaveLength(20);
});
