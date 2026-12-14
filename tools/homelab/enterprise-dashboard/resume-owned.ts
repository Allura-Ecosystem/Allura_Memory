// Test supervisor. Only the parent can create or remove the pilot's exact
// owned target. Child output is private and never relayed verbatim.
import {mkdtemp,rm,stat,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createDbTestTarget,dbTestConnection,dbTestDescription,closeDbTestTarget,DB_TEST_IMAGE} from '../src/db-test-target.ts';

type Start={url:string;interrupt:boolean};
export async function ownedInput(){
  if(!process.send||!process.connected||process.env.ALLURA_DISPOSABLE_DB_URL||process.env.ALLURA_DISPOSABLE_DB){
    throw new Error('Expected private supervisor channel');
  }
  const input=await new Promise<Start>(resolve=>{
    process.once('message',value=>resolve(value as Start));
    process.send!('waiting');
  });
  if(!/^postgres:\/\/postgres:[a-f0-9]{64}@127\.0\.0\.1:\d+\/allura_test$/.test(input.url)){
    throw new Error('Expected owned loopback target');
  }
  if(input.interrupt){
    await mkdtemp(join(tmpdir(),'interrupt-fixture-'));
    process.send('interrupt-ready');
    await Bun.sleep(10_000);
    throw new Error('Expected interruption');
  }
  process.disconnect();
  return input.url;
}

export function interruptedBySupervisor(signal:string|null,elapsed:number){
  return signal==='SIGTERM'&&elapsed>=0&&elapsed<5000;
}

// Linux detached children own a fresh process group. Stop using the number
// permanently once the group vanishes, or if its leader has been replaced.
async function trackGroup(child:Bun.Subprocess){
  const pid=child.pid;
  async function leader(){
    try{
      const data=await readFile('/proc/'+pid+'/stat','utf8');
      const fields=data.slice(data.lastIndexOf(')')+2).split(' ');
      if(Number(fields[2])!==pid){throw new Error('Missing private process group');}
      return fields[19];
    }catch(error){
      if((error as NodeJS.ErrnoException).code!=='ENOENT'){throw error;}
    }
  }
  const start=await leader();
  if(!start){throw new Error('No private group leader');}
  return async()=>{
    const current=await leader();
    if(current&&current!==start){throw new Error('Private group leader changed');}
    try{process.kill(-pid,'SIGKILL');}
    catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH'){return;}throw error;}
    for(let i=0;i<40;i++){
      await Bun.sleep(25);
      try{process.kill(-pid,0);}
      catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH'){return;}throw error;}
    }
    throw new Error('Private process group remains');
  };
}
async function drain(output:Promise<string[]>){
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    return await Promise.race([output,new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('Private worker output did not close')),1000);
    })]);
  }finally{clearTimeout(timer);}
}

export async function runOwned(worker:'session'|'journal'|'consent'|'bind'|'native'|'auto'|'soc'|'policy',interrupt=false){
  if(process.env.ALLURA_DISPOSABLE_DB_URL||process.env.ALLURA_DISPOSABLE_DB){throw new Error('No database overrides');}
  const runner=await Bun.file(new URL('../scripts/test-db.ts',import.meta.url)).text();
  const stop=runner.match(/const stop = '([^']+\/STOP)';/)?.[1];
  if(!stop||await Bun.file(stop).exists()){throw new Error('Direct-build STOP present or unmapped');}
  const image=Bun.spawnSync(['docker','image','inspect',DB_TEST_IMAGE],{stdout:'ignore',stderr:'ignore'});
  if(image.exitCode!==0){throw new Error('Missing pinned test image');}
  const deadline=performance.now()+120_000;
  const directory=await mkdtemp(join(tmpdir(),'owned-'+worker+'-'));
  let cancelled=false,interruptedAt=-Infinity;
  let child:Bun.Subprocess|undefined;
  function terminate(signal:NodeJS.Signals){
    if(!child||child.exitCode!==null||child.signalCode!==null){return;}
    try{process.kill(-child.pid,signal);}catch{child.kill(signal);}
  }
  function cancel(){cancelled=true;terminate('SIGTERM');}
  process.on('SIGINT',cancel);
  process.on('SIGTERM',cancel);
  try{
    const target=await createDbTestTarget();
    try{
      console.log(JSON.stringify(dbTestDescription(target)));
      const url=await dbTestConnection(target);
      if(cancelled){throw new Error('Cancelled before fixture startup');}
      const task=Bun.spawn([process.execPath,'test','tests/resume-'+worker+'-worker.test.ts'],{
        detached:true,stdin:'ignore',stdout:'pipe',stderr:'pipe',
        env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:directory},
        ipc(message,subprocess){
          if(message==='waiting'){subprocess.send({url,interrupt});}
          if(interrupt&&message==='interrupt-ready'){interruptedAt=performance.now();terminate('SIGTERM');}
        },
      });
      child=task;
      const remaining=deadline-performance.now();
      const timeout=setTimeout(cancel,Math.max(0,remaining-5000));
      const kill=setTimeout(()=>terminate('SIGKILL'),Math.max(0,remaining-3000));
      const streams=Promise.all([new Response(task.stdout).text(),new Response(task.stderr).text()]);
      try{
        const cleanup=await trackGroup(task);
        const exit=await task.exited;
        const elapsed=performance.now()-interruptedAt;
        await cleanup();
        const [output='',errors='']=await drain(streams);
        const visits=[...output.matchAll(/"browserAssertions":(\d+)/g)].map(match=>Number(match[1]));
        const browser=visits.reduce((sum,n)=>sum+n,0);
        const count=errors.match(/(\d+) expect\(\) calls/)?.[1];
        if(cancelled||performance.now()>deadline){throw new Error('Owned test cancelled or timed out');}
        if(interrupt){
          if(!interruptedBySupervisor(task.signalCode,elapsed)){throw new Error('Child interruption not observed');}
          console.log('PASS observed SIGTERM within 5s and private group removed');
          return {interrupted:true,exit,checks:0};
        }
        if(exit!==0||!count||visits.some(n=>!Number.isSafeInteger(n)||n<=0)||
          (worker==='session'||worker==='soc'||worker==='bind')&&!browser||worker==='policy'&&visits.length<3){
          const stage=errors.match(/safe-stage: ([a-z0-9-]{1,32})\b/)?.[1]??'worker';
          throw new Error('Owned test failed at '+stage);
        }
        console.log(JSON.stringify({worker,childAssertions:Number(count),browserAssertions:browser,browserVisits:visits,exit}));
        return {interrupted:false,exit,checks:Number(count)};
      }finally{
        clearTimeout(timeout);clearTimeout(kill);
        terminate('SIGKILL');
        await task.exited;
      }
    }finally{
      await closeDbTestTarget(target);
      console.log('Verified removed owned container allura-direct-test-'+target.id);
    }
  }finally{
    process.off('SIGINT',cancel);process.off('SIGTERM',cancel);
    await rm(directory,{recursive:true,force:true});
    if(await stat(directory).catch(error=>{if(error.code!=='ENOENT'){throw error;}})){throw new Error('Owned directory remains');}
    console.log('Verified private worker directory removed');
  }
}
