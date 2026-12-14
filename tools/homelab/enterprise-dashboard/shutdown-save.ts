// Supplemental disposable fixture. Only one synthetic save is attempted.
// Hold the result of persistence, then independently hold its consent rollback.
import type {SQL} from 'bun';
import {expect} from 'bun:test';
import {AsyncLocalStorage} from 'node:async_hooks';
import {LocalIdentityPersistence} from '../src/local-identity-persistence.ts';
import type {startPermanentApplication} from '../src/core-server.ts';
import {clientPartition} from './client-consent.ts';

type SaveReply={writes:number;outcome:string;response:{error?:string}};
export function shutdownProbe(records:SQL){
  const transaction=new AsyncLocalStorage<{capture:boolean}>();
  const heldNative=Promise.withResolvers<void>(),releaseNative=Promise.withResolvers<void>();
  const heldRollback=Promise.withResolvers<void>(),releaseRollback=Promise.withResolvers<void>();
  let rollbackReached=false,transactionDone=false;
  const consent=new Proxy(records,{get(target,key){
    if(key!=='begin'){return Reflect.get(target,key);}
    return async(work:SQL.TransactionContextCallback<unknown>)=>{
      const marker={capture:false};
      try{
        return await target.begin(tx=>transaction.run(marker,async()=>{
          try{return await work(tx);}
          catch(error){
            if(marker.capture){
              rollbackReached=true;
              heldRollback.resolve();
              await releaseRollback.promise;
            }
            throw error;
          }
        }));
      }finally{if(marker.capture){transactionDone=true;}}
    };
  }});

  async function exercise(service:Awaited<ReturnType<typeof startPermanentApplication>>,origin:string,
    account:Parameters<typeof clientPartition>[0],save:()=>Promise<SaveReply>){
    const ledger=clientPartition(account);
    const available=()=>records.begin(async tx=>
      (await tx`SELECT pg_try_advisory_xact_lock(hashtextextended(${ledger},0)) AS available`)[0].available);
    const leases=async()=>(await records`SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory'
      AND classid=1095520850 AND objid=2 AND objsubid=2 AND granted`)[0].n;
    const proto=LocalIdentityPersistence.prototype;
    const original=proto.capturePending;
    let calls=0;
    proto.capturePending=async function(...args){
      calls++;
      const owner=transaction.getStore();
      if(!owner){throw new Error('Capture outside consent transaction');}
      owner.capture=true;
      const result=await original.apply(this,args);
      heldNative.resolve();
      await releaseNative.promise;
      return result;
    };
    let closed=false,closedAfterTransaction=false;
    try{
      expect(await leases()).toBe(1);
      const attempt=save();
      await Promise.race([heldNative.promise,attempt.then(()=>{throw new Error('Missing native capture');})]);
      const started=performance.now();
      const answer=await Promise.race([attempt,Bun.sleep(3000).then(()=>{throw new Error('Late error reply');})]);
      const replyMs=performance.now()-started;
      expect(replyMs).toBeLessThan(3000);
      expect(answer.writes).toBe(1);
      expect(answer.outcome).toBe('unknown');
      expect(answer.response.error).toBe('save_unverified');
      expect(calls).toBe(1);
      const closing=service.close();
      const done=closing.then(()=>{closed=true;closedAfterTransaction=transactionDone;});
      expect(service.close()).toBe(closing);
      await expect(service.fetch(new Request(origin))).rejects.toThrow('permanent_application_closed');
      async function stillPending(){
        expect(await Promise.race([done.then(()=>false),Bun.sleep(50).then(()=>true)])).toBe(true);
        expect(await available()).toBe(false);
        expect(await leases()).toBe(1);
        expect(transactionDone).toBe(false);
        expect(closed).toBe(false);
      }
      await stillPending();
      expect(rollbackReached).toBe(false);
      releaseNative.resolve();
      await Promise.race([heldRollback.promise,done.then(()=>{throw new Error('Premature close');})]);
      await stillPending();
      releaseRollback.resolve();
      await done;
      expect(closedAfterTransaction).toBe(true);
      expect(await available()).toBe(true);
      expect(await leases()).toBe(0);
      expect(calls).toBe(1);
      return {unknown:true,nativeHeld:true,rollbackHeld:true,closedAfterTransaction,calls,replyMs};
    }finally{
      releaseNative.resolve();
      releaseRollback.resolve();
      proto.capturePending=original;
    }
  }
  return {consent,exercise};
}
