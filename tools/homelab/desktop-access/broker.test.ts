import {expect,test} from 'bun:test';
import {createHash,randomUUID as uid} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {broker} from './broker.ts';

test('private socket rejects foreign owner, broad input, wrong database and wrong role',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'desktop-fixture-'));
  const unix=join(directory,'test.sock');
  const key=uid(), identity={accountId:uid(),principalId:uid(),installationId:uid()};
  const request={...identity,action:'inspect',client:'hermes'};
  const binding={...identity,administrator:uid(),workspace:uid(),
    agent:{hermes:'fixture-hermes',codex:'fixture-codex'},
    original:{hermes:'tok_'+uid(),codex:'tok_'+uid()},
    keyDigest:createHash('sha256').update(key).digest('hex')};
  let db='allura_local',actor='allura_app',transactions=0;
  function tx([text]:TemplateStringsArray){
    if(text?.includes('current_database'))return [{db,actor}];
    return [];
  }
  tx.unsafe=(sql:string)=>{
    if(sql.includes('FROM public.memberships'))return [{id:'member'}];
    if(sql.includes('SELECT id FROM public.mcp_tokens'))return [{id:binding.original.hermes}];
    if(sql.includes('AS permitted'))return [{id:binding.original.hermes,revoked:false,permitted:true,state:'expired'}];
    if(sql.includes('FROM desktop_issuer.receipts')||sql.includes('set_config'))return [];
    throw new Error('unexpected query');
  };
  const database={begin:async (f:(t:typeof tx)=>Promise<unknown>)=>{transactions++;return f(tx);}};
  const server=Bun.serve({unix,development:false,fetch:broker(binding,key,database as never)});
  async function send(overrides:object={}){
    const r=await fetch('http://localhost/v1',{unix,method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...request,...overrides})});
    const body=await r.json();
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    return {status:r.status,body};
  }
  try{
    expect((await send({accountId:uid()})).status).toBe(403);
    expect((await send({workspace:uid()})).status).toBe(403);
    expect(transactions).toBe(0);
    expect(await send()).toMatchObject({status:200,body:{client:'hermes',state:'expired'}});
    db='foreign';
    expect((await send()).status).toBe(403);
    db='allura_local';actor='unexpected';
    expect((await send()).status).toBe(403);
  }finally{await server.stop(true);rmSync(directory,{recursive:true,force:true});}
});
