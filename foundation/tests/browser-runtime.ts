import type {Page,BrowserContext,expect} from '@playwright/test';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import type * as fs from 'node:fs/promises';
import type * as path from 'node:path';
type Environment<T>={page:Page;context:BrowserContext;expect:typeof expect;data:T;action:(name:string)=>Promise<unknown>;fs:typeof fs;path:typeof path};

// All Playwright code runs on Node. Bun owns the real app and restricted DB.
// Import Playwright during setup. Do not start Chromium or the scenario clock
// until run() sends the trusted callback header, then a separate JSON payload.
const code=String.raw`import * as fs from 'node:fs/promises';import * as path from 'node:path';
 import {registerHooks} from 'node:module';
 const parent=Number(process.argv[1]);
 const standby=setInterval(()=>{if(process.ppid!==parent)process.exit(1);},500).unref();
 const idleLimit=setTimeout(()=>process.exit(1),Math.max(0,90000-process.uptime()*1000)).unref();
 const {chromium,expect:assertion}=await import('@playwright/test');
 let header,input='';
 for await(const chunk of process.stdin.setEncoding('utf8')){
  input+=chunk;
  if(header===undefined){
   const end=input.indexOf('\n');
   if(end>131072)throw new Error('fixture_header_limit');
   if(end>=0){header=input.slice(0,end);input=input.slice(end+1);}
  }
  if(input.length>131072)throw new Error('fixture_input_limit');
 }
 if(!header||!input||process.ppid!==parent)throw new Error('fixture_input_missing');
 const {source,started}=JSON.parse(header);
 if(typeof source!=='string'||!Number.isSafeInteger(started))throw new Error('fixture_header_invalid');
 clearInterval(standby);clearTimeout(idleLimit);
 // A dropped parent cannot renew the scenario deadline.
 for(const [ms,signal] of [[60000,'SIGTERM'],[65000,'SIGKILL']]){
  setTimeout(()=>process.kill(process.pid,signal),Math.max(0,started+ms-Date.now())).unref();
 }
 // Serve only our test callback from memory. Its module URL keeps imports
 // such as @axe-core/playwright relative to the same foundation directory.
 const id=new URL('./allura-scenario.mjs',import.meta.url).href;
 const hooks=registerHooks({
  resolve(key,context,next){return key===id?{url:id,format:'module',shortCircuit:true}:next(key,context);},
  load(url,context,next){return url===id?{format:'module',source,shortCircuit:true}:next(url,context);}
 });
 const {default:scenario}=await import(id).finally(()=>hooks.deregister());
 const {data,url,token}=JSON.parse(input);
 // Parent and child deadlines can fire together. Use one shutdown path and
 // let Node drain Playwright's asynchronous temporary-directory cleanup.
 const launching=chromium.launch({headless:true,handleSIGTERM:false});
 let terminating=false,closing;
 const closeChromium=()=>closing??=launching.then(browser=>browser.close());
 process.on('SIGTERM',async()=>{
  if(terminating)return;
  terminating=true;process.exitCode=1;
  try{await closeChromium();}catch{console.error('fixture_browser_close_failed');}
 });
 const browser=await launching;let page,checks=0;
 try{const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1440,height:1000},reducedMotion:'reduce'});page=await context.newPage();page.on('response',r=>{if(r.status()>=400)console.error('Fixture HTTP failure:',new URL(r.url()).pathname,r.status())});page.on('requestfailed',r=>console.error('Fixture request failure:',new URL(r.url()).pathname,r.failure()?.errorText));
 const expect=(...args)=>{checks++;return assertion(...args)};const action=async(name)=>{const response=await fetch(url+'/'+encodeURIComponent(name),{method:'POST',headers:{authorization:'Bearer '+token},signal:AbortSignal.timeout(10000)});if(!response.ok)throw new Error('fixture_action_failed');return response.json()};
 await scenario({page,context,expect,data,action,fs,path});console.log(JSON.stringify({browserAssertions:checks}));
 }catch(error){
  const view=page&&page.url()!=='about:blank'?await Promise.race([
   page.locator('main').evaluateAll(nodes=>nodes[0]?.innerText?.slice(0,4096)??'').catch(()=>''),
   new Promise(resolve=>setTimeout(()=>resolve(''),200).unref())
  ]):'';
  console.error('Synthetic fixture failure view:',view);throw error;
 }finally{await closeChromium();}`;

function launch(){
 return Bun.spawn(['node','--input-type=module','-e',code,String(process.pid)],{cwd:fileURLToPath(new URL('..',import.meta.url)),env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR},stdin:'pipe',stdout:'pipe',stderr:'inherit'});
}

// This private fixture-control listener is never bundled into the product.
// It exposes only explicitly supplied synthetic-fixture actions, not SQL/code.
async function drive<T>(child:ReturnType<typeof launch>,header:string,data:T,actions:Record<string,()=>Promise<unknown>>):Promise<number>{
 const token=randomBytes(32).toString('hex'),failures:unknown[]=[];
 const control=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
  const name=new URL(request.url).pathname.slice(1);
  if(request.method!=='POST'||request.headers.get('authorization')!==`Bearer ${token}`||!Object.hasOwn(actions,name)){return new Response(null,{status:403});}
  try{return Response.json((await actions[name]!())??null);}catch(error){failures.push(error);return new Response(null,{status:500});}
 }});
 try{
  const input=JSON.stringify({data,url:`http://127.0.0.1:${control.port}`,token});
  if(input.length>131072){throw new Error('fixture_input_limit');}
  await child.stdin.write(header+'\n');await child.stdin.write(input);await child.stdin.end();
  const output=await new Response(child.stdout).text(),exit=await child.exited;
  if(failures.length){throw failures[0];}if(exit!==0||output.length>4096){throw new Error('browser_scenario_failed');}const result=JSON.parse(output);if(!Number.isSafeInteger(result.browserAssertions)||result.browserAssertions<1){throw new Error('browser_assertions_missing');}console.log(output.trim());return result.browserAssertions;
 }finally{await control.stop(true);}
}

export async function withBrowserScenario<F extends {close():Promise<void>}>(setup:()=>Promise<F>){
 const child=launch();
 let used=false,closing:Promise<void>|undefined;
 async function stop(){
  // During setup only Node exists. During a run allow Chromium to close first.
  try{if(child.exitCode===null&&child.signalCode===null){child.kill(used?'SIGTERM':'SIGKILL');}}
  finally{await child.exited;}
 }
 const closeBrowser=()=>closing??=stop();
 async function run<T>(data:T,actions:Record<string,()=>Promise<unknown>>,scenario:(env:Environment<T>)=>Promise<void>):Promise<number>{
  if(used||closing){throw new Error('browser_scenario_already_closed');}
  used=true;
  const started=Date.now();
  const deadline=setTimeout(()=>child.kill('SIGTERM'),60000),kill=setTimeout(()=>child.kill('SIGKILL'),65000);
  try{
   if(child.exitCode!==null||child.signalCode!==null){throw new Error('browser_scenario_failed');}
   const header=JSON.stringify({started,source:`export default (${scenario.toString()});`});
   if(header.length>131072){throw new Error('fixture_header_limit');}
   return await drive(child,header,data,actions);
  }finally{
   try{await closeBrowser();}finally{clearTimeout(deadline);clearTimeout(kill);}
  }
 }
 try{
  const fixture=await setup();
  return {...fixture,run,async close(){try{await closeBrowser();}finally{await fixture.close();}}};
 }catch(error){await closeBrowser();throw error;}
}
