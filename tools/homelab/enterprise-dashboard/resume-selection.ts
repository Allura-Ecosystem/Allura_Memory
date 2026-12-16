// Server-side only. The selection is retained outside any restorable source
// directory. A host supplies an independent minimum checkpoint on recovery.
import {Database as SelectionDatabase} from 'bun:sqlite';
import {closeSync,constants,fsyncSync,lstatSync,openSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {openEvidence,stageEvidence,verifyEvidenceHistory,verifyEvidenceLocation} from './resume-evidence.ts';
import type {Folder,CompletedAudit,Repository} from './resume-assessment.ts';
import type {Grant} from './resume.ts';
import type {ResumeVersion} from './resume-contract.ts';

type Locations={authority:string;directory:string};
export type SelectionPoint={authorityId:string;revision:number;digest:string|null};
type Changes=Parameters<typeof stageEvidence>[3];
export type SelectionLive=Pick<Repository,'businessWorkspaces'>&{
 folder:()=>Folder|undefined;
 resolve:Repository['resolve'];
 permits:(grant:Grant)=>boolean;
 binding:(ref:ResumeVersion)=>string|undefined;
 auditCurrent:(audit:CompletedAudit)=>boolean;
};
function selectionCheck(value:unknown):asserts value{
 if(!value){throw new Error('evidence_selection_unavailable');}
}
function selectionLocation({authority,directory}:Locations,folder:Folder){
 verifyEvidenceLocation(directory,folder);
 verifyEvidenceLocation(authority,folder);
 selectionCheck(authority!==directory&&!directory.startsWith(authority+'/')&&!authority.startsWith(directory+'/'));
 return join(authority,'selection.sqlite');
}
function selectionIdentity(path:string){
 const st=lstatSync(path,{bigint:true});
 selectionCheck(st.isFile()&&st.uid===BigInt(process.getuid!())&&(st.mode&0o077n)===0n&&st.nlink===1n);
 return [st.dev,st.ino].join('/');
}
function selectionScope(f:Folder){
 return createHash('sha256').update(JSON.stringify([f.installationId,f.groupId,f.workspaceId,f.folder,f.system,
  f.category,f.policyRevision,f.audienceRevision,f.consentRevision,f.readers])).digest('hex');
}
function selectionPoint(point:SelectionPoint){
 selectionCheck(typeof point.authorityId==='string'&&point.authorityId.length===36&&Number.isSafeInteger(point.revision)&&
  point.revision>=0&&(point.revision===0?point.digest===null:typeof point.digest==='string'&&/^[a-f0-9]{64}$/.test(point.digest)));
}
export function initializeSelection(paths:Locations,folder:Folder):SelectionPoint{
 const path=selectionLocation(paths,folder);
 closeSync(openSync(path,'wx',0o600));
 const identity=selectionIdentity(path),authorityId=randomUUID();
 const db=new SelectionDatabase(path,{create:false,readwrite:true,strict:true});
 try{
  selectionCheck(identity===selectionIdentity(path));
  db.exec('PRAGMA synchronous=FULL');
  db.transaction(()=>{
   db.exec(`CREATE TABLE enrollment (id INTEGER PRIMARY KEY CHECK(id=1),authority TEXT NOT NULL,scope TEXT NOT NULL) STRICT;
    CREATE TABLE revisions (revision INTEGER PRIMARY KEY CHECK(revision>=0),digest TEXT UNIQUE,
      CHECK((revision=0 AND digest IS NULL) OR (revision>0 AND digest IS NOT NULL AND length(digest)=64))) STRICT`);
   db.query('INSERT INTO enrollment VALUES (1,?,?)').run(authorityId,selectionScope(folder));
   db.query('INSERT INTO revisions VALUES (0,NULL)').run();
  }).immediate();
 }finally{db.close();}
 const dir=openSync(paths.authority,constants.O_DIRECTORY|constants.O_NOFOLLOW|constants.O_RDONLY);
 try{fsyncSync(dir);}finally{closeSync(dir);}
 selectionCheck(identity===selectionIdentity(path));
 return {authorityId,revision:0,digest:null};
}

function selectionConnection(paths:Locations,folder:Folder,floor:SelectionPoint,readonly:boolean){
 const path=selectionLocation(paths,folder),identity=selectionIdentity(path),scope=selectionScope(folder);
 selectionPoint(floor);
 const db=new SelectionDatabase(path,readonly?{readonly:true,strict:true}:{create:false,readwrite:true,strict:true});
 try{
  const authorityId=floor.authorityId;
  let last={...floor},verified=false;
  function verifyFile(){
   selectionCheck(selectionLocation(paths,folder)===path&&identity===selectionIdentity(path)&&selectionScope(folder)===scope);
  }
  verifyFile();
  db.exec('PRAGMA busy_timeout=1000');
  if(!readonly){db.exec('PRAGMA synchronous=FULL');}
  const query=db.query<{revision:number;digest:string|null},[string,string,number,string|null]>(`
   SELECT revision,digest FROM revisions
   WHERE EXISTS(SELECT 1 FROM enrollment WHERE id=1 AND authority=? AND scope=?)
    AND EXISTS(SELECT 1 FROM revisions WHERE revision=? AND digest IS ?)
   ORDER BY revision DESC LIMIT 1`);
  function current():SelectionPoint{
   verifyFile();
   const row=query.get(authorityId,scope,last.revision,last.digest);
   selectionCheck(row&&row.revision>=last.revision);
   const point={authorityId,revision:row.revision,digest:row.digest};
   selectionPoint(point);
   // A service may be idle across a restore. Verify each newly observed
   // chain before accepting it, including advances before the first read.
   if(!verified||point.revision!==last.revision){verifyChain(point);}
   verifyFile();
   verified=true;
   last={...point};
   return point;
  }
  function verifyChain(head:SelectionPoint){
   if(!head.digest){return;}
   const rows=db.query<{digest:string},[number]>(
    'SELECT digest FROM revisions WHERE revision>0 AND revision<=? ORDER BY revision DESC').all(head.revision);
   selectionCheck(rows.length===head.revision);
   verifyEvidenceHistory(paths.directory,folder,head.digest,rows.map(row=>row.digest));
  }
  current();
  return {current,db,close:()=>db.close()};
 }catch(error){db.close();throw error;}
}

// The importer is separate from the serving reader. No caller supplies a
// replacement digest. Immutable objects are durable before taking the lock.
export function openSelection(paths:Locations,folder:Folder,floor:SelectionPoint){
 const {db,current,close}=selectionConnection(paths,folder,floor,false);
 function prepare(expected:SelectionPoint,changes:Changes){
  const prior={...expected};
  selectionPoint(prior);
  const previous=current();
  // A missing reply may leave the importer one version behind. Only the
  // recorded immediate predecessor can replay, and only to the same digest.
  const replay=!isDeepStrictEqual(previous,prior);
  if(replay){
   selectionCheck(previous.authorityId===prior.authorityId&&previous.revision===prior.revision+1&&
    db.query('SELECT 1 FROM revisions WHERE revision=? AND digest IS ?').get(prior.revision,prior.digest));
  }
  const digest=stageEvidence(paths.directory,folder,prior.digest,changes);
  const next=digest===prior.digest?prior:{authorityId:prior.authorityId,revision:prior.revision+1,digest};
  selectionPoint(next);
  if(replay){selectionCheck(isDeepStrictEqual(next,previous));}
  return ()=>{
   selectionCheck(verifyEvidenceHistory(paths.directory,folder,digest).snapshots===next.revision);
   return db.transaction(()=>{
    const live=current();
    if(isDeepStrictEqual(live,next)){return live;}
    selectionCheck(isDeepStrictEqual(live,prior));
    selectionCheck(db.query('INSERT INTO revisions VALUES (?,?)').run(next.revision,digest).changes===1);
    return {...next};
   }).immediate();
  };
 }
 return {current,prepare,publish:(prior:SelectionPoint,changes:Changes)=>prepare(prior,changes)(),close};
}

// Recheck the grant and external source binding at the disclosure boundary.
// A current head in the local store alone conveys no permission.
export function openSelectedEvidence(paths:Locations,folder:Folder,floor:SelectionPoint,live:SelectionLive){
 const selection=selectionConnection(paths,folder,floor,true);
 const current=()=>selection.current().digest??undefined;
 function allowed(grant:Grant){
  return grant.installationId===folder.installationId&&grant.groupId===folder.groupId&&grant.workspaceId===folder.workspaceId&&
   folder.readers.includes(grant.account)&&isDeepStrictEqual(live.folder(),folder)&&live.permits(grant)===true;
 }
 function resolve(proof:string,target:Parameters<Repository['resolve']>[1]){
  if(target.groupId!==folder.groupId||target.workspaceId!==folder.workspaceId){return;}
  const grant=live.resolve(proof,target);
  if(grant&&allowed(grant)){return grant;}
 }
 const evidence=openEvidence(paths.directory,current,()=>live.folder(),resolve);
 const repository:Repository={
  resolve,
  ...('businessWorkspaces' in live?{businessWorkspaces:()=>live.businessWorkspaces!()}:{}),
  folder(grant){if(allowed(grant)){return evidence.repository.folder(grant);}},
  record(grant,ref){
   if(!allowed(grant)){return;}
   const pin=current(),row=evidence.repository.record(grant,ref);
   if(!row){return;}
   const {sourceId,version}=ref,binding=row.binding;
   const stillCurrent=()=>binding===live.binding({sourceId,version})&&allowed(grant)&&pin===current();
   if(stillCurrent()){return {...row,current:stillCurrent};}
  },
  audit(context,before){
   const pin=current(),audit=evidence.repository.audit(context,before);
   if(audit&&live.auditCurrent(structuredClone(audit))===true&&pin===current()){return audit;}
  },
 };
 function locate(grant:Grant,provider:string,content:string){
  if(!allowed(grant)){return;}
  const pin=current(),ref=evidence.locate(grant,provider,content);
  if(ref&&repository.record(grant,ref)&&pin===current()){return ref;}
 }
 return {repository,locate,close:selection.close};
}
