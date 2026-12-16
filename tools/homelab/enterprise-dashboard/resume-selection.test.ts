import {Database} from 'bun:sqlite';
import {test,expect} from 'bun:test';
import {chmodSync,copyFileSync,cpSync,linkSync,mkdirSync,mkdtempSync,renameSync,rmSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createAssessmentAdapter,sourceBinding,type Folder,type FirstPartySource,type CompletedAudit} from './resume-assessment.ts';
import type {Grant} from './resume.ts';
import {initializeSelection,openSelection,openSelectedEvidence,type SelectionLive} from './resume-selection.ts';

function household(){
 const base=mkdtempSync(join(tmpdir(),'selection-')),directory=join(base,'evidence'),authority=join(base,'retained');
 for(const dir of [directory,authority]){mkdirSync(dir,{mode:0o700});}
 const scope={installationId:'site',groupId:'household',workspaceId:'study'};
 const folder:Folder={...scope,folder:'notes',system:'local',category:'routine',enabled:true,consent:true,
  consentRevision:1,policyRevision:1,audienceRevision:1,readers:['user']};
 const grant:Grant={...scope,account:'user',principal:'app',device:'app',owner:'user',accountRevision:1,
  coverage:'complete',kind:'agent',rights:['read','capture'],policy:{revision:1,requested:'Auto',enabled:true,rule:{above:0.7}}};
 const now=Date.now();
 const source:FirstPartySource={context:folder,sourceId:'print',version:1,author:grant.account,principal:grant.principal,
  firstParty:true,title:'Invitations',decision:'Use kraft paper',why:'Less glare',content:'Use matte paper',
  readers:folder.readers,createdAt:now-2000,state:'available',classification:'routine'};
 const audit:CompletedAudit={context:folder,status:'complete',startedAt:now-6000,completedAt:now-3000,expiresAt:now+60000,
  outcomes:Array.from({length:20},(_,i)=>({id:'r'+i,sourceId:'s'+i,at:now-4000,author:'writer',authorPrincipal:'writer-id',
   reviewer:'reviewer',reviewerPrincipal:'reviewer-id',reviewerKind:'human',authorized:true,result:'approved'}))};
 const live:SelectionLive={folder:()=>folder,resolve:(proof,space)=>proof==='verified'&&space.groupId===scope.groupId&&
  space.workspaceId===scope.workspaceId?grant:undefined,
  permits:current=>current.principal===grant.principal&&current.accountRevision===grant.accountRevision,
  binding:()=>sourceBinding(source),auditCurrent:()=>true};
 const paths={authority,directory},initial=initializeSelection(paths,folder);
 return {base,paths,initial,live,folder,source,audit,grant,scope};
}
function exercise(work:(input:ReturnType<typeof household>)=>void){
 const fixture=household();
 try{work(fixture);}finally{rmSync(fixture.base,{recursive:true,force:true});}
}

test('the live business selection is independent of the restored source directory',()=>exercise(
 ({paths,initial,folder,source,audit,grant,live,scope})=>{
  const writer=openSelection(paths,folder,initial);
  const published=(()=>{try{return writer.publish(initial,{sources:[source],audits:[audit]});}finally{writer.close();}})();
  const rows=[scope,{...scope,workspaceId:'second'},{...scope,workspaceId:'third'}];
  grant.policy.rule='december-business';
  for(const present of [true,false,true]){
   live.businessWorkspaces=()=>present?rows:rows.slice(1);
   const reader=openSelectedEvidence(paths,folder,published,live);
   try{
    const authority=createAssessmentAdapter(reader.repository);
    expect(authority.resolve('verified',scope)?.policy.rule).toBe(present?'december-business':null);
    expect(authority.resolve('unverified',scope)).toBeUndefined();
    if(present){
     expect(authority.source(grant,source)?.assessment.score).toBeGreaterThan(0.7);
     live.businessWorkspaces=()=>{throw new Error('unavailable');};
     expect(authority.resolve('verified',scope)?.policy.rule).toBeNull();
     expect(authority.source(grant,source)?.assessment.score).toBeNull();
    }
   }finally{reader.close();}
  }
 }
));

test('only the selected revision is visible across restart, conflict and withdrawal',()=>exercise(
 ({paths,initial,folder,source,audit,grant,live,scope})=>{
  const a=openSelection(paths,folder,initial),b=openSelection(paths,folder,initial);
  try{
   const first=a.publish(initial,{sources:[source],audits:[audit]});
   expect(first.revision).toBe(1);
   expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
   expect(a.publish(first,{sources:[source]})).toEqual(first);
   expect(b.current()).toEqual(first);
   const correction={...source,version:2,why:'Less waste'};
   const staged=b.prepare(first,{withdraw:[source]});
   expect(b.current()).toEqual(first);
   const liveReader=openSelectedEvidence(paths,folder,first,live);
   try{
    const adapter=createAssessmentAdapter(liveReader.repository);
    expect(adapter.resolve('verified',scope)).toEqual(grant);
    expect(adapter.source(grant,source)?.assessment.score).toBeGreaterThan(0.7);
    const second=a.publish(first,{sources:[correction]});
    expect(second.revision).toBe(2);
    expect(staged).toThrow();
    expect(b.current()).toEqual(second);
    expect(adapter.source(grant,source)).toBeUndefined();
    expect(adapter.source(grant,correction)).toBeUndefined();
    live.binding=()=>sourceBinding(correction);
    expect(adapter.source(grant,correction)?.why).toBe('Less waste');
    expect(liveReader.locate(grant,folder.system,source.content)).toEqual({sourceId:'print',version:2});
    expect(b.publish(second,{withdraw:[correction]}).revision).toBe(3);
    expect(adapter.source(grant,correction)).toBeUndefined();
    expect(liveReader.locate(grant,folder.system,source.content)).toBeUndefined();
    const fresh=openSelectedEvidence(paths,folder,second,live);
    try{expect(fresh.repository.record(grant,correction)).toBeUndefined();}finally{fresh.close();}
   }finally{liveReader.close();}
  }finally{b.close();a.close();}
 }));


test('live grant, folder and independent binding are required on each disclosure',()=>exercise(
 ({paths,initial,live,folder,source,grant,audit,scope})=>{
  const writer=openSelection(paths,folder,initial);
  try{writer.publish(initial,{sources:[source],audits:[audit]});}finally{writer.close();}
  const reader=openSelectedEvidence(paths,folder,initial,live);
  try{
   const adapter=createAssessmentAdapter(reader.repository);
   expect(adapter.resolve('verified',{...scope,workspaceId:'other'})).toBeUndefined();
   expect(adapter.resolve('unknown',scope)).toBeUndefined();
   expect(adapter.source({...grant,accountRevision:2},source)).toBeUndefined();
   expect(adapter.source(grant,source)?.assessment.score).toBeGreaterThan(0.7);
   live.auditCurrent=()=>false;
   expect(adapter.source(grant,source)?.assessment.score).toBeNull();
   live.binding=()=>undefined;
   expect(adapter.source(grant,source)).toBeUndefined();
   expect(reader.locate(grant,folder.system,source.content)).toBeUndefined();
   live.binding=()=>sourceBinding(source);
   live.folder=()=>({...folder,consent:false});
   expect(adapter.source(grant,source)).toBeUndefined();
   live.folder=()=>folder;
   live.permits=()=>false;
   expect(adapter.resolve('verified',scope)).toBeUndefined();
   expect(reader.repository.folder(grant)).toBeUndefined();
   expect(adapter.source(grant,source)).toBeUndefined();
   expect(reader.locate(grant,folder.system,source.content)).toBeUndefined();
   let valid=true;
   live.permits=()=>valid;
   live.binding=()=>{valid=false;return sourceBinding(source);};
   expect(reader.repository.record(grant,source)).toBeUndefined();
  }finally{reader.close();}
 }));

test('an older authority or evidence copy cannot override a retained checkpoint',()=>exercise(
 ({paths,initial,folder,source,live,base})=>{
  const writer=openSelection(paths,folder,initial);
  let first;
  try{first=writer.publish(initial,{sources:[source]});}finally{writer.close();}
  const old={authority:join(base,'old-head'),directory:join(base,'old-store')};
  cpSync(paths.authority,old.authority,{recursive:true});
  cpSync(paths.directory,old.directory,{recursive:true});
  const next=openSelection(paths,folder,first);
  let second;
  try{second=next.publish(first,{withdraw:[source]});}finally{next.close();}
  for(const copy of [old,{...paths,authority:old.authority},{...paths,directory:old.directory}]){
   expect(()=>openSelectedEvidence(copy,folder,second,live)).toThrow();
  }
  expect(()=>openSelectedEvidence(paths,{...folder,groupId:'other'},second,live)).toThrow();
  expect(()=>openSelection(paths,folder,{...first,digest:'0'.repeat(64)})).toThrow();
  expect(()=>openSelection(paths,folder,{...second,revision:-1})).toThrow();
  expect(()=>initializeSelection(paths,folder)).toThrow();
  expect(()=>openSelection({...paths,authority:paths.directory},folder,second)).toThrow();
  const unknown=join(base,'unknown');
  mkdirSync(unknown,{mode:0o700});
  expect(()=>openSelectedEvidence({...paths,authority:unknown},folder,second,live)).toThrow();
  const separate=initializeSelection({...paths,authority:unknown},folder);
  expect(()=>openSelection(paths,folder,separate)).toThrow();
 }));

test('a reader closes on a replaced, linked or public selector',()=>exercise(
 ({paths,initial,folder,source,live,grant})=>{
  const writer=openSelection(paths,folder,initial);
  try{writer.publish(initial,{sources:[source]});}finally{writer.close();}
  const filename=join(paths.authority,'selection.sqlite'),other=filename+'.original';
  chmodSync(filename,0o644);
  expect(()=>openSelectedEvidence(paths,folder,initial,live)).toThrow();
  chmodSync(filename,0o600);
  const reader=openSelectedEvidence(paths,folder,initial,live);
  try{
   expect(reader.repository.record(grant,source)?.source.title).toBe('Invitations');
   renameSync(filename,other);
   copyFileSync(other,filename);
   expect(()=>reader.repository.record(grant,source)).toThrow();
  }finally{reader.close();}
  rmSync(filename);
  symlinkSync(other,filename);
  expect(()=>openSelection(paths,folder,initial)).toThrow();
  rmSync(filename);
  linkSync(other,filename);
  expect(()=>openSelection(paths,folder,initial)).toThrow();
 }));


test('an interrupted publisher and a restarted reader agree with the independent head',()=>exercise(
 ({paths,initial,folder,source,grant,live})=>{
  const worker=`
   const {openSelection,openSelectedEvidence}=await import(process.argv[1]);
   const {task,paths,folder,source,grant,checkpoint,binding}=await Bun.stdin.json();
   if(task==='read'){
    const r=openSelectedEvidence(paths,folder,checkpoint,{folder:()=>folder,resolve:()=>grant,
     permits:()=>true,binding:()=>binding,auditCurrent:()=>false});
    try{console.log(JSON.stringify({version:r.repository.record(grant,source)?.source.version??null}));}
    finally{r.close();}
   }else{
    const w=openSelection(paths,folder,checkpoint);
    try{
     const commit=w.prepare(checkpoint,{sources:[source]});
     if(task==='stop'){process.exit(17);}
     console.log(JSON.stringify(commit()));
    }finally{w.close();}
   }`;
  function visit(task:string,value:FirstPartySource,checkpoint:typeof initial){
   const child=Bun.spawnSync([process.execPath,'-e',worker,new URL('./resume-selection.ts',import.meta.url).pathname],
    {stdin:Buffer.from(JSON.stringify({task,paths,folder,grant,source:value,checkpoint,binding:sourceBinding(value)})),
     env:{PATH:process.env.PATH},stdout:'pipe',stderr:'pipe',timeout:5000});
   expect(child.exitCode).toBe(task==='stop'?17:0);
   if(task==='stop'){expect(child.stdout.length).toBe(0);return;}
   return JSON.parse(child.stdout.toString());
  }
  const first=visit('write',source,initial);
  expect(first.revision).toBe(1);
  const revised={...source,version:2,why:'More readable'};
  visit('stop',revised,first);
  expect(visit('read',source,initial)).toEqual({version:1});
  expect(visit('read',revised,initial)).toEqual({version:null});
  const second=visit('write',revised,first);
  expect(second.revision).toBe(2);
  expect(visit('read',source,first)).toEqual({version:null});
  expect(visit('read',revised,first)).toEqual({version:2});
  live.binding=()=>sourceBinding(revised);
  const reader=openSelectedEvidence(paths,folder,first,live);
  try{expect(reader.repository.record(grant,revised)?.source.why).toBe('More readable');}finally{reader.close();}
 }));


test('a lost response can be reconciled with the same previous point and exact publication',()=>exercise(
 ({paths,folder,initial,source,live,grant})=>{
  const writer=openSelection(paths,folder,initial);
  try{
   const first=writer.publish(initial,{sources:[source]});
   expect(writer.publish(initial,{sources:[source]})).toEqual(first);
   expect(()=>writer.publish(initial,{sources:[{...source,why:'different'}]})).toThrow();
   expect(writer.current()).toEqual(first);
   const second=writer.publish(first,{withdraw:[source]});
   expect(writer.publish(first,{withdraw:[source]})).toEqual(second);
   expect(()=>writer.publish(initial,{sources:[source]})).toThrow();
   const reader=openSelectedEvidence(paths,folder,second,live);
   try{expect(reader.repository.record(grant,source)).toBeUndefined();}finally{reader.close();}
  }finally{writer.close();}
 }));


test('a later valid snapshot from a different lineage cannot replace the retained chain',()=>exercise(
 ({base,paths,initial,folder,source,live,grant})=>{
  const clone={authority:join(base,'separate-authority'),directory:paths.directory};
  cpSync(paths.authority,clone.authority,{recursive:true});
  const original=openSelection(paths,folder,initial);
  let first,active;
  try{
   first=original.publish(initial,{sources:[source]});
   active=openSelectedEvidence(paths,folder,first,live);
   original.publish(first,{withdraw:[source]});
  }finally{original.close();}
  const other=openSelection(clone,folder,initial);
  let alternate;
  try{
   const different=other.publish(initial,{sources:[{...source,why:'different predecessor'}]});
   alternate=other.publish(different,{sources:[{...source,version:2,why:'other chain'}]});
  }finally{other.close();}
  const db=new Database(join(paths.authority,'selection.sqlite'),{readwrite:true,create:false,strict:true});
  try{db.query('UPDATE revisions SET digest=? WHERE revision=2').run(alternate.digest);}finally{db.close();}
  // A service may have started before the mixed copy, without reading a
  // decision yet. It must also verify the lineage before first disclosure.
  live.binding=()=>sourceBinding({...source,version:2,why:'other chain'});
  try{
   expect(()=>active.repository.record(grant,{sourceId:source.sourceId,version:2})).toThrow();
  }finally{active.close();}
  expect(()=>openSelection(paths,folder,first)).toThrow();
  expect(()=>openSelectedEvidence(paths,folder,first,live)).toThrow();
 }));


test('a source, consent or permission change during assessment stops the same read',()=>exercise(
 ({paths,initial,folder,grant,live,audit,source})=>{
  const writer=openSelection(paths,folder,initial);
  const first=writer.publish(initial,{sources:[source],audits:[audit]});
  const reader=openSelectedEvidence(paths,folder,first,live);
  try{
   const adapter=createAssessmentAdapter(reader.repository);
   const original={...live};
   for(const change of [
    ()=>{live.permits=()=>false;},
    ()=>{live.folder=()=>({...folder,consent:false});},
    ()=>{live.binding=()=>undefined;},
    ()=>{writer.publish(first,{withdraw:[source]});},
   ]){
    Object.assign(live,original);
    expect(adapter.source(grant,source)?.assessment.score).toBeGreaterThan(0.7);
    live.auditCurrent=()=>{change();return true;};
    expect(adapter.source(grant,source)).toBeUndefined();
   }
  }finally{reader.close();writer.close();}
 }));
