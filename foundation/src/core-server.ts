import {SQL} from 'bun';
import {readFile,lstat} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {parseCoreConfig} from './core-config.ts';
import {privateJson} from './private-plan.ts';
import {verifyCoreRelease} from './core-release.ts';
import {createCoreGateway} from './core-api.ts';
import {createDashboardHandler} from './dashboard-server.ts';
import {join} from 'node:path';
import {createEmbedder} from './embedding.ts';
import {loadCoreTls} from './core-tls.ts';
import {BUMBLEBEE} from './bumblebee-contract.ts';
import {startOAuthHttp,stopOAuthHttp} from './oauth-http.ts';
import {LocalOAuthProvider} from './oauth-provider.ts';
import {type Server} from 'node:http';
const root=fileURLToPath(new URL('..',import.meta.url));
async function main(){
 const deadline=setTimeout(()=>{console.error(JSON.stringify({outcome:'unavailable',reason:'core_start_timeout'}));process.exit(1);},30000);
 let sql:SQL|undefined,oauth:Server|undefined,server:ReturnType<typeof Bun.serve>|undefined;
 try{
  if(process.argv.length!==3||Bun.version!=='1.3.14'){throw new Error();}const release=await verifyCoreRelease(root),metadata=await lstat(process.argv[2]!);if(!metadata.isFile()||metadata.isSymbolicLink()||metadata.size>65536){throw new Error();}
  const {withVerifiedStartup}=await import('./core-startup.ts');
  const bytes=await readFile(process.argv[2]!),raw:unknown=JSON.parse(bytes.toString('utf8'));
  // A pinned profile must use the same unambiguous JSON as the approved plan.
  const pinned=raw!==null&&typeof raw==='object'&&Object.hasOwn(raw,'workspaceLabelSha256');
  const config=parseCoreConfig(pinned?privateJson(bytes):raw,process.env),tls=config.tls?await loadCoreTls(config.tls):undefined;sql=new SQL(config.databaseUrl,{max:16,connectionTimeout:5,idleTimeout:30});
  const oauthProvider=config.oauth?new LocalOAuthProvider(sql,config.oauth):undefined;
  const provider=await createEmbedder(config.embedding,process.env),handler=await createDashboardHandler(createCoreGateway(sql,config.human,config.origin,config.cursorKey,provider,undefined,config.scanner,config.mode,oauthProvider,config.workCapability,config.workspaceLabel),join(root,'dashboard'),config.mode);
  let ready=false;
  await withVerifiedStartup(sql,config.databaseUrl,process.env.ALLURA_STARTUP_PASSWORD,async app=>{
    const schema=await app`SELECT to_regclass('allura.events') IS NOT NULL
      AND to_regclass('allura.semantic_versions') IS NOT NULL
      AND to_regclass('allura.source_vectors') IS NOT NULL
      AND to_regclass('allura.operation_observations') IS NOT NULL
      AND to_regprocedure('allura.claim_index(text,uuid,text,uuid,text)') IS NOT NULL
      AND has_function_privilege('allura.claim_index(text,uuid,text,uuid,text)','EXECUTE')
      AND to_regprocedure('allura.finish_index(text,uuid,text,uuid,uuid,jsonb,boolean,text)') IS NOT NULL
      AND has_function_privilege('allura.finish_index(text,uuid,text,uuid,uuid,jsonb,boolean,text)','EXECUTE')
      AND to_regprocedure('allura.index_candidates(text,uuid,integer,text)') IS NOT NULL
      AND has_function_privilege('allura.index_candidates(text,uuid,integer,text)','EXECUTE')
      AND to_regprocedure('allura.retrieval_event_vectors(text,uuid,integer,text)') IS NOT NULL
      AND has_function_privilege('allura.retrieval_event_vectors(text,uuid,integer,text)','EXECUTE')
      AND to_regprocedure('allura.scoped_operational_health(text,uuid,text)') IS NOT NULL
      AND has_function_privilege('allura.scoped_operational_health(text,uuid,text)','EXECUTE') AS ready`;
    if(!schema[0]?.ready){throw new Error();}
    server=Bun.serve({hostname:config.host,port:config.port,...(tls?{tls}:{}),maxRequestBodySize:config.scanner?BUMBLEBEE.maxWireBytes:65536,idleTimeout:10,
      fetch:request=>ready?handler(request):new Response(null,{status:503}),error:()=>Response.json({outcome:'unavailable'},{status:503})});
    if(config.oauth&&oauthProvider){oauth=await startOAuthHttp(config.oauth,oauthProvider,()=>ready);}
  });
  ready=true;clearTimeout(deadline);
  console.log(JSON.stringify({event:'listening',host:config.host,port:server!.port,contract:release.contract,sourceHead:release.sourceHead,sourceDirty:release.sourceDirty,embedding:provider.identity}));
  let stopping=false;const stop=async()=>{if(stopping){return;}stopping=true;const limit=setTimeout(()=>process.exit(1),5000);try{if(oauth){await stopOAuthHttp(oauth);}await server!.stop();await sql!.close();clearTimeout(limit);process.exit(0);}catch{process.exit(1);}};
  process.once('SIGTERM',()=>{void stop();});process.once('SIGINT',()=>{void stop();});
 }catch{if(oauth){await stopOAuthHttp(oauth).catch(()=>{});}if(server){await server.stop(true).catch(()=>{});}if(sql){await sql.close().catch(()=>{});}console.error(JSON.stringify({outcome:'unavailable',reason:'core_start_failed'}));process.exit(1);}
}
if(import.meta.main){await main();}
