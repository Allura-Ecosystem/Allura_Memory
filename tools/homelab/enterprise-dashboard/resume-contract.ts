// Shared with the identity-only shell by prepare.py. No identity claims in requests.
export type ResumeScope={groupId:string;workspaceId:string};
export type ResumeVersion={sourceId:string;version:number};
export type ResumeCitation=ResumeVersion&{receiptId:string};
export type ResumeRequest=ResumeScope&{requestId:string;evidence?:ResumeCitation;overview?:true};
export type ResumeMode='Auto'|'SOC 2';
export type ResumeFields={title:string;decision:string;why:string;owner?:string;next?:string;change?:string;blocker?:string};
export type ResumeItem=ResumeFields&ResumeCitation&{
  state:'approved';decidedAt:string;actor:'policy'|'human';policyRevision:number;content?:string;
};
export type ResumeBoundary=ResumeRequest&{installationId:string;accountRevision:number};
export const overviewLimits={items:20,links:40} as const;
export type DecisionOverview={items:ResumeItem[];links:{from:ResumeCitation;to:ResumeCitation}[]};
export type ResumeResult=ResumeScope&{
  overview?:DecisionOverview;
  requestId:string;installationId:string;accountRevision:number;verifiedAt:string;
  coverage:'complete'|'partial';requested:ResumeMode;effective:ResumeMode|'Held';item:ResumeItem|null;
};

export function validateResume(raw:unknown,expected:ResumeBoundary):ResumeResult{
  function check(condition:unknown):asserts condition{if(!condition){throw new Error('stale');}}
  function record(value:unknown,keys:string[]):asserts value is Record<string,unknown>{
    check(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(k=>keys.includes(k)));
  }
  function text(value:unknown,limit=2048):asserts value is string{
    check(typeof value==='string'&&value.trim()&&value.length<=limit);
  }
  function time(value:unknown){
    text(value,24);
    const parsed=Date.parse(value);
    check(Number.isFinite(parsed)&&new Date(parsed).toISOString()===value);
    return parsed;
  }
  record(raw,['groupId','workspaceId','requestId','installationId','accountRevision','verifiedAt','coverage','requested','effective','item',...(expected.overview?['overview']:[])]);
  for(const key of ['groupId','workspaceId','requestId','installationId'] as const){
    text(raw[key],200);
    check(raw[key]===expected[key]);
  }
  check(Number.isSafeInteger(raw.accountRevision)&&raw.accountRevision===expected.accountRevision);
  check(raw.coverage==='complete'||raw.coverage==='partial');
  check((raw.requested==='Auto'||raw.requested==='SOC 2')&&(raw.effective===raw.requested||raw.effective==='Held'));
  const verified=time(raw.verifiedAt);
  // Reject stale or future observations. Freshness never grants access.
  const age=Date.now()-verified;
  check(age>=0&&age<=60_000);
  if(expected.overview){
    check(!expected.evidence&&raw.item===null);
    const {overview,...header}=raw;
    record(overview,['items','links']);
    const {items,links}=overview;
    check(Array.isArray(items)&&items.length<=overviewLimits.items&&Array.isArray(links)&&links.length<=overviewLimits.links);
    const {installationId,accountRevision,groupId,workspaceId,requestId}=expected;
    const sources=new Map<string,ResumeItem>(),receipts=new Set<string>(),edges=new Set<string>();
    let previous=Infinity;
    for(const entry of items){
      const value=validateResume({...header,item:entry},{installationId,accountRevision,groupId,workspaceId,requestId}).item;
      check(value&&!sources.has(value.sourceId)&&!receipts.has(value.receiptId)&&Date.parse(value.decidedAt)<=previous);
      previous=Date.parse(value.decidedAt);
      sources.set(value.sourceId,value);
      receipts.add(value.receiptId);
    }
    function endpoint(ref:unknown){
      record(ref,['sourceId','version','receiptId']);
      text(ref.sourceId,200);
      const node=sources.get(ref.sourceId);
      check(node&&node.receiptId===ref.receiptId&&node.version===ref.version);
      return node.receiptId;
    }
    for(const link of links){
      record(link,['from','to']);
      const from=endpoint(link.from),to=endpoint(link.to),id=JSON.stringify([from,to]);
      check(from!==to&&!edges.has(id));
      edges.add(id);
    }
  }
  const item=raw.item;
  if(item!==null){
    const optional=['owner','next','change','blocker'];
    record(item,['state','actor','decidedAt','title','decision','why','version','sourceId','receiptId','policyRevision','content',...optional]);
    check(item.state==='approved'&&(item.actor==='human'||(item.actor==='policy'&&raw.effective==='Auto'))&&time(item.decidedAt)<=verified);
    for(const key of ['title','decision','why']){text(item[key]);}
    for(const key of ['sourceId','receiptId']){text(item[key],200);}
    for(const key of optional){if(key in item){text(item[key]);}}
    for(const key of ['version','policyRevision']){
      const n=item[key];check(typeof n==='number'&&Number.isSafeInteger(n)&&n>0);
    }
    if(expected.evidence){
      const {sourceId,version,receiptId}=expected.evidence;
      check(item.sourceId===sourceId&&item.version===version&&item.receiptId===receiptId);
      text(item.content,100_000);
    }else{check(!('content' in item));}
  }else{check(!expected.evidence);}
  return raw as ResumeResult;
}

export type PolicyRequest=ResumeScope&{requestId:string;change?:{mode:ResumeMode;revision:number;confirmation:string}};
export const policyReasons=['historical automation','awaiting submission','independent review','unscored','current score unavailable','current score below threshold','below threshold','needs evidence','correction','ineligible','disabled'] as const;
export type PolicySummary=ResumeScope&{
  requestId:string;installationId:string;accountRevision:number;folder:string;
  revision:number;requested:ResumeMode;effective:ResumeMode|'Held';verifiedAt:string;
  confirmation:string;summary:'complete'|'partial'|'unavailable'|'held';groups:{reason:typeof policyReasons[number];count:number}[];
};
export function validatePolicy(raw:unknown,expected:PolicyRequest&{installationId:string;accountRevision:number}){
  const value=raw as PolicySummary;
  function check(valid:unknown):asserts valid{if(!valid){throw new Error('stale');}}
  check(value&&Object.keys(value).sort().join(',')==='accountRevision,confirmation,effective,folder,groupId,groups,installationId,requestId,requested,revision,summary,verifiedAt,workspaceId');
  for(const field of ['installationId','accountRevision','groupId','workspaceId','requestId'] as const){
    check(value[field]===expected[field]);
  }
  check(typeof value.folder==='string'&&value.folder.trim()&&value.folder.length<=200&&
    typeof value.confirmation==='string'&&/^[a-f0-9]{64}$/.test(value.confirmation)&&
    Number.isSafeInteger(value.revision)&&value.revision>0&&['Auto','SOC 2'].includes(value.requested)&&
    (value.effective===value.requested||value.effective==='Held')&&Array.isArray(value.groups));
  check(['complete','partial','unavailable','held'].includes(value.summary)&&
    (value.summary==='held')===(value.effective==='Held')&&(value.summary==='complete'||!value.groups.length));
  const time=Date.parse(value.verifiedAt);
  check(Number.isFinite(time)&&new Date(time).toISOString()===value.verifiedAt&&time<=Date.now()&&Date.now()-time<=60000);
  const seen=new Set<string>();
  for(const group of value.groups){
    check(Object.keys(group).sort().join(',')==='count,reason'&&policyReasons.includes(group.reason)&&
      !seen.has(group.reason)&&Number.isSafeInteger(group.count)&&group.count>0);
    seen.add(group.reason);
  }
  return value;
}

// Opaque, session-bound selections. No native IDs, other workspace grants,
// proof material or issuer claims are browser inputs.
export const appsPath='/auth/local/workspace/apps';
export const recoveryPath='/auth/local/account/apps';
export const appRights=['read','capture','search'] as const;
export type AppRight=typeof appRights[number];
export type AppChoice={handle:string;action:'connect'|'replace'|'rotate'|'revoke';
  rights:AppRight[];duration:'until-revoked'|'day'|'unchanged'};
export type AppRequest=ResumeScope&{requestId:string;operationKey?:string;choice?:AppChoice;
  approval?:{issued:number;confirmation:string}};
export type AppRow={
  handle:string;client:{deviceId:string;applicationId:string;instanceId:string;kind:'agent'|'application'}|null;
  state:'pending'|'connected'|'disconnected'|'expired'|'occupied'|'unavailable';rights:AppRight[];allowed:AppRight[];
  expiresAt:number|null;nativeUntil:string|null;searchUnverified:boolean;canRetire:boolean;
};
export type AppSummary=ResumeScope&{
  requestId:string;installationId:string;accountRevision:number;verifiedAt:string;
  observedAt:number;occupied:number;limit:number;rows:AppRow[];system:boolean;
  approval?:NonNullable<AppRequest['approval']>;outcome?:'saved'|'unconfirmed';
};
export function validateApps(value:AppSummary,request:AppRequest,installationId:string,accountRevision:number){
  function check(ok:unknown):asserts ok{if(!ok){throw new Error('stale');}}
  const digest=(s:string)=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
  const identifiers=(list:AppRight[])=>Array.isArray(list)&&new Set(list).size===list.length&&list.every(v=>appRights.includes(v));
  const age=Date.now()-Date.parse(value.verifiedAt);
  check(value.installationId===installationId&&value.accountRevision===accountRevision&&value.requestId===request.requestId&&
    value.groupId===request.groupId&&value.workspaceId===request.workspaceId&&age>=0&&age<=60000&&
    Number.isSafeInteger(value.observedAt)&&value.observedAt>0&&value.observedAt<=8_640_000_000_000_000&&
    [8,25].includes(value.limit)&&Number.isInteger(value.occupied)&&value.occupied>=0&&value.occupied<=value.limit&&
    Array.isArray(value.rows)&&typeof value.system==='boolean');
  const seen=new Set<string>();
  for(const row of value.rows){
    check(digest(row.handle)&&!seen.has(row.handle)&&identifiers(row.rights)&&identifiers(row.allowed)&&
      ['pending','connected','disconnected','expired','occupied','unavailable'].includes(row.state)&&
      typeof row.searchUnverified==='boolean'&&typeof row.canRetire==='boolean'&&
      (!row.canRetire||!request.workspaceId&&row.client===null)&&
      (row.expiresAt===null||(Number.isSafeInteger(row.expiresAt)&&row.expiresAt>0&&row.expiresAt<=8_640_000_000_000_000))&&
      (row.nativeUntil===null||row.nativeUntil==='until-revoked'||Number.isFinite(Date.parse(row.nativeUntil))));
    seen.add(row.handle);
    if(!request.workspaceId){check(!row.rights.length&&!row.allowed.length&&row.state==='occupied');}
    if(row.client){
      const {deviceId,applicationId,instanceId,kind}=row.client;
      check(['agent','application'].includes(kind)&&[deviceId,applicationId,instanceId].every(v=>
        typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(v)));
    }
  }
  if(request.choice&&!request.approval){
    check(value.approval&&digest(value.approval.confirmation)&&Number.isSafeInteger(value.approval.issued)&&
      value.approval.issued>=value.observedAt&&value.approval.issued<=8_640_000_000_000_000&&
      seen.has(request.choice.handle));
  }else if(request.operationKey){check(value.outcome==='saved'||value.outcome==='unconfirmed');}
  return value;
}
