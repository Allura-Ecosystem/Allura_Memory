// Development adapter composed inside the pinned pilot export. The caller
// provides real session verification and a scoped lookup with a final source check.
import {equalLocalToken,localGroup,localUUID,parseLocalJSON,type LocalSessionView} from '../src/local-identity-contract.ts';
import {validateResume,type ResumeRequest,type ResumeResult,type ResumeScope} from './resume-contract.ts';

export type Session=LocalSessionView&{
  installation:NonNullable<LocalSessionView['installation']>;
  principalId:string;accountId:string;
};
export type Provider=(request:Request,previous?:Session,signal?:AbortSignal)=>Promise<Session|undefined>;
type Reader=(session:Session,input:ResumeRequest)=>Promise<(authorize:(signal:AbortSignal)=>Promise<void>)=>Promise<ResumeResult>>;
export class UnsupportedPolicy extends Error{}
export const decisionPath='/auth/local/workspace/decision';

function parseInput(text:string):ResumeRequest{
  const request=parseLocalJSON(text) as ResumeRequest;
  if(!request||typeof request!=='object'||Object.keys(request).some(k=>!['groupId','workspaceId','requestId','evidence','overview'].includes(k))){
    throw new Error('invalid');
  }
  localGroup(request.groupId);
  localUUID(request.workspaceId);
  localUUID(request.requestId);
  if(request.overview!==undefined&&(request.overview!==true||request.evidence!==undefined)){throw new Error('invalid');}
  if(request.evidence!==undefined){
    const e=request.evidence;
    if(!e||Object.keys(e).sort().join(',')!=='receiptId,sourceId,version'||typeof e.sourceId!=='string'||
      !e.sourceId.trim()||e.sourceId.length>200||!Number.isSafeInteger(e.version)||e.version<1){throw new Error('invalid');}
    localUUID(e.receiptId);
  }
  return request;
}

function permission(request:Request,session:Session,input:ResumeScope|undefined){
  const now=Date.now();
  if(!session.installation||session.state!=='ready'||request.signal.aborted||
     !(Date.parse(session.idleExpiresAt)>now&&Date.parse(session.absoluteExpiresAt)>now)||
     !equalLocalToken(session.csrfToken,request.headers.get('x-allura-csrf'))){return;}
  if(!input){return JSON.stringify([session.installation.installationId,session.installation.profileDigest,
    session.self.loginName,session.accountId,session.principalId,session.accountRevision]);}
  const matches=session.scopes.filter(s=>s.groupId===input.groupId&&s.workspaceId===input.workspaceId);
  const scope=matches[0];
  if(matches.length!==1||!scope?.capabilities.includes('memory:read')){return;}
  return JSON.stringify([session.installation.installationId,session.installation.profileDigest,
    session.self.loginName,session.accountId,session.principalId,session.accountRevision,
    scope.kind,scope.groupId,scope.workspaceId,scope.policyVersion,[...scope.capabilities].sort()]);
}

export function createResumeHandler(origin:string,verify:Provider,read:Reader){
  return scopedHandler(origin,verify,decisionPath,parseInput,async(input,session,authorize,request)=>{
    const expected={...input,installationId:session.installation.installationId,accountRevision:session.accountRevision};
    const deliver=await read(session,structuredClone(input));
    if(request.signal.aborted){throw new Error('denied');}
    return validateResume(await deliver(authorize),expected);
  });
}

export function scopedHandler<T extends ResumeScope>(origin:string,verify:Provider,path:string,parse:(text:string)=>T,
  run:(input:T,session:Session,authorize:(deadline:AbortSignal)=>Promise<void>,request:Request)=>Promise<unknown>,
  accountOnly=false){
  const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
  const refuse=(status:number)=>new Response(null,{status,headers});
  return async(request:Request)=>{
    if(request.url!==origin+path||request.method!=='POST'||request.headers.get('origin')!==origin||
      request.headers.get('sec-fetch-site')!=='same-origin'||request.headers.has('authorization')||
      request.headers.has('cf-access-jwt-assertion')||request.headers.get('content-type')!=='application/json'){
      return refuse(403);
    }
    const length=Number(request.headers.get('content-length'));
    if(!Number.isSafeInteger(length)||length<1||length>4096){return refuse(400);}
    let input:T;
    try{
      const bytes=await request.arrayBuffer();
      if(bytes.byteLength!==length){return refuse(400);}
      input=parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    }catch{return refuse(400);}
    try{
      const session=await verify(request);
      const initial=session&&permission(request,session,accountOnly?undefined:input);
      if(!session||!initial){return refuse(403);}
      let current:Session|undefined;
      const result=await run(input,session,async deadline=>{
        const signal=AbortSignal.any([request.signal,deadline]);
        if(signal.aborted){throw new Error('denied');}
        current=await verify(request,session,signal);
        if(signal.aborted||!current||permission(request,current,accountOnly?undefined:input)!==initial){throw new Error('denied');}
      },request);
      if(!current||permission(request,current,accountOnly?undefined:input)!==initial){return refuse(403);}
      return Response.json(result,{headers});
    }catch(error){
      if(error instanceof Error&&error.message==='denied'){return refuse(403);}
      if(error instanceof Error&&error.message==='stale'){return refuse(409);}
      if(error instanceof UnsupportedPolicy){return refuse(404);}
      return refuse(503);
    }
  };
}
