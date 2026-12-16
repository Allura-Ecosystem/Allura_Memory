// Isolated candidate. The repository supplies all source facts and historical
// labels through trusted callbacks. Nothing here identifies a live project.
import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {digest,type Authority,type Evidence,type Grant} from './resume.ts';
import type {ResumeScope,ResumeVersion} from './resume-contract.ts';

export type Folder=ResumeScope&{
  installationId:string;folder:string;system:string;category:string;policyRevision:number;
  audienceRevision:number;consentRevision:number;readers:string[];enabled:boolean;consent:boolean;
};
export type FirstPartySource=Omit<Evidence,'assessment'|'folderEnabled'>&ResumeVersion&{
  context:Folder;principal:string;classification:Evidence['assessment']['classification'];firstParty:boolean;createdAt:number;
};
type Outcome={id:string;sourceId:string;reviewer:string;reviewerPrincipal:string;authorPrincipal:string;reviewerKind:'human'|'agent';authorized:boolean;author:string;
  at:number;result:'approved'|'rejected'|'evidence_requested'};
export type CompletedAudit={context:Folder;startedAt:number;completedAt:number;expiresAt:number;
  status:'complete'|'pending';outcomes:Outcome[]};
type Workspace=Readonly<ResumeScope&{installationId:string}>;
export type Repository=Pick<Authority,'resolve'|'links'>&{
  // The host resolves the owner's approved projects independently of grants,
  // client requests, source text and restorable evidence.
  businessWorkspaces?:()=>readonly Workspace[];
  folder:(grant:Grant)=>Folder|undefined;
  record:(grant:Grant,ref:ResumeVersion)=>{source:FirstPartySource;binding:string;current?:()=>boolean}|undefined;
  audit:(folder:Folder,createdBefore:number)=>CompletedAudit|undefined;
};

export const assessmentRevision='wilson-95-v1';
function workspaceKey({installationId,groupId,workspaceId}:Workspace){
  return JSON.stringify([installationId,groupId,workspaceId]);
}
function permitsRule(repo:Repository,grant:Grant){
  const rule=grant.policy.rule;
  if(!rule){return false;}
  try{
    if('businessWorkspaces' in repo){
      const rows=repo.businessWorkspaces();
      if(!Array.isArray(rows)||rows.length!==3){return false;}
      const selected=new Set<string>();
      for(const row of rows){
        if(!row||typeof row!=='object'||Object.keys(row).sort().join(',')!=='groupId,installationId,workspaceId'||
          ![row.installationId,row.groupId,row.workspaceId].every(v=>typeof v==='string'&&v.length>0&&v.length<=200&&v.trim()===v)||
          row.installationId!==rows[0].installationId){return false;}
        selected.add(workspaceKey(row));
      }
      if(selected.size!==3){return false;}
      if(selected.has(workspaceKey(grant))){return rule==='december-business';}
    }
    return typeof rule==='object'&&Object.keys(rule).length===1&&
      Number.isFinite(rule.above)&&rule.above>=0&&rule.above<1;
  }catch{return false;}
}
function hash(parts:unknown[]){
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
function audience(readers:string[]){return [...readers].sort();}
function contextKey(f:Folder){
  return hash([f.installationId,f.groupId,f.workspaceId,f.folder,f.system,f.category,f.policyRevision,
    f.audienceRevision,f.consentRevision,audience(f.readers)]);
}
function context(f:Folder){return hash([contextKey(f),f.enabled,f.consent]);}
// Persist this binding separately when the test repository registers a version.
// Never derive an expected binding from a submitted request.
export function sourceBinding(source:FirstPartySource){
  return hash([digest(source,source),source.firstParty,source.principal,source.createdAt,
    source.classification,audience(source.readers),context(source.context)]);
}
const id=(value:unknown)=>typeof value==='string'&&value.trim().length>0;
const validTime=(value:number)=>Number.isSafeInteger(value)&&value>0;
function assess(audit:CompletedAudit|undefined,folder:Folder,source:FirstPartySource,grant:Grant,now:number){
  if(!audit||audit.status!=='complete'||audit.context.consent!==true||audit.context.enabled!==true||context(audit.context)!==context(folder)||
    ![audit.startedAt,audit.completedAt,audit.expiresAt].every(validTime)||
    audit.startedAt>=audit.completedAt||audit.completedAt>=source.createdAt||audit.expiresAt<=now||
    !Array.isArray(audit.outcomes)||!audit.outcomes.length){return null;}
  const receipts=new Set<string>(),samples=new Set<string>();
  let accepted=0;
  for(const outcome of audit.outcomes){
    if(![outcome.id,outcome.sourceId,outcome.author,outcome.authorPrincipal,outcome.reviewer,outcome.reviewerPrincipal].every(id)||
      receipts.has(outcome.id)||samples.has(outcome.sourceId)||outcome.sourceId===source.sourceId||
      !validTime(outcome.at)||outcome.at<audit.startedAt||outcome.at>audit.completedAt||
      outcome.authorized!==true||outcome.reviewerKind!=='human'||
      [outcome.author,outcome.authorPrincipal,source.author,source.principal,grant.owner].some(
        identity=>identity===outcome.reviewer||identity===outcome.reviewerPrincipal)||
      !['approved','rejected','evidence_requested'].includes(outcome.result)){return null;}
    samples.add(outcome.sourceId);
    receipts.add(outcome.id);
    if(outcome.result==='approved'){accepted++;}
  }
  // Lower endpoint of a two-sided 95% Wilson score interval.
  if(accepted===0){return 0;}
  const n=samples.size,p=accepted/n,z=1.96;
  return (p+z*z/(2*n)-z*Math.sqrt((p*(1-p)+z*z/(4*n))/n))/(1+z*z/n);
}

// A failed audit provider cannot invalidate independent human decisions.
// Keep evidence lookup and authorization outside this failure boundary.
function assessmentInput(repo:Repository,folder:Folder,source:FirstPartySource,grant:Grant,binding:string,now:number){
  const inputs=[binding,context(folder),grant.policy.revision,grant.policy.rule];
  try{
    const audit=repo.audit(folder,source.createdAt);
    const score=assess(audit,folder,source,grant,now);
    if(score===null||!audit){return {score:null,inputDigest:hash([...inputs,'unscored'])};}
    const outcomes=audit.outcomes.map(o=>[o.id,o.sourceId,o.author,o.authorPrincipal,o.reviewer,o.reviewerPrincipal,
      o.reviewerKind,o.authorized,o.at,o.result]);
    const inputDigest=hash([...inputs,context(audit.context),audit.status,audit.startedAt,audit.completedAt,audit.expiresAt,outcomes]);
    return {score,inputDigest};
  }catch{return {score:null,inputDigest:hash([...inputs,'unavailable'])};}
}

export function createAssessmentAdapter(repo:Repository,snapshot?:{original:Grant['policy'];policy:Grant['policy']}):Authority{
  return {
    resolve(proof,scope){
      const grant=repo.resolve(proof,scope);
      if(!grant){return;}
      const policy={...grant.policy,rule:permitsRule(repo,grant)?grant.policy.rule:null};
      if(snapshot&&!isDeepStrictEqual(policy,snapshot.original)){return;}
      return {...grant,policy:snapshot?.policy??policy};
    },
    source(grant,ref){
      const row=repo.record(grant,ref),folder=repo.folder(grant);
      if(!row||!folder){return;}
      const {source,binding}=row;
      const now=Date.now();
      if(source.sourceId!==ref.sourceId||source.version!==ref.version||sourceBinding(source)!==binding||
        folder.installationId!==grant.installationId||folder.groupId!==grant.groupId||folder.workspaceId!==grant.workspaceId||
        contextKey(folder)!==contextKey(source.context)||!folder.readers.includes(grant.account)){return;}
      const verified=source.firstParty===true&&folder.consent===true&&source.context.consent===true&&
        folder.policyRevision===(snapshot?.original.revision??grant.policy.revision)&&[folder.folder,folder.system,folder.category,source.principal].every(id)&&
        [folder.policyRevision,folder.audienceRevision,folder.consentRevision,source.createdAt].every(validTime)&&
        source.createdAt<=now&&source.readers.every(id)&&new Set(source.readers).size===source.readers.length&&
        JSON.stringify(audience(source.readers))===JSON.stringify(audience(folder.readers));
      const result=grant.policy.requested==='SOC 2'?
        {score:null,inputDigest:hash([binding,context(folder),'independent review'])}:verified?assessmentInput(repo,folder,source,grant,binding,now):
        {score:null,inputDigest:hash([binding,context(folder),'ineligible'])};
      // A provider may have changed the project selection during assessment.
      // A missing Auto rule cannot invalidate independent human evidence.
      const {score,inputDigest}=result.score!==null&&!permitsRule(repo,grant)?
        {score:null,inputDigest:hash([result.inputDigest,'rule unavailable'])}:result;
      const stamp={ruleRevision:assessmentRevision,inputDigest,assessedAt:now,principal:source.principal,sourceBinding:binding,
        folder:folder.folder,audienceRevision:folder.audienceRevision,consentRevision:folder.consentRevision};
      // An assessment callback can observe a later consent or source revision.
      // Complete the same read against the provider's original observation.
      if(row.current&&row.current()!==true){return;}
      return {...source,folderEnabled:folder.enabled===true&&source.context.enabled===true,
        assessment:{score,classification:source.classification,verified,stamp}};
    },
    ...(repo.links?{links:repo.links}:{}),
  };
}
