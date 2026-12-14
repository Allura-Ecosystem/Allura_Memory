// Only this disposable fixture owns the database. Each server process gets
// a distinct workspace's restricted connection and its synthetic integrity key.
import {SQL} from 'bun';
import {expect,test} from 'bun:test';
import {randomBytes} from 'node:crypto';
import type {Scenario} from './resume-journal-process.ts';
import {boundEvent} from './resume-journal.ts';
import {createJournalSchema,provision} from './resume-journal-fixture.ts';
import {ownedInput} from './resume-owned.ts';

const partition=(second=false)=>JSON.stringify(['test-install','test-group',second?'project-two':'project-one']);
const nonce=()=>randomBytes(32).toString('hex');
test('separate, freshly authorized processes retain exact dated decisions',async()=>{
  const connection=await ownedInput(),admin=new SQL(connection);
  let stage='schema';
  try{
    await createJournalSchema(admin);
    const first=await provision(admin,connection,partition()),second=await provision(admin,connection,partition(true),'resume_second');
    const rows=(other=false)=>admin`SELECT seq,body FROM resume.events WHERE project=${partition(other)} ORDER BY seq`;
    async function invoke(scenario:Scenario,exit=0){
      const credentials=scenario.second?second:first;
      const task=Bun.spawn([process.execPath,'tests/resume-journal-process.ts'],{
        env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR},
        stdin:'pipe',stdout:'pipe',stderr:'ignore',
      });
      task.stdin.write(JSON.stringify({...credentials,key:scenario.fault==='wrong-key'?nonce():credentials.key,scenario}));
      task.stdin.end();
      const [code,output]=await Promise.all([task.exited,new Response(task.stdout).text()]);
      expect(code).toBe(exit);
      if(exit){expect(output).toBe('');return;}
      if(output.includes(credentials.key)||output.includes('postgres://')||output.includes('PRIVATE TEST EVIDENCE')){
        throw new Error('Unexpected disclosure');
      }
      const reply=JSON.parse(output);
      if(!reply.failure){expect(reply.pid).toBe(task.pid);}
      return reply;
    }
    async function ok(scenario:Scenario){
      const reply=await invoke(scenario);
      expect(reply.failure).toBeUndefined();
      return reply.result;
    }
    const refuse=async(scenario:Scenario,failure='denied')=>expect(await invoke(scenario)).toEqual({failure});

    stage='restart';
    const original=await invoke({action:'capture'});
    expect(original.result.state).toBe('approved');
    const prior=original.result;
    const firstBody=(await rows())[0].body;
    const citation={sourceId:'memo',version:1,receiptId:prior.receiptId};
    const agent={actor:'agent'} as const;
    const found=await invoke({...agent,action:'ask'});
    expect(found.pid).not.toBe(original.pid);
    expect(found.result).toMatchObject({...citation,why:'Lower transport costs.',decision:'Ship freight by rail.',
      actor:'policy',decidedAt:prior.at});
    expect(found.result.content).toBeUndefined();
    expect(await ok({...agent,action:'open',evidence:citation})).toBe(true);
    const audit=await ok({action:'inspect'});
    expect(audit.receipt).toEqual(prior);
    await refuse({action:'read',fault:'wrong-key'},'journal unavailable');
    expect(()=>boundEvent(firstBody,nonce())).toThrow('invalid journal');
    expect(await ok({...agent,action:'open',evidence:citation,fault:'swap-citation'})).toBe(true);
    expect(audit.audit).toEqual(JSON.parse(firstBody).audit);
    expect(audit.audit.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(audit.audit.author).toBe('principal-owner');
    expect(await ok({action:'capture'})).toEqual(prior);
    await refuse({action:'capture',sourceId:'linked'},'conflict');
    await refuse({action:'inspect',actor:'peer'});
    await refuse({action:'read',fault:'foreign'});
    await refuse({...agent,action:'ask',fault:'revoke-during-search'});
    await refuse({...agent,action:'open',fault:'revoke-on-commit',evidence:citation});
    await refuse({...agent,action:'read',fault:'swap-on-commit'});
    expect(await ok({...agent,action:'read',fault:'audit'})).toBeNull();
    expect((await rows()).length).toBe(1);

    stage='write-races';
    const soc={second:true,mode:'SOC 2'} as const;
    const competing=await Promise.all([ok({...soc,action:'capture'}),ok({...soc,action:'capture'})]);
    expect(competing[0]).toEqual(competing[1]);
    expect(competing[0].state).toBe('held');
    expect(competing[0].receiptId).not.toBe(prior.receiptId);
    expect((await rows(true)).length).toBe(1);
    expect(await ok({...soc,action:'read'})).toBeNull();
    const submit={...soc,action:'submit',operationKey:'send'} as const;
    await invoke({...submit,fault:'interrupt'},72);
    expect((await rows(true)).length).toBe(1);
    await invoke({...submit,fault:'lost'},73);
    const beforeRetry=await rows(true);
    expect(beforeRetry.length).toBe(2);
    expect(await ok(submit)).toEqual(JSON.parse(beforeRetry[1].body).receipt);
    expect(await rows(true)).toEqual(beforeRetry);
    expect(await ok({...soc,action:'read'})).toBeNull();
    expect(await ok({...soc,action:'exceptions',actor:'peer'})).toEqual([{reason:'independent review',count:1}]);
    expect(await ok({...soc,action:'exceptions',actor:'peer',fault:'withdrawn'})).toEqual([]);
    const approve={...soc,actor:'peer',action:'approve',operationKey:'endorse'} as const;
    await refuse({...approve,actor:'owner'});
    await refuse({...approve,actor:'agent'});
    await refuse({...approve,version:2});
    await refuse({...submit,actor:'peer'});
    await refuse({...approve,fault:'shared-principal'});
    expect(await ok({...soc,action:'exceptions',actor:'peer',fault:'shared-principal'})).toEqual([]);
    for(const fault of ['lose-consent','lose-read','change-policy','change-source'] as const){
      await refuse({...approve,fault});
      expect(await rows(true)).toEqual(beforeRetry);
    }
    await invoke({...approve,fault:'interrupt'},72);
    expect(await rows(true)).toEqual(beforeRetry);
    expect(await ok({...soc,action:'read'})).toBeNull();
    await refuse({...approve,fault:'revoke-on-commit'});
    const recorded=(await rows(true))[2].body;
    const decision=await ok(approve);
    expect(decision).toEqual(JSON.parse(recorded).receipt);
    expect(await ok(approve)).toEqual(decision);
    expect((await rows(true)).slice(0,2)).toEqual(beforeRetry);
    expect((await rows(true)).length).toBe(3);
    expect(await ok({...soc,...agent,action:'read'})).toMatchObject({receiptId:decision.receiptId,actor:'human'});
    await refuse({...soc,action:'open',evidence:citation},'stale');

    stage='visibility';
    await refuse({action:'ask',fault:'change-during-search'},'stale');
    const linked={sourceId:'linked',version:1,receiptId:(await ok({action:'inspect',operationKey:'aux'})).receipt.receiptId};
    const graph={action:'graph',link:{from:citation,to:linked}} as const;
    expect((await ok(graph)).links).toEqual([graph.link]);
    for(const fault of ['withdrawn','changed','consent','reader'] as const){
      expect((await ok({...graph,fault})).links).toEqual([]);
      await refuse({...agent,action:'open',evidence:citation,fault},'stale');
      await refuse({action:'inspect',fault});
    }
    for(const action of ['read','graph','exceptions','inspect'] as const){await refuse({action,fault:'revoked'});}
    expect(await ok({...soc,...agent,action:'read',fault:'withdrawn'})).toBeNull();
    await refuse({...soc,action:'read',actor:'owner',fault:'revoked'});
    expect(await ok({...soc,action:'read',actor:'reader',fault:'reader'})).toBeNull();
    const unverified={...soc,action:'capture',sourceId:'linked',fault:'consent',operationKey:'unverified'} as const;
    await invoke({...unverified,fault:'consent'});
    const held=JSON.parse((await rows(true))[3].body).receipt;
    expect(held.state).toBe('held');
    expect(await ok(unverified)).toEqual(held);
    await refuse({...unverified,action:'inspect'});
    stage='correction';
    const next={version:2};
    expect((await ok({...next,action:'capture',operationKey:'correct',evidence:citation})).state).toBe('held');
    const sent=await ok({...next,action:'submit',operationKey:'send'});
    expect(sent.state).toBe('submitted');
    expect(await ok({...agent,action:'open',evidence:citation})).toBe(true);
    for(const fault of ['changed-next','changed-binding'] as const){
      await refuse({...agent,action:'open',evidence:citation,fault},'stale');
      expect((await ok({...graph,fault})).links).toEqual([]);
    }
    const corrected=await ok({...next,action:'approve',actor:'peer',operationKey:'review',evidence:citation});
    expect(corrected.supersedes).toBe(prior.receiptId);
    await refuse({...agent,action:'open',evidence:citation},'stale');
    expect((await ok(graph)).links).toEqual([]);
    expect(await ok({...agent,action:'read'})).toMatchObject({version:2,receiptId:corrected.receiptId,actor:'human'});
    expect((await rows())[0].body).toEqual(firstBody);
    for(const row of [...await rows(),...await rows(true)]){
      if(/PRIVATE TEST EVIDENCE|freight by rail|postgres:|operationKey|proof|sessionProof|test-only-marker|rights|embedding/.test(row.body)||
        [first.key,second.key].some(key=>row.body.includes(key))){throw new Error('Unexpected persisted material');}
    }

    stage='permissions';
    const scoped=new SQL(first.url);
    try{
      expect((await scoped`SELECT DISTINCT project FROM resume.events`).map((row:{project:string})=>row.project)).toEqual([partition()]);
      const grants=await scoped`SELECT privilege_type FROM information_schema.role_table_grants
        WHERE table_schema='resume' AND table_name='events' AND grantee=current_user ORDER BY privilege_type`;
      expect(grants.map((row:{privilege_type:string})=>row.privilege_type)).toEqual(['INSERT','SELECT']);
      let denied=false;
      try{
        await scoped`INSERT INTO resume.events VALUES (${partition(true)},10,${nonce()},'{}',${nonce()})`;
      }catch(error){denied=(error as {errno?:string}).errno==='42501';}
      expect(denied).toBe(true);
    }finally{await scoped.close();}
    stage='corrupt';
    await admin`INSERT INTO resume.events VALUES (${partition()},6,${nonce()},'{}',${nonce()})`;
    await refuse({action:'read'},'journal unavailable');
    await refuse({action:'capture'},'journal unavailable');
    await admin`INSERT INTO resume.events VALUES (${partition(true)},6,${nonce()},'{}',${nonce()})`;
    await refuse({...soc,action:'graph'},'journal unavailable');
  }catch{
    console.error('safe-stage: '+stage);
    throw new Error('Synthetic journal test failed');
  }finally{await admin.close();}
},110_000);
