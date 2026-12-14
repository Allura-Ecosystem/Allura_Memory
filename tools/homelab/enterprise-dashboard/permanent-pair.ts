// Disposable same-cluster rehearsal only. The caller must quiesce both
// stores and close every service connection before taking either template.
import {SQL} from 'bun';
import {createHash,randomUUID} from 'node:crypto';
import {cp} from 'node:fs/promises';
import {join} from 'node:path';
import {LocalSecurityAnchor} from '../src/local-identity-anchor.ts';
import type {LocalIdentityConfig} from '../src/local-identity-contract.ts';
import {sourceBinding,type FirstPartySource} from './resume-assessment.ts';

type Pair={config:LocalIdentityConfig;writer:string;reader:string;consent:{key:string;url:string};key:string};
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function check(value:unknown):asserts value{if(!value){throw new Error('Unverified fixture recovery point');}}
function database(connection:string,name:string){
 const u=new URL(connection);
 check(u.hostname==='127.0.0.1'&&/^(identity|journal|replica)_[0-9a-f]{32}$/.test(name));
 u.pathname='/'+name;
 return u.href;
}
export async function recoveryFixture(url:string,directory:string){
 check(process.env.ALLURA_DISPOSABLE_DB==='owned-test-container'&&url===process.env.ALLURA_DISPOSABLE_DB_URL&&
  new URL(url).pathname==='/allura_test'&&new URL(url).hostname==='127.0.0.1'&&directory.startsWith(process.env.TMPDIR+'/'));
 const admin=new SQL(url,{max:1});
 const owned:string[]=[];
 async function allocate(template?:string,native=false){
  const name=(template?'replica_':'journal_')+randomUUID().replaceAll('-','');
  if(template){check(/^(identity|journal)_[0-9a-f]{32}$/.test(template));}
  await admin.unsafe('CREATE DATABASE "'+name+'"'+(template?' TEMPLATE "'+template+'" ALLOW_CONNECTIONS false':''));
  owned.push(name);
  if(template){
   // Database-level permissions are not copied by CREATE DATABASE TEMPLATE.
   if(native){
    await admin.unsafe('REVOKE CONNECT ON DATABASE "'+name+'" FROM PUBLIC,allura_app');
    await admin.unsafe('GRANT CONNECT ON DATABASE "'+name+'" TO allura_identity_app');
   }
   await admin.unsafe('ALTER DATABASE "'+name+'" ALLOW_CONNECTIONS true');
  }
  return name;
 }
 async function close(){
  try{for(const db of owned.reverse()){await admin.unsafe('DROP DATABASE "'+db+'"');}}
  finally{await admin.close();}
 }
 const name=(uri:string)=>new URL(uri).pathname.slice(1);
 const nativeOwner=(pair:Pair)=>new SQL(database(url,name(pair.config.databaseUrl)),{max:1});
 async function fingerprint(pair:Pair,source:FirstPartySource){
  const {config}=pair;
  const identity=nativeOwner(pair),journal=new SQL(database(url,name(pair.writer)),{max:1});
  try{
   check(name(pair.writer)===name(pair.reader)&&name(pair.writer)===name(pair.consent.url));
   const anchor=await (await LocalSecurityAnchor.load(config.securityDirectory)).read();
   const [head]=await identity`SELECT installation_id,security_head,security_sequence::int AS seq,
    has_database_privilege('allura_app',current_database(),'CONNECT') AS legacy,
    has_database_privilege('allura_identity_app',current_database(),'CONNECT') AS restricted
    FROM allura.local_installation WHERE singleton`;
   check(!anchor.pending&&head.installation_id===config.installationId&&anchor.installationId===config.installationId&&
    anchor.head===head.security_head&&anchor.sequence===head.seq&&!head.legacy&&head.restricted);
   const capture=await identity`SELECT to_jsonb(c)::text AS row FROM allura.capture_replay c ORDER BY 1`;
   const binding=await identity`SELECT to_jsonb(c)::text AS row FROM allura.capture_pending_associations c ORDER BY 1`;
   const devices=await identity`SELECT device_id,generation,revoked FROM allura.device_owners ORDER BY device_id`;
   const events=await journal`SELECT project,seq,operation,mac,body FROM resume.events ORDER BY project,seq`;
   const activation=await journal`SELECT device,kind,operation,mac,body FROM resume.auto ORDER BY device,kind,operation`;
   check(capture.length===1&&binding.length===1&&devices.length===1&&events.length>1&&
    activation.filter((r:{kind:string})=>r.kind==='activation').length===1);
   const release=await Bun.file('release.json').text();
   return digest([release,anchor,sourceBinding(source),capture,binding,devices,events,activation,
    digest(pair.consent.key),digest(pair.key)]);
  }finally{await Promise.all([identity.close(),journal.close()]);}
 }
 async function verify(pair:Pair,source:FirstPartySource,expected:string){
  check(await fingerprint(pair,source)===expected);
 }
 async function copy<T extends Pair>(original:T,source:FirstPartySource){
  const expected=await fingerprint(original,source);
  const native=await allocate(name(original.config.databaseUrl),true);
  const journal=await allocate(name(original.writer));
  const securityDirectory=join(directory,native);
  await cp(original.config.securityDirectory,securityDirectory,{recursive:true,errorOnExist:true,force:false});
  const restored={...original,config:{...original.config,securityDirectory,databaseUrl:database(original.config.databaseUrl,native)},
    writer:database(original.writer,journal),reader:database(original.reader,journal),
    consent:{...original.consent,url:database(original.consent.url,journal)}};
  await verify(restored,source,expected);
  await verify(original,source,expected);
  return {restored,expected};
 }
 try{return {journal:database(url,await allocate()),copy,verify,nativeOwner,close};}
 catch(error){await close();throw error;}
}
