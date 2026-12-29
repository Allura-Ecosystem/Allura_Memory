import { expect } from 'bun:test';
import { type SQL } from 'bun';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { verifyCoreRelease, type CoreRelease } from '../src/core-release.ts';

export async function preparePackedCore(directory: string, environment: Record<string,string>, release: CoreRelease) {
 const run=async(args:string[])=>{
  const child=Bun.spawn(args,{cwd:directory,env:environment,stdout:'pipe',stderr:'pipe',timeout:180000});
  const [stdout,stderr,exit]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  if(exit){console.log(JSON.stringify({coreFailure:{command:args[0],exit,stderr}}));}
  return {stdout,exit};
 };
 const offlineCache=process.env.ALLURA_TEST_OFFLINE_PACKAGE_CACHE;
 if(offlineCache){
  // Fixture-only Linux cache lane: genuine clean install, immutable packed sources,
  // and real model preparation/inference; no download-path coverage is claimed.
  // A private cache copy prevents the installer from modifying shared caches.
  environment.BUN_INSTALL_CACHE_DIR=join(directory,'dependency-cache');
  await cp(offlineCache,environment.BUN_INSTALL_CACHE_DIR,{recursive:true,dereference:true});
  const isolated=['unshare','--user','--map-root-user','--net'];
  expect((await run([...isolated,process.execPath,'run','install:frozen'])).exit).toBe(0);
  expect(await readFile(join(directory,'bun.lock'))).toEqual(await readFile(new URL('../bun.lock',import.meta.url)));
  // Digests of the installed revision-qualified inputs retained in the admission
  // dependency inventory; these are fixture pins, not new production model policy.
  const modelPrefix='Xenova/all-MiniLM-L6-v2/751bff37182d3f1213fa05d7196b954e230abad9',modelInputs={
   'config.json':'7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7',
   'tokenizer_config.json':'9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
   'tokenizer.json':'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0',
   'onnx/model_quantized.onnx':'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1'
  };
  for(const [file,digest] of Object.entries(modelInputs)){
   const bytes=await readFile(new URL('../node_modules/.cache/allura-models/'+modelPrefix+'/'+file,import.meta.url));expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest);
   const destination=join(directory,'node_modules/.cache/allura-models',modelPrefix,file);await mkdir(dirname(destination),{recursive:true});await writeFile(destination,bytes);expect(createHash('sha256').update(await readFile(destination)).digest('hex')).toBe(digest);
  }
  // Fail on any fetch attempt, not merely on a failed connection. Namespace
  // isolation also prevents native dependency or installer network access.
  const guard=join(directory,'offline-fetch-guard.ts');await writeFile(guard,"globalThis.fetch=(()=>{throw new Error('offline_fixture_fetch_forbidden');}) as typeof fetch;\n");
  const prepared=await run([...isolated,process.execPath,'--preload',guard,'scripts/prepare-model.ts']);expect(prepared.exit).toBe(0);expect(JSON.parse(prepared.stdout)).toMatchObject({dimensions:384,inference:'exercised'});
  await rm(guard);expect(await verifyCoreRelease(directory)).toEqual(release);
  console.log(JSON.stringify({offlinePackedFixture:{install:'clean-frozen-lockfile-private-cache',network:'isolated-namespace-and-fetch-denial',modelInputs,modelPreparation:'actual-packed-script-and-inference',downloadCoverage:false}}));
 }else{
  expect((await run([process.execPath,'run','install:frozen'])).exit).toBe(0);expect((await run([process.execPath,'run','prepare:model'])).exit).toBe(0);
 }
 return !!offlineCache;
}

// A test fixture built by migrate(), without running the empty-only initializer.
// Mirror the operator's narrow grants on this disposable database only.
export async function provisionFixtureVerifier(owner: SQL) {
 const password=randomBytes(32).toString('hex');
 await owner.unsafe(`CREATE ROLE allura_startup LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${password}';
  GRANT USAGE ON SCHEMA allura TO allura_startup;
  GRANT SELECT (version,digest) ON allura.schema_migrations TO allura_startup`);
 return password;
}
