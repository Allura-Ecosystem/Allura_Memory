// Held requests use a prior successful synthetic browser request. No proof,
// cookie, request body or response is returned to the browser control channel.
import {expect} from 'bun:test';
import {randomUUID} from 'node:crypto';
import {createResumeHandler,type Provider} from './resume-session.ts';
import type {sharedFixture} from './resume-shared.ts';

type Fixture=Awaited<ReturnType<typeof sharedFixture>>;
async function copy(request:Request,signal:AbortSignal){
  return new Request(request.url,{method:'POST',headers:request.headers,body:await request.clone().text(),signal});
}
export async function verifyInterruptions(origin:string,prior:Request,shared:Fixture,
  verify:Provider){
  const baseline=await verify(prior);
  if(!baseline){throw new Error('session no longer valid');}
  for(const fault of ['owner','principal','revision','installation','workspace','read','csrf','expiry',
    'abort','withdraw','offline','machine','late-expiry','late-abort']){
    const controller=new AbortController();
    let attempts=0,reads=0;
    let latest:typeof baseline|undefined;
    const check=createResumeHandler(origin,async()=>{
      const current=structuredClone(baseline);
      if(++attempts===2){
        latest=current;
        const target=current.scopes.find(scope=>scope.workspaceId===shared.scope.workspaceId)!;
        if(fault==='owner'){current.accountId=randomUUID();}
        if(fault==='principal'){current.principalId=randomUUID();}
        if(fault==='revision'){current.accountRevision++;}
        if(fault==='installation'){current.installation.installationId=randomUUID();}
        if(fault==='workspace'){target.workspaceId=randomUUID();}
        if(fault==='read'){target.capabilities=['workspace:grants:manage'];}
        if(fault==='csrf'){current.csrfToken='z'.repeat(43);}
        if(fault==='expiry'){current.idleExpiresAt=new Date(0).toISOString();}
        if(fault==='withdraw'){shared.setWithdrawn(true);}
        if(fault==='offline'){throw new Error('service unavailable');}
      }
      return current;
    },async(session,input)=>{
      reads++;
      const deliver=await shared.read(session,input);
      if(fault==='abort'){controller.abort();}
      return async authorize=>{
        const result=await deliver(authorize);
        if(fault==='late-expiry'){latest!.absoluteExpiresAt=new Date(0).toISOString();}
        if(fault==='late-abort'){controller.abort();}
        return result;
      };
    });
    const request=await copy(prior,controller.signal);
    if(fault==='machine'){request.headers.set('authorization','Bearer synthetic-machine');}
    const response=await check(request);
    shared.setWithdrawn(false);
    expect(reads).toBe(fault==='machine'?0:1);
    expect(attempts).toBe(fault==='machine'?0:fault==='abort'?1:2);
    expect(response.status).toBe(fault==='withdraw'?409:fault==='offline'?503:403);
    expect((await response.text()).length).toBe(0);
  }
}

export async function holdForLogout(origin:string,prior:Request,shared:Fixture,
  verify:Provider){
  const ready=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let checks=0,delivered=false;
  const handler=createResumeHandler(origin,(request,previous,signal)=>{checks++;return verify(request,previous,signal);},async(session,input)=>{
    const deliver=await shared.read(session,input);
    return authorize=>deliver(async signal=>{
      // Inside the final journal transaction, after its publication lock.
      ready.resolve();
      signal.addEventListener('abort',()=>release.resolve(),{once:true});
      await release.promise;
      await authorize(signal);
      delivered=true;
    });
  });
  const pending=handler(await copy(prior,new AbortController().signal));
  await Promise.race([ready.promise,pending.then(()=>{throw new Error('read did not pause');})]);
  return async()=>{
    release.resolve();
    const response=await pending;
    expect(checks).toBe(2);
    expect(delivered).toBe(false);
    expect(response.status).toBe(403);
    expect((await response.text()).length).toBe(0);
  };
}
