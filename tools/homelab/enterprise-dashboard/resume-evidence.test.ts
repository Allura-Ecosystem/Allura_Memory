import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createAssessmentAdapter,type Folder,type FirstPartySource,type CompletedAudit} from './resume-assessment.ts';
import {type Grant} from './resume.ts';
import {stageEvidence,openEvidence,verifyEvidenceHistory} from './resume-evidence.ts';

function exercise(run:(input:ReturnType<typeof fixture>)=>void){
 const directory=mkdtempSync(join(tmpdir(),'allura-folder-'));
 try{run(fixture(directory));}finally{rmSync(directory,{recursive:true,force:true});}
}
function fixture(directory:string){
 const partition={groupId:'group',workspaceId:'workspace',installationId:'site'};
 const grant:Grant={...partition,principal:'device',device:'device',account:'owner',owner:'owner',accountRevision:1,
  coverage:'complete',kind:'agent',rights:['read','capture'],policy:{revision:1,requested:'Auto',enabled:true,rule:{above:0.75}}};
 const folder:Folder={...partition,folder:'notes',system:'archive',category:'routine',policyRevision:1,audienceRevision:1,
  consentRevision:1,enabled:true,consent:true,readers:['owner']};
 const now=Date.now();
 const source:FirstPartySource={sourceId:'one',version:1,decision:'Take the train',title:'Trip',why:'Avoid traffic',
  principal:grant.principal,author:grant.account,content:'Travel by rail',context:folder,createdAt:now-1000,
  classification:'routine',state:'available',firstParty:true,readers:folder.readers};
 const audit:CompletedAudit={context:folder,startedAt:now-5000,completedAt:now-2000,expiresAt:now+60000,status:'complete',
  outcomes:Array.from({length:20},(_,i)=>({id:'receipt-'+i,sourceId:'prior-'+i,author:'writer',authorPrincipal:'writer-id',
   reviewer:'other',reviewerKind:'human',reviewerPrincipal:'other-id',authorized:true,at:now-3000,result:'approved'}))};
 const head=stageEvidence(directory,folder,null,{sources:[source],audits:[audit]});
 let current:string|undefined=head;
 const open=()=>openEvidence(directory,()=>current,()=>folder,proof=>proof==='device'?grant:undefined);
 return {directory,folder,grant,source,head,open,audit,select:(pin?:string)=>{current=pin;}};
}
test('fresh reader restores exact first-party evidence and audit, with live grant checks',()=>exercise(({grant,source,open,select,head,folder})=>{
 const {repository,locate}=open();
 const ref={sourceId:'one',version:1};
 expect(locate(grant,'archive',source.content)).toEqual(ref);
 expect(locate(grant,'other',source.content)).toBeUndefined();
 expect(locate(grant,'archive',source.content+' ')).toBeUndefined();
 const provider=createAssessmentAdapter(open().repository);
 expect(provider.source(grant,ref)?.assessment.score).toBeGreaterThan(0.75);
 const copy=repository.record(grant,ref)!;
 copy.source.why='wrong';
 expect(repository.record(grant,ref)?.source.why).toBe(source.why);
 for(const changed of [{account:'other'},{workspaceId:'other'},{groupId:'other'},{installationId:'other'},{rights:[]}]){
  expect(repository.record({...grant,...changed},ref)).toBeUndefined();
 }
 select();
 expect(repository.record(grant,ref)).toBeUndefined();
 select(head);
 folder.enabled=false;
 expect(repository.record(grant,ref)).toBeUndefined();
}));
test('conflicting versions and ambiguous matches never replace the original decision',()=>exercise(({directory,folder,grant,source,head,open,select})=>{
 const {repository,locate}=open();
 expect(()=>stageEvidence(directory,folder,head,{sources:[{...source,why:'changed'}]})).toThrow();
 expect(()=>stageEvidence(directory,folder,head,{sources:[{...source,version:3}]})).toThrow();
 expect(()=>stageEvidence(directory,folder,head,{sources:[{...source,context:{...folder,workspaceId:'elsewhere'}}]})).toThrow();
 const duplicate=stageEvidence(directory,folder,head,{sources:[{...source,sourceId:'two'}]});
 select(duplicate);
 expect(locate(grant,'archive',source.content)).toBeUndefined();
 const corrected=stageEvidence(directory,folder,duplicate,{sources:[{...source,version:2,why:'Faster',createdAt:Date.now()}]});
 select(corrected);
 expect(repository.record(grant,source)).toBeUndefined();
 expect(repository.record(grant,{sourceId:'one',version:2})?.source.why).toBe('Faster');
 select(stageEvidence(directory,folder,corrected,{withdraw:[{sourceId:'one',version:2}]}));
 expect(repository.record(grant,{sourceId:'one',version:2})).toBeUndefined();
}));
test('missing audit keeps Auto unscored and a mismatched head cannot restore evidence',()=>exercise(({directory,folder,grant,source,head,open,select})=>{
 const empty=stageEvidence(directory,folder,null,{sources:[source]});
 select(empty);
 expect(createAssessmentAdapter(open().repository).source(grant,source)?.assessment.score).toBeNull();
 select(head);
 chmodSync(join(directory,head),0o600);
 writeFileSync(join(directory,head),'{}');
 expect(()=>open().repository.record(grant,source)).toThrow();
}));
test('recovery checks every version and retry preserves the same head',()=>exercise(({directory,folder,source,audit,head})=>{
 expect(stageEvidence(directory,folder,head,{sources:[source],audits:[audit]})).toBe(head);
 const corrected=stageEvidence(directory,folder,head,{sources:[{...source,version:2,why:'Updated'}]});
 const withdrawn=stageEvidence(directory,folder,corrected,{withdraw:[{sourceId:'one',version:2}]});
 expect(verifyEvidenceHistory(directory,folder,withdrawn)).toEqual({snapshots:3,versions:2,withdrawn:1,audits:1});
 expect(()=>verifyEvidenceHistory(directory,{...folder,workspaceId:'different'},withdrawn)).toThrow();
 rmSync(join(directory,head));
 expect(()=>verifyEvidenceHistory(directory,folder,withdrawn)).toThrow();
}));
test('no transient credentials or score may be attached to a source or outcome',()=>exercise(({directory,folder,source,audit})=>{
 const extra={...source,token:'unexpected'};
 expect(()=>stageEvidence(directory,folder,null,{sources:[extra]})).toThrow();
 const invalid={...audit,outcomes:[{...audit.outcomes[0]!,score:1}]};
 expect(()=>stageEvidence(directory,folder,null,{audits:[invalid]})).toThrow();
}));
test('the provider rechecks readership and current source during an active process',()=>exercise(({open,head,directory,folder,source,grant,select})=>{
 const {repository,locate}=open();
 expect(repository.record(grant,source)?.source).toEqual(source);
 folder.readers=['elsewhere'];
 expect(repository.record(grant,source)).toBeUndefined();
 folder.readers=['owner'];
 const pin=stageEvidence(directory,folder,head,{withdraw:[source]});
 select(pin);
 expect(repository.record(grant,source)).toBeUndefined();
 expect(locate(grant,'archive',source.content)).toBeUndefined();
}));
test('a stale host update cannot resurrect a withdrawal in a running reader',()=>exercise(({open,head,directory,folder,source,select,grant})=>{
 const {repository}=open();
 expect(repository.record(grant,source)?.source).toEqual(source);
 const latest=stageEvidence(directory,folder,head,{withdraw:[source]});
 select(latest);
 expect(repository.record(grant,source)).toBeUndefined();
 select(head);
 expect(()=>repository.record(grant,source)).toThrow();
 select(latest);
 expect(repository.record(grant,source)).toBeUndefined();
}));
test('the history check requires an external head even if files are present',()=>exercise(({directory,folder})=>{
 expect(()=>verifyEvidenceHistory(directory,folder,null as unknown as string)).toThrow();
}));
