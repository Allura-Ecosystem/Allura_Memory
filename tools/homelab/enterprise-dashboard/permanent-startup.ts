// Appended to the pinned core server in the combined private package only.
// Keep the pilot's implementation for provenance, but never run its older listener.
void main;
if(import.meta.main){
  console.error(JSON.stringify({outcome:'unavailable',reason:'permanent_provisioning_required'}));
  process.exit(1);
}

import {systemLifetimeManifestMatches} from './local-identity-contract.ts';
import {verifyApprovedSemanticRelease,verifyOwnerCapacityRelease,verifyWorkspaceGrantsRelease} from './core-release.ts';

type ApplicationInput=Parameters<typeof import('./resume-app.ts').createResumeApplication>[0];
export type PermanentHost=Omit<ApplicationInput,'store'|'dashboard'>&
  Required<Pick<ApplicationInput,'observations'|'clients'|'offer'|'codexMachines'>>;

async function permanentMigrations(){
  const {inputs}=await verifyCoreRelease(root);
  await verifyApprovedSemanticRelease(root);
  await verifyOwnerCapacityRelease(root);
  await verifyWorkspaceGrantsRelease(root);
  const services:Record<string,string>=JSON.parse('__PERMANENT_INPUTS__');
  if(Object.keys(inputs).length!==165||Object.entries(services).some(([path,digest])=>inputs[path]!==digest)){
    throw new Error('permanent_service_mismatch');
  }
  const packed=Object.keys(inputs).filter(path=>path.startsWith('migrations/')).sort()
    .map(path=>({version:Number(path.slice(11,14)),digest:inputs[path]!}));
  const migrations=(await readMigrationManifest(true,true,true,true,true,true,true,true,true,
    true,true,true,true,true,true,true,true)).map(({version,digest})=>({version,digest}));
  if(!systemLifetimeManifestMatches(packed,migrations)){throw new Error('permanent_migration_mismatch');}
  return migrations;
}

type PermanentProject=NonNullable<PermanentHost['additionalProjects']>[number];

function copyProject<T extends PermanentProject>(source:T){
  const value={...source};
  // Keep the host's live providers. Pin routing inputs before asynchronous
  // startup, including the list of provisioned workspaces.
  const options=value.options;
  return {...value,options:{...options,partition:{...options?.partition}}};
}

function requireProvision(input:PermanentHost){
  const {clients,observations}=input;
  const pins=input.codexMachines;
  if(!clients?.db||!observations?.peer||!(observations.requests instanceof WeakMap)||
    !Array.isArray(clients.managedIds)||typeof pins!=='string'||
    [input.peer,input.offer,clients.observe,clients.candidates,clients.account,clients.now]
      .some(provider=>typeof provider!=='function')){
    throw new Error('permanent_provisioning_required');
  }
  for(const {reader,writer,options,observe,human} of [input,...(input.additionalProjects??[])]){
    if(!reader||!writer||!clients.managedIds.includes(options?.device)||
      !pins.split(',').some(pin=>pin.split(':')[0]===options.device)||
      [observe,human,options?.locate,options?.repository?.resolve,options?.repository?.folder,
        options?.repository?.record,options?.repository?.audit].some(provider=>typeof provider!=='function')){
      throw new Error('permanent_provisioning_required');
    }
  }
}

export function startPermanentApplication(host:PermanentHost){
  return openPermanent(host,'internal');
}

// The launcher owns trusted providers. Network requests always use the
// accepted socket for their peer, independently of in-process dispatch.
export function startPermanentListener(host:PermanentHost,endpoint:'profile'|'loopback',browser?:HostedProfile){
  if(endpoint!=='profile'&&endpoint!=='loopback'){throw new Error('permanent_endpoint_required');}
  return openPermanent(host,endpoint,browser);
}

type HostedProfile=ReturnType<typeof hostedDashboardAccess>;
export function verifiedHostedProfile(browser:HostedProfile){
  const {ALLURA_DASHBOARD_ORIGIN:origin,ALLURA_ACCESS_ISSUER:issuer,ALLURA_DASHBOARD_AUDIENCE:audience}=process.env;
  if(!origin||!issuer||!audience||browser.origin!==origin||browser.issuer!==issuer||browser.audience!==audience){
    throw new Error('permanent_hosted_unsupported');
  }
  return hostedDashboardAccess(origin,issuer,audience);
}

async function openPermanent(host:PermanentHost,endpoint:'internal'|'profile'|'loopback',browser?:HostedProfile){
  // Validate exactly the own properties retained for application construction.
  const input=copyProject(host);
  if(input.additionalProjects!==undefined){
    if(!Array.isArray(input.additionalProjects)){throw new Error('permanent_provisioning_required');}
    input.additionalProjects=input.additionalProjects.map(copyProject);
  }
  if(Bun.version!=='1.3.14'){throw new Error('permanent_runtime_unsupported');}
  const hosted=browser===undefined?undefined:verifiedHostedProfile(browser);
  const configured=['ALLURA_DASHBOARD_ORIGIN','ALLURA_ACCESS_ISSUER','ALLURA_DASHBOARD_AUDIENCE'].some(key=>process.env[key]!==undefined);
  if(input?.config?.location==='cloud'||(hosted?endpoint!=='profile':configured)){
    throw new Error('permanent_hosted_unsupported');
  }
  const migrations=await permanentMigrations();
  if(!input?.config){throw new Error('permanent_provisioning_required');}
  requireProvision(input);
  const {databaseUrl,...profile}=input.config;
  const config=parseLocalIdentityConfig(profile,{ALLURA_IDENTITY_DATABASE_URL:databaseUrl});
  if(hosted?.origin===config.origin){throw new Error('permanent_hosted_unsupported');}
  const tls=endpoint==='internal'?undefined:await loadCoreTls(config.tls);
  if(tls){
    const leaf=new X509Certificate(tls.cert),now=Date.now();
    if(createHash('sha256').update(leaf.raw).digest('hex')!==config.tlsLeafSha256||
       !leaf.checkHost(new URL(config.origin).hostname)||!(Date.parse(leaf.validFrom)<=now&&now<Date.parse(leaf.validTo))){
      throw new Error('permanent_tls_mismatch');
    }
  }
  const {createResumeApplication}=await import('./resume-app.ts');
  const anchor=await LocalSecurityAnchor.load(config.securityDirectory);
  // The reserved connection holds the serving lease for this entire lifetime.
  const pool=new SQL(databaseUrl,{max:1,connectionTimeout:5,idleTimeout:0,maxLifetime:0});
  let store:LocalIdentityPersistence|undefined;
  async function release(){
    try{await store?.close();}finally{await pool.close();}
  }
  try{
    store=await LocalIdentityPersistence.start(pool,anchor,{
      installationId:config.installationId,origin:config.origin,profileDigest:config.profileDigest,
      profilePreimage:identityProfilePreimage(config),migrations});
    let stopping:Promise<void>|undefined;
    const pending=new Set<Promise<unknown>>();
    function track(work:Promise<unknown>){
      pending.add(work);
      const done=()=>pending.delete(work);
      void work.then(done,done);
    }
    const networkPeers=new WeakMap<Request,string>(),localPeer=input.peer;
    const peer=(request:Request)=>networkPeers.get(request)??localPeer(request);
    const provision=Object.assign(input,{config,store,peer,dashboard:join(root,'dashboard')});
    const application=await createResumeApplication(provision,track,hosted);
    async function fetch(request:Request){
      if(stopping){throw new Error('permanent_application_closed');}
      // A host callback can synchronously request shutdown during dispatch.
      const response=Promise.resolve().then(()=>application(request));
      track(response);
      return response;
    }
    const listener=tls?Bun.serve({
      hostname:endpoint==='profile'?config.host:'127.0.0.1',
      port:endpoint==='profile'?config.port:0,tls,maxRequestBodySize:8192,idleTimeout:10,
      fetch(request,server){
        const remote=server.requestIP(request);
        const url=new URL(request.url);
        if(!remote||request.headers.get('host')!==url.host||
           (url.origin!==config.origin&&url.origin!==hosted?.origin)){
          return new Response(null,{status:403,headers:{'Cache-Control':'no-store'}});
        }
        networkPeers.set(request,remote.address);
        return fetch(request);
      },
      error:()=>Response.json({outcome:'unavailable'},{status:503,headers:{'Cache-Control':'no-store'}}),
    }):undefined;
    async function shutdown(){
      try{await listener?.stop(false);}
      finally{
        // An admitted request may register a capture after shutdown begins.
        while(pending.size){await Promise.allSettled(pending);}
        await release();
      }
    }
    return {fetch,port:listener?.port,close:()=>stopping??=shutdown()};
  }catch(error){
    await release();
    throw error;
  }
}

// An identity comparison for a stopped installation, not a database backup.
// Only the signed head, profile and migration chain contribute to the output.
// The operator must retain the original witness separately from the copy.
export async function offlineIdentityWitness(
  configuration:PermanentHost['config'],version:52|53,expected?:string,
){
  if((version!==52&&version!==53)||(expected!==undefined&&!/^[0-9a-f]{64}$/.test(expected))){
    throw new Error('invalid_recovery_request');
  }
  const {databaseUrl,...profile}=configuration;
  const config=parseLocalIdentityConfig(profile,{ALLURA_IDENTITY_DATABASE_URL:databaseUrl});
  if(config.location!=='laptop'){throw new Error('permanent_hosted_unsupported');}
  const migrations=(await permanentMigrations()).slice(0,version);
  const pool=new SQL(databaseUrl,{max:1,connectionTimeout:5});
  try{
    return await pool.begin(async tx=>{
      await tx`SET TRANSACTION READ ONLY`;
      await tx`SET LOCAL statement_timeout = '5s'`;
      const [lease]=await tx`SELECT pg_try_advisory_xact_lock(1095520850,2) AS offline`;
      if(!lease?.offline){throw new Error('recovery_requires_offline');}
      const [quiet]=await tx`SELECT pg_try_advisory_xact_lock_shared(1095520850,1) AS stable`;
      if(!quiet?.stable){throw new Error('recovery_requires_offline');}
      const [row]=await tx`SELECT allura.local_identity_manifest_v1() AS manifest`;
      const state=row?.manifest as import('./local-identity-persistence.ts').IdentityManifest|undefined;
      const matches=version===52?workspaceGrantsManifestMatches:systemLifetimeManifestMatches;
      if(state?.phase!=='active'||state.restoreState!=='ready'||state.installationId!==config.installationId||
        state.origin!==config.origin||state.profileDigest!==config.profileDigest||!matches(state.migrations,migrations)){
        throw new Error('recovery_profile_mismatch');
      }
      const {installationId,epoch,sequence,head,committedAt}=state;
      const anchor=await LocalSecurityAnchor.load(config.securityDirectory);
      await anchor.assertCurrent({installationId,epoch,sequence,head,committedAt});
      const witness=createHash('sha256').update(JSON.stringify(['allura-offline-identity-v1',
        installationId,epoch,sequence,head,committedAt,config.profileDigest,migrations])).digest('hex');
      if(expected!==undefined&&witness!==expected){throw new Error('recovery_witness_mismatch');}
      return witness;
    });
  }finally{await pool.close();}
}
