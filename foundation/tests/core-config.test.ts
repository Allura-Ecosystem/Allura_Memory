import {test,expect} from 'bun:test';
import {mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type TransactionSQL} from 'bun';
import {requireDatabaseTarget,requireStartupPassword} from '../src/core-startup.ts';
import {createHash,generateKeyPairSync,randomBytes} from 'node:crypto';
import {privateJson} from '../src/private-plan.ts';
import {parseCoreConfig,privateCoreProfile} from '../src/core-config.ts';
const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const config={origin:'https://core.invalid',issuer:'https://core.cloudflareaccess.com',audience:'fixture',port:0,keys:[{kid:'fixture',pem:publicKey.export({type:'spki',format:'pem'}).toString()}]};
const environment={ALLURA_DATABASE_URL:'postgres://allura_app:synthetic-test-only@127.0.0.1:15432/allura_test',ALLURA_CURSOR_KEY:randomBytes(32).toString('base64url')};
test('work capability is disabled by default and only exact v1 enables human configuration',()=>{
 expect(parseCoreConfig(config,environment)).not.toHaveProperty('workCapability');
 expect(parseCoreConfig({...config,workCapability:'work-plane-compatibility-v1'},environment)).toHaveProperty('workCapability','work-plane-compatibility-v1');
 for(const workCapability of [null,false,true,'','v1','work-plane-compatibility-v2']){expect(()=>parseCoreConfig({...config,workCapability},environment)).toThrow('core_configuration_invalid');}
 expect(()=>parseCoreConfig({mode:'machine-only',port:18442,origin:'http://127.0.0.1:18442',workCapability:'work-plane-compatibility-v1'},environment)).toThrow('core_configuration_invalid');
});
test('core configuration binds loopback restricted login explicit origin and public RSA keys',()=>{
 const scanner={leaseKeyRevision:'lease-1',redactionKeyRevision:'redaction-1'},tls={certificateFile:'/fixture/cert.pem',privateKeyFile:'/fixture/key.pem'},env={...environment,ALLURA_BUMBLEBEE_LEASE_KEY:randomBytes(32).toString('base64url'),ALLURA_BUMBLEBEE_REDACTION_KEY:randomBytes(32).toString('base64url')};const enabled=parseCoreConfig({...config,scanner,tls},env);expect(enabled.scanner?.keyRevision).toBe('lease-1');expect(enabled.scanner?.redactionKeyRevision).toBe('redaction-1');expect(enabled.scanner?.leaseKey.length).toBe(32);expect(enabled.tls).toEqual(tls);expect(parseCoreConfig(config,environment).scanner).toBeUndefined();
 const profile={...config,tls,port:6488};
 expect(privateCoreProfile(profile)).toMatchObject({port:6488,origin:config.origin,tls});
 const groupId='allura-private',workspaceId='abcd1234-1111-4111-8111-111111111111',workspaceName='Équipe 🌊';
 const tuple=['allura-private-workspace-v1',groupId,workspaceId,workspaceName],text=JSON.stringify(tuple);
 const pin=(s:string)=>({...profile,workspaceLabelSha256:createHash('sha256').update(s).digest('hex')});
 const served=(s:string)=>({...environment,ALLURA_WORKSPACE_LABEL_B64URL:Buffer.from(s).toString('base64url')});
 expect(parseCoreConfig(profile,environment)).not.toHaveProperty('workspaceLabel');
 expect(parseCoreConfig(pin(text),served(text)).workspaceLabel).toEqual({groupId,workspaceId,workspaceName});
 expect(privateCoreProfile(pin(text)).workspaceLabelSha256).toBe(pin(text).workspaceLabelSha256);
 expect(JSON.stringify(privateCoreProfile(pin(text)))).not.toContain(workspaceName);
 for(const workspaceLabelSha256 of [null,undefined,13,'0'.repeat(63),'F'.repeat(64)]){
  expect(()=>privateCoreProfile({...profile,workspaceLabelSha256})).toThrow();
 }
 for(const bad of [tuple.slice(0,3),[...tuple,1],['other',...tuple.slice(1)],
  [tuple[0],'ALLURA-X',workspaceId,workspaceName],[tuple[0],groupId,workspaceId.toUpperCase(),workspaceName],
  ...['',' padded','a\u202eb','a\nb','à'.repeat(101),null,42].map(name=>[...tuple.slice(0,3),name])]){
  const malformed=JSON.stringify(bad);
  expect(()=>parseCoreConfig(pin(malformed),served(malformed))).toThrow('core_configuration_invalid');
 }
 const machine={origin:'http://127.0.0.1:6500',port:6500,mode:'machine-only'};
 for(const [raw,variables] of [
  [profile,served(text)],[pin(text),environment],[pin(text),served(text.replace(workspaceName,'Other'))],
  [pin(' '+text),served(' '+text)],[pin(text),{...environment,ALLURA_WORKSPACE_LABEL_B64URL:served(text).ALLURA_WORKSPACE_LABEL_B64URL+'='}],
  [machine,served(text)],[{...machine,workspaceLabelSha256:pin(text).workspaceLabelSha256},served(text)],
 ] as const){expect(()=>parseCoreConfig(raw,variables)).toThrow('core_configuration_invalid');}
 for(const denied of [config,{...profile,port:5432},{...profile,port:0},{...profile,mode:'machine-only'},
  {...profile,origin:'http://core.invalid'},{...profile,scanner},{...profile,issuer:'https://other.invalid'}]){
  expect(()=>privateCoreProfile(denied)).toThrow();
 }
 expect(privateJson(Buffer.from('{ "pair" : true }'))).toEqual({pair:true});
 expect(()=>privateJson(Buffer.from('{"pair":true,"pair":true}'))).toThrow();
 expect(()=>privateJson(Buffer.from('{"pair":true,"pa\\u0069r":false}'))).toThrow();
 for(const raw of [{...config,scanner},{...config,scanner:{...scanner,allowLoopbackFixture:true},tls},{...config,scanner:{...scanner,leaseKeyRevision:''},tls},{...config,tls:{...tls,privateKeyFile:'relative.pem'}},{...config,tls:{...tls,privateKeyFile:'/fixture/../key.pem'}},{...config,tls:{...tls,trustProxy:true}}]){expect(()=>parseCoreConfig(raw,env)).toThrow('core_configuration_invalid');}
 for(const bad of [environment,{...env,ALLURA_BUMBLEBEE_LEASE_KEY:env.ALLURA_CURSOR_KEY},{...env,ALLURA_BUMBLEBEE_REDACTION_KEY:env.ALLURA_CURSOR_KEY},{...env,ALLURA_BUMBLEBEE_REDACTION_KEY:env.ALLURA_BUMBLEBEE_LEASE_KEY},{...env,ALLURA_BUMBLEBEE_LEASE_KEY:'bad'}]){expect(()=>parseCoreConfig({...config,scanner,tls},bad)).toThrow('core_configuration_invalid');}
 const parsed=parseCoreConfig(config,environment);expect(parsed.host).toBe('127.0.0.1');expect(parsed.port).toBe(0);expect(parsed.human!.keys.get('fixture')?.type).toBe('public');expect(parsed.cursorKey.byteLength).toBe(32);
 for(const input of [{...config,mode:null},{...config,mode:'unknown'},{...config,mode:'machine-only'},{...config,origin:'http://core.invalid'},{...config,origin:'https://core.invalid/path'},{...config,port:-1},{...config,port:Infinity},{...config,host:'0.0.0.0'},{...config,keys:[...config.keys,...config.keys]},{...config,keys:[{kid:'fixture',pem:privateKey.export({type:'pkcs8',format:'pem'}).toString()}]}]){expect(()=>parseCoreConfig(input,environment)).toThrow('core_configuration_invalid');}
});
test('OAuth configuration explicitly binds a separate loopback issuer fixed public client and human consent origin',()=>{
 const oauth={port:18443,issuer:'http://127.0.0.1:18443',resource:'https://core.invalid/mcp',consentOrigin:config.origin,client:{clientId:'synthetic-desktop',name:'Synthetic desktop',redirectUris:['http://127.0.0.1:18444/callback'],actions:['memory:read','memory:capture']}};
 expect(parseCoreConfig({...config,oauth},environment)).toMatchObject({oauth:{...oauth,host:'127.0.0.1'}});
 expect(parseCoreConfig(config,environment)).not.toHaveProperty('oauth');
 for(const actions of [['memory:selected:read'],['memory:read','memory:selected:read']]){expect(parseCoreConfig({...config,oauth:{...oauth,client:{...oauth.client,actions}}},environment).oauth?.client.actions).toEqual(actions);}
});
test('OAuth configuration rejects ambiguous registration unsafe URLs and privilege fields without weakening human mode',()=>{
 const oauth={port:18443,issuer:'http://127.0.0.1:18443',resource:'https://core.invalid/mcp',consentOrigin:config.origin,client:{clientId:'synthetic-desktop',name:'Synthetic desktop',redirectUris:['http://127.0.0.1:18444/callback'],actions:['memory:read','memory:capture']}};
 const bad:unknown[]=[null,{},false,{...oauth,host:'0.0.0.0'},{...oauth,port:0},{...oauth,port:65536},{...oauth,port:1.5},{...oauth,unknown:true},{...oauth,issuer:'http://foreign.invalid'},{...oauth,issuer:'http://127.0.0.1:18445'},{...oauth,issuer:oauth.issuer+'/path'},{...oauth,issuer:oauth.issuer+'#'},{...oauth,issuer:'http://user@127.0.0.1:18443'},{...oauth,resource:'https://foreign.invalid/mcp'},{...oauth,resource:oauth.resource+'?scope=admin'},{...oauth,resource:oauth.resource+'#'},{...oauth,consentOrigin:'https://foreign.invalid'},...[{...oauth.client,clientId:''},{...oauth.client,name:''},{...oauth.client,client_secret:'secret'},{...oauth.client,redirectUris:[]},{...oauth.client,redirectUris:['http://foreign.invalid/callback']},{...oauth.client,redirectUris:['https://client.invalid/cb#']},{...oauth.client,redirectUris:['https://u:p@client.invalid/cb']},{...oauth.client,redirectUris:['https://client.invalid/cb?code=bad']},{...oauth.client,redirectUris:[...oauth.client.redirectUris,...oauth.client.redirectUris]},{...oauth.client,actions:[]},{...oauth.client,actions:['memory:read','memory:read']},{...oauth.client,actions:['review:approve']},{...oauth.client,actions:['workspace:grants:manage']},{...oauth.client,actions:['openid']}].map(client=>({...oauth,client}))];
 const accepted=bad.flatMap((value,index)=>{try{parseCoreConfig({...config,oauth:value},environment);return [index];}catch(error){expect((error as Error).message).toBe('core_configuration_invalid');return [];}});
 expect(accepted).toEqual([]);
 expect(()=>parseCoreConfig({...config,port:oauth.port,oauth},environment)).toThrow('core_configuration_invalid');
 expect(()=>parseCoreConfig({mode:'machine-only',port:18442,origin:'http://127.0.0.1:18442',oauth},environment)).toThrow('core_configuration_invalid');
});
test('core configuration rejects missing secrets owner credentials remote databases and silent defaults',()=>{
 for(const env of [{},{...environment,ALLURA_CURSOR_KEY:'bad'},{...environment,ALLURA_DATABASE_URL:'postgres://postgres:synthetic-test-only@127.0.0.1:15432/allura_test'},{...environment,ALLURA_DATABASE_URL:'postgres://allura_app:synthetic-test-only@foreign.invalid/allura_test'},{...environment,ALLURA_DATABASE_URL:environment.ALLURA_DATABASE_URL+'?options=unsafe'}]){expect(()=>parseCoreConfig(config,env)).toThrow('core_configuration_invalid');}
 expect(()=>parseCoreConfig(null,environment)).toThrow('core_configuration_invalid');expect(()=>parseCoreConfig({...config,issuer:'https://foreign.invalid'},environment)).toThrow('core_configuration_invalid');
});

test('startup and initialization require the pinned connected server identity and distinct verifier credentials',async()=>{
 const password=randomBytes(32).toString('hex'),owner=randomBytes(32).toString('hex'),app=randomBytes(32).toString('hex');
 expect(requireStartupPassword(password,app,owner)).toBe(password);
 for(const bad of [undefined,'',app,owner,'A'.repeat(64),'g'.repeat(64),'a'.repeat(63),password+'0',password+'\n']){
  expect(()=>requireStartupPassword(bad,app,owner)).toThrow('startup_credentials_invalid');
 }
 for(const login of ['postgres','allura_app','allura_startup']){
  const target=new URL(environment.ALLURA_DATABASE_URL);target.username=login;
  const exact={version:'160015',name:'allura_test',role:login,login,started:'1234',address:'127.0.0.1',port:5432};
  const probe=(row:unknown)=>requireDatabaseTarget((async()=>[row]) as unknown as TransactionSQL,target);
  expect(await probe(exact)).toEqual(exact);
  for(const invalid of [undefined,{...exact,version:'160014'},{...exact,version:'160016'},{...exact,version:'170000'},
    {...exact,name:'foreign'},{...exact,role:'different'},{...exact,login:'different'},{...exact,address:null}]){
   await expect(probe(invalid)).rejects.toThrow('startup_target_invalid');
  }
 }
 await checkPrivateTemplates();
});

// Exercise only the name, occupancy and HBA fragments. No server, credentials
// or Docker daemon are needed, and the script never sees a real data volume.
async function checkPrivateTemplates(){
 const load=async(name:string)=>Bun.YAML.parse(await Bun.file(new URL('../deployment/compose.'+name+'.yaml',import.meta.url)).text()) as {
  services:Record<string,{profiles:string[];command:string[];network_mode:string;volumes:{type:string;bind?:{create_host_path:boolean}}[]}>;
  volumes:{data:{external:boolean}};
 };
 const fresh=await load('fresh-volume'),normal=await load('private');
 expect(Object.keys(fresh.services)).toEqual(['prepare']);
 expect(Object.keys(normal.services)).toEqual(['db','initialize','core','relay']);
 expect(normal.services.initialize!.profiles).toEqual(['fresh-init']);
 expect(normal.services.core!.profiles).toEqual(['serve']);
 expect(normal.services.relay!.profiles).toEqual(['serve']);
 for(const spec of [fresh,normal]){
  expect(spec.volumes.data.external).toBe(true);
  for(const [name,service] of Object.entries(spec.services)){
   expect(service.profiles.length).toBeGreaterThan(0);
   expect(service.network_mode).toBe(name==='db'||name==='prepare'?'none':'service:db');
   expect(['build','ports','environment','env_file','privileged'].some(key=>Object.hasOwn(service,key))).toBe(false);
   for(const mount of service.volumes){if(mount.type==='bind'){expect(mount.bind?.create_host_path).toBe(false);}}
  }
 }
 const body=fresh.services.prepare!.command[0]!.replaceAll('$$','$');
 function fragment(start:string,end:string){
  const i=body.indexOf(start),j=body.indexOf(end,i);
  if(i===-1||j<=i){throw new Error('missing guard');}
  return body.slice(i,j);
 }
 const guard=['data=$2',fragment('database=$1','[ "$(id -u)'),
  fragment('for entry in','[ -f "$password"'),fragment("printf '%s\\n' 'local all postgres peer'",'/usr/local/bin/pg_ctl')].join('\n');
 expect(guard).not.toMatch(/initdb|pg_ctl|createdb/);
 const path=await mkdtemp(join(tmpdir(),'private-volume-')),hba=join(path,'pg_hba.conf');
 const run=(name:string)=>Bun.spawnSync(['/bin/sh','-euc',guard,'check',name,path],{env:{PATH:'/usr/bin:/bin'},stdout:'pipe',stderr:'pipe',timeout:2000});
 try{
  for(const name of ['all','replication','sameuser','samerole','samegroup','allura_private']){
   expect(run(name).exitCode).toBe(0);
   expect(await readFile(hba,'utf8')).toBe('local all postgres peer\nhost "'+name+'" postgres,allura_app,allura_startup 127.0.0.1/32 scram-sha-256\n');
   await rm(hba);
  }
  for(const name of ['postgres','template0','template1','a b','bad\nname','secret" all','a'.repeat(64)]){
   expect(run(name).exitCode).toBe(1);
  }
  for(const entry of ['PG_VERSION','.hidden','..hidden']){
   const file=join(path,entry);await writeFile(file,'preserved');
   expect(run('allura_private').exitCode).toBe(1);
   expect(await readFile(file,'utf8')).toBe('preserved');await rm(file);
  }
  await symlink('missing',join(path,'.broken'));
  expect(run('allura_private').exitCode).toBe(1);
  expect(await Bun.file(hba).exists()).toBe(false);
 }finally{await rm(path,{recursive:true,force:true});}
}
