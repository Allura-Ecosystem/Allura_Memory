import {randomBytes,randomUUID} from 'node:crypto';
import {createBuzz,type BuzzSession,type Mapping} from './buzz.ts';

// Private synthetic operator, account and local client. Selection and
// membership are separate from the server's expected mapping and identity.
export function buzzFixture(origin:string,token=randomBytes(32).toString('base64url')){
  const cookie='fixture='+randomUUID();
  const owner:BuzzSession={
    groupId:'allura-team',workspaceId:randomUUID(),installationId:randomUUID(),
    principal:'synthetic-person',account:'test-account',generation:1,sessionId:randomUUID(),accountRevision:1,
    csrf:token,read:true,manageBuzz:true,viewer:'test-viewer',
  };
  const mapping:Mapping={
    groupId:owner.groupId,workspaceId:owner.workspaceId,installationId:owner.installationId,
    revision:1,verified:true,compatible:true,community:'test-community',
  };
  const operator={owner,mapping,available:true,offline:false};
  const clock={advance:0};
  const client={
    claim:{viewer:'test-viewer',community:'test-community',member:true,generation:1,verified:true},
    calls:0,opened:0,failOpen:false,delay:undefined as Promise<void>|undefined,
  };
  const service=createBuzz(origin,{
    now:()=>Date.now()+clock.advance,
    resolve:request=>request.headers.get('cookie')===cookie?operator.owner:undefined,
    mapping:()=>operator.available?operator.mapping:undefined,
    async prepare(...args:never[]){
      if(args.length){throw new Error('unexpected input');}
      client.calls++;
      await client.delay;
      if(operator.offline){throw new Error('offline');}
      return {
        current:()=>({...client.claim}),
        open(...values:never[]){
          if(values.length){throw new Error('unexpected input');}
          if(client.failOpen){return false;}
          client.opened++;
          return true;
        },
      };
    },
  });
  return {clock,cookie,client,operator,...service};
}
