// Server-only storage for one enrolled folder. The host owns the verified
// current head, live folder and grants. A directory listing is never authority.
import {closeSync,constants,fstatSync,fsyncSync,linkSync,lstatSync,openSync,readFileSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {sourceBinding,type CompletedAudit,type FirstPartySource,type Folder,type Repository} from './resume-assessment.ts';
import {validateCaptureSource,type Grant} from './resume.ts';
import type {ResumeVersion} from './resume-contract.ts';

type EvidenceBatch={sources?:FirstPartySource[];audits?:CompletedAudit[];withdraw?:ResumeVersion[]};
type StoredRow={source:FirstPartySource;binding:string};
type FolderSnapshot={format:1;folder:Folder;previous:string|null;records:string[];audits:string[]};
const snapshotLimit=32*1024*1024;
const evidenceDigest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function evidenceCheck(value:unknown):asserts value{if(!value){throw new Error('invalid_folder_evidence');}}
function evidenceDirectory(path:string){
 const st=lstatSync(path);
 evidenceCheck(realpathSync(path)===path&&st.isDirectory()&&(st.mode&0o077)===0&&st.uid===process.getuid!());
}
function readEvidenceObject<T>(directory:string,pin:string):T{
 evidenceDirectory(directory);
 evidenceCheck(/^[a-f0-9]{64}$/.test(pin));
 const fd=openSync(join(directory,pin),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const st=fstatSync(fd);
  evidenceCheck(st.isFile()&&st.uid===process.getuid!()&&(st.mode&0o077)===0&&st.size>0&&st.size<=snapshotLimit);
  const bytes=readFileSync(fd);
  evidenceCheck(bytes.length===st.size&&evidenceDigest(bytes)===pin);
  return JSON.parse(bytes.toString('utf8')) as T;
 }finally{closeSync(fd);}
}
function evidenceFields(input:object,allowed:string){
 const keys=new Set(allowed.split(' '));
 evidenceCheck(Object.keys(input).every(key=>keys.has(key)));
}
function validFolder(folder:Folder){
 evidenceFields(folder,'installationId groupId workspaceId folder system category policyRevision audienceRevision consentRevision readers enabled consent');
 evidenceCheck(folder.consent===true&&folder.enabled===true&&Array.isArray(folder.readers)&&folder.readers.length&&
  new Set(folder.readers).size===folder.readers.length&&
  [folder.groupId,folder.workspaceId,folder.installationId,folder.system,folder.folder,folder.category,...folder.readers]
   .every(v=>typeof v==='string'&&v.trim()&&v.length<=200)&&
  [folder.policyRevision,folder.audienceRevision,folder.consentRevision].every(v=>Number.isSafeInteger(v)&&v>0));
}

// Only a trusted importer may stage verified facts. Publishing the digest
// via a compare-and-set against previous is a separate host operation.
export function stageEvidence(directory:string,folder:Folder,previous:string|null,batch:EvidenceBatch){
 evidenceDirectory(directory);
 validFolder(folder);
 const data:FolderSnapshot=previous===null?{format:1,folder,previous,records:[],audits:[]}:readEvidence(directory,previous);
 evidenceCheck(isDeepStrictEqual(data.folder,folder));
 const rows=evidenceRows(directory,data);
 const before=JSON.stringify([data.records,data.audits]);
 const changed=new Set<string>();
 // Validate all staged inputs before writing any new object.
 const pending=new Map<string,object>();
 function prepare(value:object){
  const key=evidenceDigest(Buffer.from(JSON.stringify(value)));
  pending.set(key,value);
  return key;
 }
 for(const source of batch.sources??[]){
  evidenceFields(source,'sourceId version title decision why owner next change blocker content author readers state context principal classification firstParty createdAt');
  evidenceCheck(isDeepStrictEqual(source.context,folder)&&isDeepStrictEqual(source.readers,folder.readers)&&
   source.firstParty===true&&source.state==='available'&&Number.isSafeInteger(source.createdAt)&&source.createdAt>0&&source.createdAt<=Date.now()&&
   [source.sourceId,source.author,source.principal].every(v=>typeof v==='string'&&v.trim()&&v.length<=200)&&
   ['routine','sensitive','restricted','private','unknown'].includes(source.classification));
  validateCaptureSource({...source,folderEnabled:true,assessment:{score:null,verified:false,classification:source.classification}});
  const prior=rows.get(source.sourceId)?.row;
  if(prior&&isDeepStrictEqual(prior.source,source)){continue;}
  evidenceCheck(source.version===(prior?.source.version??0)+1&&(!prior||source.createdAt>=prior.source.createdAt));
  evidenceCheck(!changed.has(source.sourceId));
  changed.add(source.sourceId);
  const row={source,binding:sourceBinding(source)};
  rows.set(source.sourceId,{row,key:prepare(row)});
 }
 for(const ref of batch.withdraw??[]){
  const row=rows.get(ref.sourceId)?.row;
  evidenceCheck(row&&row.source.version===ref.version);
  evidenceCheck(!changed.has(ref.sourceId));
  if(row.source.state==='withdrawn'){continue;}
  row.source={...row.source,state:'withdrawn'};
  rows.set(ref.sourceId,{row,key:prepare(row)});
 }
 for(const audit of batch.audits??[]){
  evidenceFields(audit,'context startedAt completedAt expiresAt status outcomes');
  evidenceCheck(Number.isSafeInteger(audit.startedAt)&&audit.startedAt>0&&Number.isSafeInteger(audit.expiresAt)&&
   audit.startedAt<audit.completedAt&&audit.expiresAt>audit.completedAt);
  evidenceCheck(audit.status==='complete'&&isDeepStrictEqual(audit.context,folder)&&
   Number.isSafeInteger(audit.completedAt)&&audit.completedAt>0&&audit.completedAt<=Date.now()&&Array.isArray(audit.outcomes));
  for(const outcome of audit.outcomes){
   evidenceFields(outcome,'id sourceId reviewer reviewerPrincipal authorPrincipal reviewerKind authorized author at result');
   evidenceCheck([outcome.id,outcome.sourceId,outcome.reviewer,outcome.reviewerPrincipal,outcome.authorPrincipal,outcome.author]
    .every(v=>typeof v==='string'&&v.trim()&&v.length<=200)&&Number.isSafeInteger(outcome.at)&&
    typeof outcome.authorized==='boolean'&&['human','agent'].includes(outcome.reviewerKind)&&
    ['approved','rejected','evidence_requested'].includes(outcome.result));
  }
  const last=data.audits.at(-1);
  const prior=last?(pending.get(last) as CompletedAudit|undefined)??readEvidenceObject<CompletedAudit>(directory,last):undefined;
  if(prior&&isDeepStrictEqual(prior,audit)){continue;}
  evidenceCheck(!prior||audit.completedAt>prior.completedAt);
  data.audits.push(prepare(audit));
 }
 data.records=[...rows.values()].map(item=>item.key);
 if(previous&&JSON.stringify([data.records,data.audits])===before){return previous;}
 data.previous=previous;
 for(const [key,value] of pending){evidenceCheck(storeEvidenceObject(directory,value)===key);}
 return storeEvidenceObject(directory,data);
}

function storeEvidenceObject(directory:string,data:object){
 const bytes=Buffer.from(JSON.stringify(data));
 evidenceCheck(bytes.length<=snapshotLimit&&isDeepStrictEqual(JSON.parse(bytes.toString('utf8')),data));
 const pin=evidenceDigest(bytes),target=join(directory,pin),temp=join(directory,'.'+randomUUID());
 const file=openSync(temp,'wx',0o600);
 try{
  try{writeFileSync(file,bytes);fsyncSync(file);}finally{closeSync(file);}
  try{linkSync(temp,target);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST'){throw error;}}
 }finally{unlinkSync(temp);}
 const dir=openSync(directory,constants.O_DIRECTORY|constants.O_RDONLY|constants.O_NOFOLLOW);
 try{fsyncSync(dir);}finally{closeSync(dir);}
 readEvidenceObject(directory,pin);
 return pin;
}

function readEvidence(directory:string,pin:string){
 const data=readEvidenceObject<FolderSnapshot>(directory,pin);
 evidenceCheck(data.format===1&&Array.isArray(data.records)&&Array.isArray(data.audits));
 return data;
}
function evidenceRows(directory:string,data:FolderSnapshot){
 const rows=new Map<string,{row:StoredRow;key:string}>();
 for(const key of data.records){
  const row=readEvidenceObject<StoredRow>(directory,key);
  evidenceCheck(!rows.has(row.source.sourceId)&&isDeepStrictEqual(row.source.context,data.folder)&&
   row.binding===sourceBinding(row.source));
  rows.set(row.source.sourceId,{row,key});
 }
 return rows;
}

// Offline inspection of a quiescent copy. Start from the trusted external
// digest. Never fall back to an older file on a missing or corrupt object.
export function verifyEvidenceHistory(directory:string,folder:Folder,pin:string,descending?:readonly string[]){
 evidenceCheck(typeof pin==='string'&&/^[a-f0-9]{64}$/.test(pin));
 validFolder(folder);
 const snapshots=new Set<string>(),versions=new Map<string,string>(),audits=new Set<string>();
 let current:string|null=pin,withdrawn=0;
 const checked=new Set<string>();
 while(current!==null){
  evidenceCheck(!snapshots.has(current)&&(!descending||descending[snapshots.size]===current));
  snapshots.add(current);
  const data:FolderSnapshot=readEvidence(directory,current);
  evidenceCheck(isDeepStrictEqual(data.folder,folder));
  for(const key of data.records){
   if(checked.has(key)){continue;}
   const {source,binding}=readEvidenceObject<StoredRow>(directory,key);
   const id=JSON.stringify([source.sourceId,source.version]);
   evidenceCheck(isDeepStrictEqual(source.context,folder)&&sourceBinding(source)===binding&&
    (!versions.has(id)||versions.get(id)===binding));
   versions.set(id,binding);
   if(source.state==='withdrawn'){withdrawn++;}
   checked.add(key);
  }
  for(const key of data.audits){
   if(audits.has(key)){continue;}
   const audit=readEvidenceObject<CompletedAudit>(directory,key);
   evidenceCheck(isDeepStrictEqual(audit.context,folder));
   audits.add(key);
  }
  current=data.previous;
 }
 evidenceCheck(!descending||descending.length===snapshots.size);
 return {snapshots:snapshots.size,versions:versions.size,withdrawn,audits:audits.size};
}

export function openEvidence(directory:string,current:()=>string|undefined,active:()=>Folder|undefined,resolve:Repository['resolve']){
 let cached:{pin:string;data:FolderSnapshot;rows:ReturnType<typeof evidenceRows>;audits:CompletedAudit[]}|undefined;
 function live(){
  const pin=current(),folder=active();
  if(!pin||!folder?.enabled||!folder.consent){return;}
  if(cached?.pin!==pin){
   const data=readEvidence(directory,pin);
   if(!isDeepStrictEqual(data.folder,folder)){return;}
   // A live reader can miss several batches. Only advance along the same
   // chain. Cold starts require the independently retained current digest.
   if(cached){
    let parent=data.previous;
    const seen=new Set<string>([pin]);
    while(parent!==cached.pin){
     evidenceCheck(parent!==null&&!seen.has(parent));
     seen.add(parent);
     const earlier=readEvidence(directory,parent);
     evidenceCheck(isDeepStrictEqual(earlier.folder,folder));
     parent=earlier.previous;
    }
   }
   const rows=evidenceRows(directory,data);
   const audits=data.audits.map(key=>readEvidenceObject<CompletedAudit>(directory,key));
   if(current()!==pin||!isDeepStrictEqual(active(),folder)){return;}
   cached={pin,data,rows,audits};
  }
  if(current()===pin&&isDeepStrictEqual(cached.data.folder,folder)){return cached;}
 }
 function permitted(grant:Grant){
  const view=live(),f=view?.data.folder;
  if(f&&f.installationId===grant.installationId&&f.groupId===grant.groupId&&f.workspaceId===grant.workspaceId&&
    f.readers.includes(grant.account)&&grant.rights.includes('read')){return view;}
 }
 const repository:Repository={
  resolve,
  folder(grant){const view=permitted(grant);return view&&structuredClone(view.data.folder);},
  record(grant,ref){
   const row=permitted(grant)?.rows.get(ref.sourceId)?.row;
   if(row?.source.state==='available'&&row.source.version===ref.version){return structuredClone(row);}
  },
  audit(folder,before){
   const view=live();
   if(!view||!isDeepStrictEqual(view.data.folder,folder)){return;}
   for(let i=view.audits.length-1;i>=0;i--){
    const audit=view.audits[i]!;
    if(audit.completedAt<before){return structuredClone(audit);}
   }
  },
 };
 function locate(grant:Grant,provider:string,content:string){
  const view=permitted(grant);
  if(!view||provider!==view.data.folder.system||!grant.rights.includes('capture')){return;}
  let ref:ResumeVersion|undefined;
  for(const {row:{source}} of view.rows.values()){
   if(source.state!=='available'||source.content!==content){continue;}
   if(ref){return;}
   ref={sourceId:source.sourceId,version:source.version};
  }
  return ref;
 }
 return {repository,locate};
}

export function verifyEvidenceLocation(directory:string,folder:Folder){
 evidenceDirectory(directory);
 validFolder(folder);
}
