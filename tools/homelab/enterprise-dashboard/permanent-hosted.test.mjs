// Launched only in a disposable sibling of the verified managed package.
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,randomBytes,randomUUID,sign} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const root=process.argv[2];
const load=name=>import(pathToFileURL(join(root,'src',name+'.ts')).href);
const {verifiedHostedProfile}=await load('core-server');
const {createResumeApplication}=await load('resume-app');
const {LocalAbuseControl}=await load('local-identity');
const {LocalIdentityError}=await load('local-identity-contract');
const local='https://allura.home.arpa:8443',origin='https://dashboard.example.org';
const issuer='https://fixture.cloudflareaccess.com',audience='a'.repeat(64);
const browser={origin,issuer,audience};
assert.throws(()=>verifiedHostedProfile(browser));
Object.assign(process.env,{ALLURA_DASHBOARD_ORIGIN:origin,ALLURA_ACCESS_ISSUER:issuer,ALLURA_DASHBOARD_AUDIENCE:audience});
for(const key of Object.keys(browser)){
  assert.throws(()=>verifiedHostedProfile({...browser,[key]:'changed'}));
}
const access=verifiedHostedProfile(browser);
assert.deepEqual(access,browser);

const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const now=Math.floor(Date.now()/1000);
function assertion(changes={}){
  const claims={iss:issuer,aud:audience,sub:'synthetic-person',email:'human@example.org',
    type:'app',iat:now-10,exp:now+120,...changes};
  const body=[{alg:'RS256',kid:'test'},claims].map(value=>Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
  return body+'.'+sign('RSA-SHA256',Buffer.from(body),privateKey).toString('base64url');
}
// No external issuer or network access. Only key discovery is simulated.
// The recovered Access and native account handlers run inside the package.
let lookups=0;
globalThis.fetch=async(url,options)=>{
  assert.equal(String(url),issuer+'/cdn-cgi/access/certs');
  assert.equal(options.redirect,'error');
  lookups++;
  return Response.json({keys:[{...publicKey.export({format:'jwk'}),kid:'test'}]});
};
const admissions=[];
const admit=LocalAbuseControl.prototype.admit;
LocalAbuseControl.prototype.admit=function(source,...args){
  admissions.push({limiter:this,source});
  return admit.call(this,source,...args);
};
const installationId=randomUUID();
const never=()=>assert.fail('Unexpected authority request');
let sessionReads=0;
const workspaceId=randomUUID();
const store={installationId,workspaceGrantsReady:true,semanticReady:true,laptopReady:true,
  read:async(command,context)=>{
    sessionReads++;
    assert.equal(command,'session');
    assert.equal(context.sessionDigest,undefined);
    throw new LocalIdentityError('unauthorized');
  }};
const application=await createResumeApplication({
  config:{mode:'identity-only',installationId,location:'laptop',origin:local,installationLabel:'Fixture'},
  laptopLogin:'fixture',store,peer:()=> '127.0.0.1',dashboard:join(root,'dashboard'),
  writer:{begin:never},reader:{begin:never},observe:never,human:never,offer:never,
  options:{device:randomUUID(),partition:{installationId,groupId:'allura-test',workspaceId},
    key:randomBytes(32),locate:never,repository:{resolve:never,folder:never,record:never,audit:never}},
},undefined,access);
const signed={'Cf-Access-Jwt-Assertion':assertion()};
function send(base,path,headers={},method='GET'){
  return application(new Request(base+path,{method,headers:{Host:new URL(base).host,'Sec-Fetch-Site':'same-origin',
    ...(method==='GET'?{}:{Origin:base}),...headers}}));
}
const profile='/auth/local/profile',session='/auth/local/session';
assert.equal((await send(origin,'/dashboard')).status,401);
assert.equal((await send(origin,profile,{...signed,Host:'other.example.org'})).status,403);
assert.equal((await send(origin,profile,{...signed,Origin:local})).status,403);
assert.equal((await send(origin,session,{...signed,Authorization:'Bearer ignored'})).status,404);
assert.equal((await send(origin,'/mcp',signed,'POST')).status,404);
assert.equal((await send(origin,'/api/local-machine/capabilities',signed)).status,404);
assert.equal(lookups,0);
assert.equal((await send(local,session,signed)).status,401);
const invalid=assertion().split('.');
invalid[2]=randomBytes(256).toString('base64url');
assert.equal((await send(origin,session,{'Cf-Access-Jwt-Assertion':invalid.join('.')})).status,401);
for(const changed of [{iss:'other'},{aud:'b'.repeat(64)},{exp:now-1},{sub:''},{type:'service'}]){
  assert.equal((await send(origin,session,{'Cf-Access-Jwt-Assertion':assertion(changed)})).status,401);
}
assert.equal((await send(origin,'/',signed)).headers.get('location'),'/dashboard');
assert.equal((await send(origin,'/dashboard',signed)).status,200);
assert.equal((await send(local,'/dashboard')).status,200);
const remote=await (await send(origin,profile,signed)).json();
assert.equal(remote.origin,origin);
assert.equal(remote.trustedLaptop,undefined);
const direct=await (await send(local,profile)).json();
assert.equal(direct.origin,local);
assert.equal(direct.trustedLaptop,true);
assert.equal(admissions.length,0);
assert.equal((await send(origin,session,{...signed,'X-Allura-Access-Source':'unverified'})).status,401);
assert.equal((await send(local,session,{'X-Allura-Access-Source':'unverified'})).status,401);
assert.equal(admissions.length,2);
assert.equal(admissions[0].source,createHash('sha256').update(issuer+'\0synthetic-person').digest('hex'));
assert.equal(admissions[1].source,'127.0.0.1');
assert.equal(admissions[0].limiter,admissions[1].limiter);
assert.equal(lookups,1);

// This route builds an internal session request. Its native check must
// retain the verified peer of the original, sanitized public request.
const body=JSON.stringify({groupId:'allura-test',workspaceId,requestId:randomUUID()});
const decision=await application(new Request(origin+'/auth/local/workspace/decision',{
  method:'POST',body,headers:{...signed,Host:new URL(origin).host,Origin:origin,
    'Sec-Fetch-Site':'same-origin','Content-Type':'application/json','Content-Length':String(Buffer.byteLength(body)),
    'X-Allura-CSRF':randomBytes(32).toString('base64url'),'X-Allura-Access-Source':'unverified'},
}));
assert.equal(decision.status,403);
assert.equal(sessionReads,3);
assert.equal(admissions.length,3);
assert.equal(admissions[2].source,admissions[0].source);
assert.equal(admissions[2].limiter,admissions[1].limiter);

// A public form cannot use a local form cookie or skip native CSRF.
const context='/auth/local/context?purpose=login';
const opened=await send(local,context);
assert.equal(opened.status,200);
const form=opened.headers.get('set-cookie').split(';')[0];
const {csrfToken}=await opened.json();
assert.ok(form.startsWith('__Host-allura_form=')&&csrfToken);
const headers={...signed,'Content-Type':'application/json',Cookie:form,'X-Allura-CSRF':csrfToken};
assert.equal((await send(origin,'/auth/local/login',headers,'POST')).status,401);
assert.equal((await send(origin,'/auth/local/login',{...headers,Origin:local},'POST')).status,403);
assert.equal((await send(origin,profile,{...signed,'Sec-Fetch-Site':'cross-site'})).status,403);
assert.equal((await send(origin,session,{...signed,Cookie:'__Host-allura_session=l.'+randomBytes(32).toString('base64url')})).status,401);
assert.equal(admissions.at(-1).source,admissions[0].source);
