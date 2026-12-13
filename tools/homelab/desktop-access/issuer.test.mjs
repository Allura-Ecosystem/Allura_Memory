// Offline acceptance using only an in-memory PostgreSQL WASM instance, never the Dell database.
import { readFile } from 'node:fs/promises';
import { createHash, createHmac, randomUUID as uid } from 'node:crypto';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { clients, operate } from './issuer.ts';
const db=new PGlite();
const owner={installationId:uid(),accountId:uid(),principalId:uid()};
const key=uid();
const b={...owner,keyDigest:createHash('sha256').update(key).digest('hex'),agent:{hermes:'fixture-hermes',codex:'fixture-codex'},administrator:uid(),workspace:uid(),original:Object.fromEntries(clients.map(c=>[c,'tok_'+uid()]))};
const group='allura-system';
const command=(client,extra={})=>({...owner,action:'inspect',client,...extra});
const act=(c,bind=b)=>db.transaction(async tx=>operate(async (sql,params)=>(await tx.query(sql,params)).rows,bind,c,key));
const [a,z]=clients;
try{
  await db.exec(`
    CREATE ROLE allura_app;
    CREATE TABLE tenants(group_id text PRIMARY KEY,active boolean);
    CREATE TABLE workspaces(workspace_id text PRIMARY KEY,group_id text,lock_mode text, UNIQUE(group_id,workspace_id));
    CREATE TABLE memberships(id text PRIMARY KEY,group_id text,user_id text,role text,removed_at timestamptz);
    CREATE TABLE mcp_tokens(id text PRIMARY KEY, group_id text, workspace_id text, agent_name text,
      token_prefix text UNIQUE,token_hash text,scopes text[],expires_at timestamptz,revoked_at timestamptz,created_by text,paired_device_id text);
    GRANT SELECT,UPDATE ON memberships,workspaces,mcp_tokens TO allura_app;
    -- Original migration 36 grants DML, then limits tenant writes by row policy.
    GRANT SELECT, INSERT, UPDATE, DELETE ON tenants TO allura_app;
    ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
    CREATE POLICY tenant_read ON tenants FOR SELECT TO allura_app USING (true);
    GRANT INSERT ON mcp_tokens TO allura_app;
  `);
  await db.exec(await readFile(new URL('receipts.sql',import.meta.url),'utf8'));
  await db.query('INSERT INTO tenants VALUES($1,true)',[group]);
  await db.query("INSERT INTO workspaces VALUES($1,$2,'normal')",[b.workspace,group]);
  await db.query("INSERT INTO memberships VALUES($1,$2,$3,'admin',NULL)",[uid(),group,b.administrator]);
  for(const agent of clients){
    await db.query(`INSERT INTO mcp_tokens(id,group_id,workspace_id,agent_name,scopes,expires_at)
      VALUES ($1,$2,$3,$4,ARRAY['memory:read','memory:write'],now()-interval '1 day')`,[b.original[agent],group,b.workspace,b.agent[agent]]);
  }
  await db.exec('SET ROLE allura_app');
  for(const field of Object.keys(owner))await assert.rejects(act(command(a,{[field]:uid()})),/denied/);
  await assert.rejects(act(command(a),{...b,workspace:uid()}),/denied/);
  await assert.rejects(act(command(a),{...b,administrator:uid()}),/denied/);
  await assert.rejects(act(command(a),{...b,agent:{...b.agent,hermes:'other'}}),/denied/);
  await assert.rejects(act(command('other')),/denied/);
  await assert.rejects(act(command(a,{scopes:['admin']})),/denied/);
  for(const [bad,restore] of [
    ["UPDATE memberships SET removed_at=now()","UPDATE memberships SET removed_at=NULL"],
    ["UPDATE memberships SET role='viewer'","UPDATE memberships SET role='admin'"],
    ["UPDATE workspaces SET lock_mode='frozen'","UPDATE workspaces SET lock_mode='normal'"],
    ["UPDATE mcp_tokens SET paired_device_id='test'","UPDATE mcp_tokens SET paired_device_id=NULL"],
    ["UPDATE mcp_tokens SET scopes=ARRAY['memory:read']","UPDATE mcp_tokens SET scopes=ARRAY['memory:read','memory:write']"]
  ]){
    await db.exec(bad);await assert.rejects(act(command(a)),/denied/);await db.exec(restore);
  }
  const before=await act(command(a));
  await db.query(`INSERT INTO mcp_tokens(id,group_id,workspace_id,agent_name,scopes)
    VALUES ($1,$2,$3,$4,ARRAY['memory:read','memory:write'])`,['tok_'+uid(),group,b.workspace,b.agent[a]]);
  await assert.rejects(act(command(a,{action:'replace',revision:before.revision})),/denied/);
  await db.query('UPDATE mcp_tokens SET revoked_at=now() WHERE expires_at IS NULL');
  assert.deepEqual(await act(command(a)),before);
  for(const client of clients){
    const status=await act(command(client));
    assert.equal(status.state,'expired');
    const change=command(client,{action:'replace',revision:status.revision});
    await assert.rejects(act(change,{...b,keyDigest:'0'.repeat(64)}),/denied/);
    assert.deepEqual(await act(command(client)),status);
    await assert.rejects(db.transaction(async tx=>operate(async (sql,args)=>{
      if(sql.includes('INSERT INTO desktop_issuer.receipts'))throw Error('fixture lost audit insert');
      return (await tx.query(sql,args)).rows;
    },b,change,key)),/fixture lost audit insert/);
    assert.deepEqual(await act(command(client)),status);
    const saved=await act(change);
    assert.equal(saved.state,'persistent');
    const row=(await db.query('SELECT * FROM mcp_tokens WHERE agent_name=$1 AND revoked_at IS NULL',[b.agent[client]])).rows;
    assert.equal(row.length,1);
    assert.equal(row[0].expires_at,null);
    assert.equal(row[0].token_hash,createHmac('sha256',key).update(saved.secret).digest('hex'));
    assert.equal(row[0].token_prefix,saved.secret.slice(0,19));
    assert.deepEqual(row[0].scopes,['memory:read','memory:write']);
    assert.ok(!JSON.stringify(row).includes(saved.secret));
    await assert.rejects(act(change),/conflict/);
    const fresh=await act(command(client));
    assert.equal(fresh.state,'persistent');
    assert.equal(fresh.secret,undefined);
    assert.equal(fresh.lastReceipt,saved.receipt);
  }
  const {revision}=await act(command(a));
  await act(command(a,{action:'revoke',revision}));
  assert.equal((await act(command(a))).state,'revoked');
  await assert.rejects(act(command(a,{action:'replace',revision})),/denied/);
  assert.equal((await act(command(z))).state,'persistent');
  await db.exec('RESET ROLE');
  const events=(await db.query('SELECT * FROM desktop_issuer.receipts ORDER BY sequence')).rows;
  assert.deepEqual(events.map(r=>r.operation),['replace','replace','revoke']);
  assert.ok(!JSON.stringify(events).includes('allura_mcp_'));
  console.log('PASS: owner, scope, role, limits, expiry, replay denial, individual revocation and receipt checks');
}finally{await db.close()}
