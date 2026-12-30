import {test,expect} from 'bun:test';
import {type TransactionSQL} from 'bun';
import {requireDatabaseTarget,requireStartupPassword} from '../src/core-startup.ts';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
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
});
