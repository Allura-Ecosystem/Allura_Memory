import {test,expect,beforeAll,afterAll} from 'bun:test';
import {mkdtemp,readFile,writeFile,readdir,rm,chmod} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createRecoveryTarget,recoveryConnection,restartRecoveryTarget,closeRecoveryTarget,type RecoveryTarget} from '../src/recovery-target.ts';
import {backupRecovery,restoreRecovery} from '../src/recovery.ts';
import {SQL} from 'bun';
import {migrate,appendEvent} from '../src/persistence.ts';
import {fixture} from './lifecycle-fixture.ts';
import {provisionFixtureVerifier} from './packed-core-fixture.ts';
import {withVerifiedStartup} from '../src/core-startup.ts';
import {capture,readCaptureReceipt} from '../src/capture.ts';
import {submitProposal} from '../src/proposals.ts';
import {decideProposal} from '../src/decisions.ts';
import {drainIndexBatch} from '../src/indexing.ts';
import {loadLocalEmbedder} from '../src/embedding.ts';
import {searchIndex} from '../src/retrieval-index.ts';
import {createCoreGateway} from '../src/core-api.ts';
import {createHash,randomBytes} from 'node:crypto';
import {RecoveryProcessError} from '../src/recovery-diagnostics.ts';
import {startRun,advanceRun,decideRun,resumeRun,cancelRun} from '../src/runs.ts';
import {transitionWorkItem,readWorkItem,listWorkItems,createWorkItem} from '../src/work-plane.ts';
let source:RecoveryTarget,first:RecoveryTarget,second:RecoveryTarget,root:string,f:Awaited<ReturnType<typeof fixture>>,one:string,two:string,event1:string,event2:string;
let captureReceipt:string,semanticId:string;
async function canonical(sql:SQL){const result:Record<string,string>={};for(const table of ['events','capture_receipts','semantic_versions','semantic_heads','decision_receipts','semantic_provenance','source_vectors','proposal_audit','operation_observations','read_audit','run_definitions','run_records','run_state','run_steps','run_journal','run_operation_receipts','run_effect_receipts','run_approval_requests','run_approval_decisions','run_handoff_links','work_authority','work_entitlements','work_projects','work_items','work_events','work_receipts']){result[table]=(await sql.unsafe(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb)::text AS data FROM allura.${table} t`))[0].data;}return result;}
beforeAll(async()=>{root=await mkdtemp(join(tmpdir(),'allura-recovery-evidence-'));source=await createRecoveryTarget();f=await fixture('allura-recovery',await recoveryConnection(source));},60000);
afterAll(async()=>{
 const failures:unknown[]=[];
 for(const sql of [f?.app,f?.owner]){try{await sql?.close();}catch(error){failures.push(error);}}
 for(const target of [second,first,source]){if(target){try{await closeRecoveryTarget(target);}catch(error){failures.push(error);}}}
 if(root){try{await rm(root,{recursive:true,force:true});}catch(error){failures.push(error);}}
 if(failures.length>1){throw new AggregateError(failures,'Recovery cleanup failed');}
 if(failures.length){throw failures[0];}
},60000);
test('recovery targets reject forged capabilities and preserve data through actual database restart',async()=>{
 await expect(recoveryConnection({id:source.id})).rejects.toThrow('recovery_target_denied');
 captureReceipt=await capture(f.app,f.identities.machine,f.scope,{content:'first recovery evidence',idempotency_key:'recovery-first'});event1=JSON.parse(captureReceipt).event_id;
 await f.close();await restartRecoveryTarget(source);const ownerUrl=await recoveryConnection(source),appUrl=new URL(f.appUrl);appUrl.port=new URL(ownerUrl).port;f.owner=new SQL(ownerUrl);f.app=new SQL(appUrl.href);expect((await f.owner`SELECT count(*)::integer AS n FROM allura.events WHERE id=${event1}::uuid`)[0].n).toBe(1);
},60000);
test('one streaming backup exceeds old buffer limits and two same-day manifests restore exact chosen evidence',async()=>{
 // Start Docker only outside source transactions. Track each result immediately
 // so a source failure still waits for startup and registers the target for cleanup.
 const launch=(register:(target:RecoveryTarget)=>void)=>Promise.allSettled([createRecoveryTarget().then(register)]);
 let pending=launch(target=>{first=target;});
 try{
 const proposal=await submitProposal(f.app,f.identities.machine,f.scope,{summary:'Approved violet recovery knowledge',assertionKind:'observation',evidenceIds:[event1]});semanticId=JSON.parse(await decideProposal(f.app,f.identities.reviewer,f.scope,{proposalId:proposal.id,reviewedProposalVersion:1,decision:'approve',rationale:'Independent recovery fixture approval',evidenceIds:[event1],operationKey:'recovery-approve'})).semantic_version_id;
 await f.owner`UPDATE allura.workspace_grants SET role='workspace_admin' WHERE group_id=${f.scope.groupId} AND principal_id=${f.ids.reviewer}::uuid`;
 const runInput={operationKey:'recovery-run-start',definitionId:'local-evidence-handoff',definitionRevision:9,goal:'Restore exact paused evidence',reviewerPrincipalId:f.ids.reviewer,artifact:{text:'Synthetic recovery 🧠\r\n',expectedSha256:createHash('sha256').update('Synthetic recovery 🧠\r\n').digest('hex'),sourceRevision:null}};
 const runStart=await startRun(f.app,f.identities.author,f.scope,runInput),runCommand={runId:JSON.parse(runStart).runId,expectedRevision:1,operationKey:'recovery-run-advance'};
 const runAdvance=await advanceRun(f.app,f.identities.author,f.scope,runCommand);
 expect((await f.owner`SELECT phase FROM allura.run_state WHERE run_id=${runCommand.runId}::uuid`)[0].phase).toBe('paused_approval');
 expect(await f.owner`SELECT id FROM allura.run_effect_receipts WHERE run_id=${runCommand.runId}::uuid`).toHaveLength(1);
 const decidedStart=JSON.parse(await startRun(f.app,f.identities.author,f.scope,{...runInput,operationKey:'recovery-decided-start'}));
 await advanceRun(f.app,f.identities.author,f.scope,{runId:decidedStart.runId,expectedRevision:1,operationKey:'recovery-decided-advance'});
 const [approvalRow]=await f.owner`SELECT request_text FROM allura.run_approval_requests WHERE run_id=${decidedStart.runId}::uuid`,approval=JSON.parse(approvalRow.request_text);
 const decisionCommand={runId:decidedStart.runId,expectedRevision:3,operationKey:'recovery-decide',approvalRequestId:approval.id,reviewedEvidenceDigest:approval.evidenceDigest,decision:'approve',rationale:'Exact backup review'};
 const decisionReceipt=await decideRun(f.app,f.identities.reviewer,f.scope,decisionCommand);
 expect(JSON.parse(decisionReceipt).phaseAtAcceptance).toBe('ready');
 const completeStart=JSON.parse(await startRun(f.app,f.identities.author,f.scope,{...runInput,operationKey:'recovery-complete-start'}));
 await advanceRun(f.app,f.identities.author,f.scope,{runId:completeStart.runId,expectedRevision:1,operationKey:'recovery-complete-advance'});
 const completeApproval=JSON.parse((await f.owner`SELECT request_text FROM allura.run_approval_requests WHERE run_id=${completeStart.runId}::uuid`)[0].request_text);
 await decideRun(f.app,f.identities.reviewer,f.scope,{runId:completeStart.runId,expectedRevision:3,operationKey:'recovery-complete-decide',approvalRequestId:completeApproval.id,reviewedEvidenceDigest:completeApproval.evidenceDigest,decision:'approve',rationale:'Completed backup handoff'});
 const resumeCommand={runId:completeStart.runId,expectedRevision:4,operationKey:'recovery-complete-resume'},resumeReceipt=await resumeRun(f.app,f.identities.author,f.scope,resumeCommand);
 expect((await f.owner`SELECT outcome FROM allura.run_state WHERE run_id=${completeStart.runId}::uuid`)[0].outcome).toBe('succeeded');
 const cancelStart=JSON.parse(await startRun(f.app,f.identities.author,f.scope,{...runInput,operationKey:'recovery-cancel-start'}));
 await advanceRun(f.app,f.identities.author,f.scope,{runId:cancelStart.runId,expectedRevision:1,operationKey:'recovery-cancel-advance'});
 const cancelCommand={runId:cancelStart.runId,expectedRevision:3,operationKey:'recovery-cancel'},cancelReceipt=await cancelRun(f.app,f.identities.author,f.scope,cancelCommand);
 expect((await f.owner`SELECT outcome,reason FROM allura.run_state WHERE run_id=${cancelStart.runId}::uuid`)[0]).toEqual({outcome:'partial',reason:'cancelled'});
 await f.owner`INSERT INTO allura.work_authority VALUES(true,'recovery-owner')`;
 await f.owner`INSERT INTO allura.work_projects VALUES(${f.scope.groupId},${f.scope.workspaceId},'Project:recovery','recovery-owner',true)`;
 for(const action of ['work:read','work:write']){await f.owner`INSERT INTO allura.work_entitlements VALUES(${f.scope.groupId},${f.scope.workspaceId},${f.ids.author},${action},true)`;}
 await f.owner`INSERT INTO allura.work_items(group_id,workspace_id,project_id,id,title,status,created_at,updated_at) VALUES(${f.scope.groupId},${f.scope.workspaceId},'Project:recovery','Work:é/Restore','Populated work recovery','ready','2026-01-02T03:04:05.123456Z','2026-01-02T03:04:05.123456Z')`;
 const workInput={contract:'work-plane-compatibility-v1',command:'transition',group_id:f.scope.groupId,workspace_id:f.scope.workspaceId,actor_id:f.ids.author,operation_key:'recovery-work',expected_updated_at:'2026-01-02T03:04:05.123456Z',to_status:'in_progress'};
 const workReceipt=await transitionWorkItem(f.app,f.identities.author,f.scope,'Work:é/Restore',workInput);
 const workCurrent=await readWorkItem(f.app,f.identities.author,f.scope,'Work:é/Restore');
 const createInput={contract:'work-plane-compatibility-v1',command:'create',group_id:f.scope.groupId,workspace_id:f.scope.workspaceId,actor_id:f.ids.author,operation_key:'recovery-create',project_id:'Project:recovery',title:'Created recovery 🧠',acceptance_criteria:[{source:'preserved'}]};
 const createReceipt=await createWorkItem(f.app,f.identities.author,f.scope,createInput,f.ids.author);expect(createReceipt.status).toBe(201);const created=JSON.parse(createReceipt.body).work_item;
 const createdTransitionInput={...workInput,operation_key:'recovery-created-ready',expected_updated_at:created.updated_at,to_status:'ready'},createdTransition=await transitionWorkItem(f.app,f.identities.author,f.scope,created.id,createdTransitionInput),createdCurrent=await readWorkItem(f.app,f.identities.author,f.scope,created.id);
 expect(await createWorkItem(f.app,f.identities.author,f.scope,createInput,f.ids.author)).toEqual(createReceipt);
 expect(JSON.parse(workReceipt).operation_receipt.before_updated_at).toBe('2026-01-02T03:04:05.123456Z');
 const provider=await loadLocalEmbedder();expect((await drainIndexBatch(f.app,f.identities.machine,f.scope,provider)).every(row=>row.state==='succeeded')).toBe(true);const firstState=await canonical(f.owner);
 const [firstBoot]=await pending;if(firstBoot.status==='rejected'){throw firstBoot.reason;}
 pending=launch(target=>{second=target;});
 // Random hexadecimal bytes resist repetition/compression; archive is explicitly uncompressed.
 await provisionFixtureVerifier(f.owner);
 await f.owner.unsafe('CREATE TABLE public.recovery_padding(payload text NOT NULL)');
 await f.owner.unsafe("INSERT INTO public.recovery_padding SELECT string_agg(md5(random()::text),'') FROM generate_series(1,400000)");
 const [secondBoot]=await pending;if(secondBoot.status==='rejected'){throw secondBoot.reason;}
 one=await backupRecovery(source,root);const manifest=JSON.parse(await readFile(one,'utf8'));expect(manifest.archive.bytes).toBeGreaterThan(10*1024*1024);expect(manifest.migrations).toHaveLength(35);expect(manifest.migrations[32]).toEqual({version:33,digest:createHash('sha256').update(await readFile(new URL('../migrations/033-work-plane-http-run8.sql',import.meta.url))).digest('hex')});expect(manifest.migrations[33]).toEqual({version:34,digest:createHash('sha256').update(await readFile(new URL('../migrations/034-work-plane-list.sql',import.meta.url))).digest('hex')});expect(manifest.migrations[34]).toEqual({version:35,digest:createHash('sha256').update(await readFile(new URL('../migrations/035-work-plane-create.sql',import.meta.url))).digest('hex')});expect(manifest.embedding.dimensions).toBe(384);
 event2=await appendEvent(f.app,f.identities.machine!,f.scope,{content:'second recovery evidence'});const secondState=await canonical(f.owner);two=await backupRecovery(source,root);expect(two).not.toBe(one);
 await restoreRecovery(first,one);const db1=new SQL(await recoveryConnection(first));try{expect(await canonical(db1)).toEqual(firstState);expect(await migrate(db1)).toBe('unchanged');expect((await db1`SELECT id FROM allura.events WHERE kind='capture' ORDER BY id`).map((r:{id:string})=>r.id)).toEqual([event1]);expect((await db1`SELECT length(payload) AS n FROM public.recovery_padding`)[0].n).toBe(12800000);}finally{await db1.close();}
 await restoreRecovery(second,two);const db2=new SQL(await recoveryConnection(second));try{expect(await canonical(db2)).toEqual(secondState);expect((await db2`SELECT count(*)::integer AS n FROM allura.events WHERE kind='capture'`)[0].n).toBe(2);expect((await db2`SELECT count(*)::integer AS n FROM allura.events WHERE id=${event2}::uuid`)[0].n).toBe(1);
 const [acl]=await db2`SELECT NOT rolcanlogin AND NOT rolinherit AND NOT rolsuper AND NOT rolbypassrls
  AND has_schema_privilege(oid,'allura','USAGE')
  AND has_column_privilege(oid,'allura.schema_migrations','version','SELECT')
  AND has_column_privilege(oid,'allura.schema_migrations','digest','SELECT')
  AND NOT has_column_privilege(oid,'allura.schema_migrations','applied_at','SELECT') AS restricted
  FROM pg_roles WHERE rolname='allura_startup'`;
 expect(acl?.restricted).toBe(true);
 const startup=randomBytes(32).toString('hex');await db2.unsafe(`ALTER ROLE allura_startup LOGIN PASSWORD '${startup}'`);
 const password=randomBytes(32).toString('hex');await db2.unsafe(`ALTER ROLE allura_app LOGIN PASSWORD '${password}'`);const url=new URL(await recoveryConnection(second));url.username='allura_app';url.password=password;const app=new SQL(url.href);let server:ReturnType<typeof Bun.serve>|undefined;
 try{let admitted=false;await withVerifiedStartup(app,url.href,startup,async()=>{admitted=true;});expect(admitted).toBe(true);
 const [role]=await app`SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`;expect(role).toMatchObject({current_user:'allura_app',rolsuper:false,rolbypassrls:false});expect(await readCaptureReceipt(app,f.identities.machine,f.scope,JSON.parse(captureReceipt).receipt_id)).toBe(captureReceipt);
 const beforeReplay=await canonical(db2);
 expect(await transitionWorkItem(app,f.identities.author,f.scope,'Work:é/Restore',workInput)).toBe(workReceipt);
 expect(await readWorkItem(app,f.identities.author,f.scope,'Work:é/Restore')).toBe(workCurrent);
 expect(await createWorkItem(app,f.identities.author,f.scope,createInput,f.ids.author)).toEqual(createReceipt);expect(createReceipt.status).toBe(201);
 expect(await transitionWorkItem(app,f.identities.author,f.scope,created.id,createdTransitionInput)).toBe(createdTransition);expect(await readWorkItem(app,f.identities.author,f.scope,created.id)).toBe(createdCurrent);
 const restoredList=JSON.parse(await listWorkItems(app,f.identities.author,f.scope,new URLSearchParams({group_id:f.scope.groupId,workspace_id:f.scope.workspaceId,project_id:'Project:recovery'}).toString(),new Uint8Array(32).fill(7),f.ids.author));expect(restoredList).toEqual({work_items:[JSON.parse(createdCurrent).work_item,JSON.parse(workCurrent).work_item],has_more:false,next_cursor:null});
 expect(await canonical(db2)).toEqual(beforeReplay);
 expect(await cancelRun(app,f.identities.author,f.scope,cancelCommand)).toBe(cancelReceipt);
 expect(await canonical(db2)).toEqual(beforeReplay);
 expect(await resumeRun(app,f.identities.author,f.scope,resumeCommand)).toBe(resumeReceipt);
 expect(await canonical(db2)).toEqual(beforeReplay);
 expect(await db2`SELECT id FROM allura.run_effect_receipts WHERE run_id=${resumeCommand.runId}::uuid AND step_id='handoff'`).toHaveLength(1);
 expect(await db2`SELECT run_id FROM allura.run_handoff_links WHERE run_id=${resumeCommand.runId}::uuid`).toHaveLength(1);
 expect(await decideRun(app,f.identities.reviewer,f.scope,decisionCommand)).toBe(decisionReceipt);
 expect(await db2`SELECT id FROM allura.run_approval_decisions WHERE run_id=${decidedStart.runId}::uuid`).toHaveLength(1);
 expect((await db2`SELECT phase,next_step_id FROM allura.run_state WHERE run_id=${decidedStart.runId}::uuid`)[0]).toEqual({phase:'ready',next_step_id:'handoff'});
 expect(await db2`SELECT id FROM allura.run_effect_receipts WHERE run_id=${decidedStart.runId}::uuid`).toHaveLength(1);
 expect(await startRun(app,f.identities.author,f.scope,runInput)).toBe(runStart);expect(await advanceRun(app,f.identities.author,f.scope,runCommand)).toBe(runAdvance);
 expect(await db2`SELECT id FROM allura.run_effect_receipts WHERE run_id=${runCommand.runId}::uuid`).toHaveLength(1);
 expect((await db2`SELECT phase FROM allura.run_state WHERE run_id=${runCommand.runId}::uuid`)[0].phase).toBe('paused_approval');
 const found=await searchIndex(app,f.identities.machine,f.scope,{query:'violet recovery',mode:'vector',limit:10},provider);expect(found.used).toContain('vector');expect(found.results[0]?.id).toBe(semanticId);expect(found.degraded).toBe(false);
 server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:createCoreGateway(app,f.humanConfig,'https://recovery.invalid',randomBytes(32),provider)});const endpoint=`http://127.0.0.1:${server.port}/api/memory/get?group_id=${f.scope.groupId}&workspace_id=${f.scope.workspaceId}`;
 const response=await fetch(endpoint,{method:'POST',headers:{'Cf-Access-Jwt-Assertion':f.jwt('viewer'),Origin:'https://recovery.invalid','Sec-Fetch-Site':'same-origin','content-type':'application/json'},body:JSON.stringify({id:semanticId})});expect(response.status).toBe(200);expect((await response.json() as {id:string}).id).toBe(semanticId);
 expect((await fetch(endpoint,{method:'POST',headers:{'Cf-Access-Jwt-Assertion':'forged','content-type':'application/json'},body:JSON.stringify({id:semanticId})})).status).toBe(401);
 }finally{await server?.stop(true);await app.close();}
 }finally{await db2.close();}
 await expect(restoreRecovery(first,two)).rejects.toThrow('recovery_target_not_empty');
 }catch(error){
  const [boot]=await pending;
  if(boot.status==='rejected'&&boot.reason!==error){throw new AggregateError([error,boot.reason],'Recovery source and target setup failed');}
  throw error;
 }
},180000);
test('restore hashes actual archive and rejects missing corrupt traversal and incompatible evidence before target writes',async()=>{
 const target=await createRecoveryTarget();try{const manifest=JSON.parse(await readFile(one,'utf8')),directory=join(one,'..'),archive=join(directory,manifest.archive.file);
 const migrationFault=join(directory,'migration-fault.json');for(const migrations of [manifest.migrations.slice(0,34),manifest.migrations.map((row:{version:number;digest:string})=>row.version===35?{...row,digest:'0'.repeat(64)}:row),manifest.migrations.slice(0,33),manifest.migrations.map((row:{version:number;digest:string})=>row.version===34?{...row,digest:'0'.repeat(64)}:row),manifest.migrations.slice(0,32),manifest.migrations.map((row:{version:number;digest:string})=>row.version===33?{...row,digest:'0'.repeat(64)}:row)]){await writeFile(migrationFault,JSON.stringify({...manifest,migrations}));await expect(restoreRecovery(target,migrationFault)).rejects.toThrow('recovery_manifest');}
 const untouched=new SQL(await recoveryConnection(target));try{expect((await untouched`SELECT count(*)::integer AS n FROM pg_namespace WHERE nspname='allura'`)[0].n).toBe(0);}finally{await untouched.close();}
 await chmod(archive,0o600);await writeFile(archive,'corrupt archive');
 await expect(restoreRecovery(target,one)).rejects.toThrow('recovery_integrity');
 const modified=join(directory,'invalid.json');await writeFile(modified,JSON.stringify({...manifest,archive:{...manifest.archive,file:'../foreign.dump'}}));await expect(restoreRecovery(target,modified)).rejects.toThrow('recovery_manifest');
 await writeFile(modified,JSON.stringify({...manifest,embedding:{...manifest.embedding,dimensions:1024}}));await expect(restoreRecovery(target,modified)).rejects.toThrow('recovery_manifest');
 await rm(archive);await expect(restoreRecovery(target,one)).rejects.toThrow('recovery_integrity');
 const sql=new SQL(await recoveryConnection(target));try{expect((await sql`SELECT count(*)::integer AS n FROM pg_namespace WHERE nspname='allura'`)[0].n).toBe(0);}finally{await sql.close();}
 }finally{await closeRecoveryTarget(target);}
},60000);
test('actual restore child failure retains bounded redacted diagnostics and no restored schema',async()=>{
 const target=await createRecoveryTarget(),directory=await mkdtemp(join(root,'child-failure-'));
 try{
  const payload='not-a-pg-archive synthetic-private-archive-value',manifest=JSON.parse(await readFile(two,'utf8'));
  manifest.archive={file:'archive.dump',bytes:Buffer.byteLength(payload),sha256:createHash('sha256').update(payload).digest('hex')};
  await writeFile(join(directory,'archive.dump'),payload);await writeFile(join(directory,'manifest.json'),JSON.stringify(manifest));
  let failure:unknown;try{await restoreRecovery(target,join(directory,'manifest.json'));}catch(error){failure=error;}
  expect(failure).toBeInstanceOf(RecoveryProcessError);const error=failure as RecoveryProcessError;expect(error.message).toBe('recovery_restore_failed');expect(error.diagnostic.exit).not.toBe(0);expect(error.diagnostic.phase).toBe('restore');expect(error.diagnostic.stderr.bytes).toBeGreaterThan(0);expect(error.diagnostic.stderr.retainedBytes).toBeLessThanOrEqual(8192);expect(JSON.stringify(error)).not.toContain('synthetic-private');
  console.log(JSON.stringify({recoveryFailureWitness:error.diagnostic}));
  const sql=new SQL(await recoveryConnection(target));try{expect((await sql`SELECT count(*)::integer AS n FROM pg_namespace WHERE nspname='allura'`)[0].n).toBe(0);}finally{await sql.close();}
 }finally{await closeRecoveryTarget(target);}
},60000);
test('backup deadline removes partial output and emits no successful manifest',async()=>{
 const destination=await mkdtemp(join(root,'failure-'));await expect(backupRecovery(source,destination,{timeoutMs:1})).rejects.toThrow('recovery_dump_failed');expect(await readdir(destination)).toEqual([]);
},30000);
test('restore refuses pre-existing foreign schema without adding restored data',async()=>{
 const target=await createRecoveryTarget(),sql=new SQL(await recoveryConnection(target));try{await sql.unsafe('CREATE SCHEMA foreign_empty');await expect(restoreRecovery(target,two)).rejects.toThrow('recovery_target_not_empty');expect((await sql`SELECT count(*)::integer AS n FROM pg_namespace WHERE nspname='allura'`)[0].n).toBe(0);}finally{await sql.close();await closeRecoveryTarget(target);}
},60000);
test('concurrent restore admits one writer and mutated owned resource bounds deny before operations',async()=>{
 const target=await createRecoveryTarget(),name=`allura-recovery-${target.id}`;try{
 const results=await Promise.allSettled([restoreRecovery(target,two),restoreRecovery(target,two)]);expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);const rejected=results.find(r=>r.status==='rejected') as PromiseRejectedResult;expect(rejected.reason.message).toBe('recovery_target_busy');
 expect(Bun.spawnSync(['docker','update','--pids-limit','64',name],{stdout:'pipe',stderr:'pipe'}).exitCode).toBe(0);await expect(recoveryConnection(target)).rejects.toThrow('recovery_target_denied');
 }finally{expect(Bun.spawnSync(['docker','update','--pids-limit','128',name],{stdout:'pipe',stderr:'pipe'}).exitCode).toBe(0);await closeRecoveryTarget(target);}
},60000);
