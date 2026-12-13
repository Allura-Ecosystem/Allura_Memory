// Run only in a disposable integrated pilot checkout.
import {test,expect} from 'bun:test';
import {randomUUID} from 'node:crypto';
import {captureWire} from '../src/local-identity-persistence.ts';
import {LocalIdentityService} from '../src/local-identity.ts';
import {createLocalIdentityHandler} from '../src/local-identity-api.ts';
import {LOCAL_CONTRACT,newLocalToken,tokenDigest} from '../src/local-identity-contract.ts';

test('real account route requires session, CSRF, same origin, fresh passphrase and restricted intent',async()=>{
  const pin=process.env.ALLURA_DESKTOP_OWNER_ACCOUNT,prev=process.env.ALLURA_DESKTOP_ISSUER, previousFetch=globalThis.fetch;
  const origin='https://fixture.invalid', installationId=randomUUID(), accountId=randomUUID(), principalId=randomUUID();
  const passphrase=randomUUID(), passwordPHC=await Bun.password.hash(passphrase,{algorithm:'argon2id',memoryCost:65536,timeCost:3});
  const csrfToken=newLocalToken(), cookie=newLocalToken(),revision='a'.repeat(64);
  const client='hermes',accountRevision=1;
  const view={state:'ready',self:{loginName:'owner'},accountRevision,csrfToken};
  const store={
    async read(_:string,ctx:{sessionDigest:string}){
      if(ctx.sessionDigest!==tokenDigest('session',cookie)){throw new Error('bad session');}
      return captureWire({...view});
    },
    async snapshot(){return {active:true,loginName:'owner',accountId,principalId,installationId,accountRevision,passwordPHC};},
  };
  const service=new LocalIdentityService(store as never);
  const handle=createLocalIdentityHandler(service,{origin,installationId} as never,()=> 'fixture');
  const inspect={client,action:'inspect',contract:LOCAL_CONTRACT};
  const change={...inspect,action:'replace',revision,consent:true,passphrase};
  const send=(body:object,headers:Record<string,string>={})=>handle(new Request(origin+'/auth/local/machines/desktop',{
    method:'POST',body:JSON.stringify(body),headers:{Origin:origin,'Sec-Fetch-Site':'same-origin',
    'Content-Type':'application/json','X-Allura-CSRF':csrfToken,Cookie:'__Host-allura_session='+cookie,...headers},
  }));
  const session=async(enabled:boolean)=>{
    const response=await handle(new Request(origin+'/auth/local/session',{
      headers:{'Sec-Fetch-Site':'same-origin',Cookie:'__Host-allura_session='+cookie},
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual(enabled?{...view,desktopAccess:true}:view);
  };
  const forwarded:unknown[]=[];
  try{
    globalThis.fetch=(async (_:string,opts:RequestInit)=>{
      const forwardedBody=JSON.parse(String(opts.body));
      forwarded.push(forwardedBody);
      return Response.json(forwardedBody.action==='inspect'?{client,state:'expired',revision}:
        {client,state:'persistent',receipt:randomUUID(),secret:'allura_mcp_'+newLocalToken()});
    }) as typeof fetch;
    delete process.env.ALLURA_DESKTOP_ISSUER;
    process.env.ALLURA_DESKTOP_OWNER_ACCOUNT=accountId;
    await session(false);
    expect((await send(inspect)).status).toBe(503);
    process.env.ALLURA_DESKTOP_ISSUER='enabled';
    expect((await send(inspect,{Cookie:''})).status).toBe(401);
    expect((await send(inspect,{Origin:'https://other.invalid'})).status).toBe(403);
    expect((await send(inspect,{'X-Allura-CSRF':newLocalToken()})).status).toBe(403);
    expect((await send({...change,consent:false})).status).toBe(400);
    expect((await send({...change,workspace:'foreign'})).status).toBe(400);
    expect((await send({...change,passphrase:randomUUID()})).status).toBe(401);
    process.env.ALLURA_DESKTOP_OWNER_ACCOUNT=randomUUID();
    await session(false);
    expect((await send(inspect)).status).toBe(403);
    process.env.ALLURA_DESKTOP_OWNER_ACCOUNT=accountId;
    await session(true);
    expect(forwarded).toHaveLength(0);
    const response=await send(inspect);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({client,state:'expired',revision});
    const saved=await send(change);
    expect(saved.status).toBe(200);
    expect(saved.headers.get('Cache-Control')).toBe('no-store');
    expect(forwarded[1]).toEqual({client,action:'replace',revision,accountId,principalId,installationId});
    expect(JSON.stringify(forwarded)).not.toContain(passphrase);
  }finally{
    globalThis.fetch=previousFetch;
    if(pin===undefined){delete process.env.ALLURA_DESKTOP_OWNER_ACCOUNT;}
    else {process.env.ALLURA_DESKTOP_OWNER_ACCOUNT=pin;}
    if(prev===undefined){delete process.env.ALLURA_DESKTOP_ISSUER;}
    else {process.env.ALLURA_DESKTOP_ISSUER=prev;}
  }
});
