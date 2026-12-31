import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open,realpath} from 'node:fs/promises';
import {isAbsolute,normalize} from 'node:path';
import {privateCoreProfile} from './core-config.ts';

export function objectFields(value:unknown,keys:readonly string[]):Record<string,unknown>{
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==keys.length||keys.some(key=>!Object.hasOwn(value,key))){throw new Error();}
 return value as Record<string,unknown>;
}
export function privateJson(bytes:Uint8Array):unknown{
 const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
 const result:unknown=JSON.parse(text);
 // Require ordinary JSON spellings and reject duplicate keys, including
 // escaped aliases. Whitespace between tokens is allowed.
 const compact=text.replace(/"(?:\\.|[^"\\])*"|[ \t\n\r]+/g,part=>part.startsWith('"')?part:'');
 if(JSON.stringify(result)!==compact){throw new Error();}
 return result;
}
async function readPlan(path:string,privateSubjects=false){
 if(!isAbsolute(path)||normalize(path)!==path||await realpath(path)!==path){throw new Error();}
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const info=await file.stat();
  if(!info.isFile()||info.size<2||info.size>65536||(info.mode&0o022)!==0){throw new Error();}
  if(privateSubjects&&(info.uid!==process.geteuid?.()||info.nlink!==1||![0o400,0o600].includes(info.mode&0o7777))){throw new Error();}
  const bytes=Buffer.alloc(info.size+1);
  const {bytesRead}=await file.read(bytes,0,bytes.length,0);
  if(bytesRead!==info.size){throw new Error();}
  const content=bytes.subarray(0,bytesRead);
  return {value:privateJson(content),sha256:createHash('sha256').update(content).digest('hex')};
 }finally{await file.close();}
}
export async function privatePlan(configPath:string,planPath:string,privateSubjects=false){
 const config=await readPlan(configPath),plan=await readPlan(planPath,privateSubjects);
 if(!plan.value||typeof plan.value!=='object'||!('configSha256' in plan.value)||plan.value.configSha256!==config.sha256){throw new Error();}
 return {profile:privateCoreProfile(config.value),plan:plan.value,sha256:plan.sha256};
}
