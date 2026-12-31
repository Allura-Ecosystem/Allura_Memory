import {createHash,timingSafeEqual} from 'node:crypto';
import {isAbsolute,normalize} from 'node:path';
import {validScope,type Scope} from './authority.ts';
import {validWorkspaceName} from './dashboard-contract.ts';
import {type BumblebeeScannerOptions} from './bumblebee-lease-api.ts';
import {parseHumanIdentity,type HumanConfig} from './human-proof.ts';
export type EmbeddingConfig=Readonly<{provider:'openai';model:'text-embedding-3-small';dimensions:384}>;
export type OAuthConfig=Readonly<{host:'127.0.0.1';port:number;issuer:string;resource:string;consentOrigin:string;client:Readonly<{clientId:string;name:string;redirectUris:readonly string[];actions:readonly string[]}>}>;
export type WorkspaceLabel=Readonly<Scope&{workspaceName:string}>;
export type CoreConfig={workspaceLabel?:WorkspaceLabel;workCapability?:'work-plane-compatibility-v1';oauth?:OAuthConfig;host:'127.0.0.1';port:number;origin:string;mode:'human'|'machine-only';human:HumanConfig|undefined;databaseUrl:string;cursorKey:Uint8Array;embedding?:EmbeddingConfig;scanner?:BumblebeeScannerOptions;tls?:Readonly<{certificateFile:string;privateKeyFile:string}>};
function labelBytes({groupId,workspaceId,workspaceName}:WorkspaceLabel){
 if(typeof groupId!=='string'||typeof workspaceId!=='string'||workspaceId!==workspaceId.toLowerCase()||
    !validScope({groupId,workspaceId})||!validWorkspaceName(workspaceName)){throw new Error();}
 return Buffer.from(JSON.stringify(['allura-private-workspace-v1',groupId,workspaceId,workspaceName]));
}
export function workspaceLabelDigest(label:WorkspaceLabel){
 return createHash('sha256').update(labelBytes(label)).digest('hex');
}
function parseLabel(encoded:string|undefined,pin:string|undefined):WorkspaceLabel{
 if(!pin||!encoded||encoded.length>1024||!/^[A-Za-z0-9_-]+$/.test(encoded)){throw new Error();}
 const bytes=Buffer.from(encoded,'base64url');
 const tuple:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
 if(!Array.isArray(tuple)||tuple.length!==4){throw new Error();}
 const [,groupId,workspaceId,workspaceName]=tuple;
 const label={groupId,workspaceId,workspaceName};
 // Re-encoding checks the domain tag, canonical JSON and unpadded base64url.
 if(labelBytes(label).toString('base64url')!==encoded||workspaceLabelDigest(label)!==pin){throw new Error();}
 return Object.freeze(label);
}
function parseTlsPaths(input:Record<string,unknown>):NonNullable<CoreConfig['tls']>{
 const t=input.tls as Record<string,unknown>;if(!t||typeof t!=='object'||Array.isArray(t)||Object.keys(t).length!==2||Object.keys(t).some(k=>!['certificateFile','privateKeyFile'].includes(k))){throw new Error();}for(const v of Object.values(t)){if(typeof v!=='string'||v.length>4096||v.includes('\0')||!isAbsolute(v)||normalize(v)!==v){throw new Error();}}
 return {certificateFile:t.certificateFile as string,privateKeyFile:t.privateKeyFile as string};}
// Bootstrap and passthrough processes need the public human/TLS contract
// without receiving a database login, cursor key or integration credentials.
export function privateCoreProfile(raw:unknown){
 if(!raw||typeof raw!=='object'||Array.isArray(raw)){throw new Error();}
 const input=raw as Record<string,unknown>;
 if(Object.keys(input).some(key=>!['mode','origin','issuer','audience','keys','port','tls','workspaceLabelSha256'].includes(key))||
    (Object.hasOwn(input,'mode')&&input.mode!=='human')||typeof input.origin!=='string'||
    typeof input.port!=='number'||!Number.isSafeInteger(input.port)||input.port<1||input.port>65535||input.port===5432){throw new Error();}
 const origin=new URL(input.origin);
 if(origin.origin!==input.origin||origin.username||origin.password){throw new Error();}
 let workspaceLabelSha256:string|undefined;
 if(Object.hasOwn(input,'workspaceLabelSha256')){
  if(typeof input.workspaceLabelSha256!=='string'||!/^[0-9a-f]{64}$/.test(input.workspaceLabelSha256)){throw new Error();}
  workspaceLabelSha256=input.workspaceLabelSha256;
 }
 return {origin:input.origin,human:parseHumanIdentity(input,origin),port:input.port,tls:parseTlsPaths(input),workspaceLabelSha256};
}
export function parseCoreConfig(raw:unknown,environment:Readonly<Record<string,string|undefined>>):CoreConfig{
 try{
  if(!raw||typeof raw!=='object'||Array.isArray(raw)){throw new Error();}const input=raw as Record<string,unknown>;
  const mode=Object.hasOwn(input,'mode')?input.mode:'human';if(!['human','machine-only'].includes(mode as string)||!Number.isSafeInteger(input.port)||(input.port as number)<0||(input.port as number)>65535||typeof input.origin!=='string'){throw new Error();}
  const machineOnly=mode==='machine-only',allowed=machineOnly?['mode','origin','port','tls','scanner','embedding']:['mode','origin','issuer','audience','port','keys','scanner','tls','embedding','oauth','workCapability','workspaceLabelSha256'];
  if(Object.keys(input).some(k=>!allowed.includes(k))){throw new Error();}
  let workspaceLabel:WorkspaceLabel|undefined;
  if(Object.hasOwn(input,'workspaceLabelSha256')||environment.ALLURA_WORKSPACE_LABEL_B64URL!==undefined){
   workspaceLabel=parseLabel(environment.ALLURA_WORKSPACE_LABEL_B64URL,privateCoreProfile(input).workspaceLabelSha256);
  }
  if(Object.hasOwn(input,'workCapability')&&input.workCapability!=='work-plane-compatibility-v1'){throw new Error();}
  const origin=new URL(input.origin);if(origin.origin!==input.origin||origin.username||origin.password){throw new Error();}
  let human:HumanConfig|undefined;
  if(machineOnly){if(!['http:','https:'].includes(origin.protocol)||origin.hostname!=='127.0.0.1'||Number(origin.port||(origin.protocol==='https:'?'443':'80'))!==input.port){throw new Error();}}
  else{human=parseHumanIdentity(input,origin);}
  const supplied=environment.ALLURA_DATABASE_URL;if(!supplied){throw new Error();}const database=new URL(supplied);if(!['postgres:','postgresql:'].includes(database.protocol)||!['127.0.0.1','[::1]'].includes(database.hostname)||database.username!=='allura_app'||!database.password||database.search||database.hash||!/^\/[a-z][a-z0-9_]{0,62}$/.test(database.pathname)){throw new Error();}
  const encoded=environment.ALLURA_CURSOR_KEY;if(!encoded){throw new Error();}const cursorKey=Buffer.from(encoded,'base64url');if(cursorKey.byteLength!==32||cursorKey.toString('base64url')!==encoded){throw new Error();}
  let tls:CoreConfig['tls'],scanner:CoreConfig['scanner'];
  if(Object.hasOwn(input,'tls')){tls=parseTlsPaths(input);}
  if(machineOnly&&((origin.protocol==='https:')!==!!tls)){throw new Error();}
  if(Object.hasOwn(input,'scanner')){const s=input.scanner as Record<string,unknown>;if(!tls||!s||typeof s!=='object'||Array.isArray(s)||Object.keys(s).length!==2||Object.keys(s).some(k=>!['leaseKeyRevision','redactionKeyRevision'].includes(k))||Object.values(s).some(v=>typeof v!=='string'||!/^[-a-zA-Z0-9._:]{1,64}$/.test(v))){throw new Error();}
   const key=(name:string)=>{const text=environment[name];if(!text){throw new Error();}const bytes=Buffer.from(text,'base64url');if(bytes.length!==32||bytes.toString('base64url')!==text||timingSafeEqual(bytes,cursorKey)){throw new Error();}return bytes;},leaseKey=key('ALLURA_BUMBLEBEE_LEASE_KEY'),redactionKey=key('ALLURA_BUMBLEBEE_REDACTION_KEY');if(timingSafeEqual(leaseKey,redactionKey)){throw new Error();}scanner={leaseKey,redactionKey,keyRevision:s.leaseKeyRevision as string,redactionKeyRevision:s.redactionKeyRevision as string};
  }
  let embedding:EmbeddingConfig|undefined;
  if(Object.hasOwn(input,'embedding')){const e=input.embedding as Record<string,unknown>;if(!e||typeof e!=='object'||Array.isArray(e)||Object.keys(e).length!==3||e.provider!=='openai'||e.model!=='text-embedding-3-small'||e.dimensions!==384||!environment.ALLURA_OPENAI_API_KEY||!/^[\x21-\x7e]{1,4096}$/.test(environment.ALLURA_OPENAI_API_KEY)){throw new Error();}embedding={provider:'openai',model:'text-embedding-3-small',dimensions:384};}
  let oauth:OAuthConfig|undefined;
  if(Object.hasOwn(input,'oauth')){
   const o=input.oauth as Record<string,unknown>;
   if(!o||typeof o!=='object'||Array.isArray(o)||Object.keys(o).length!==5||Object.keys(o).some(k=>!['port','issuer','resource','consentOrigin','client'].includes(k))||!Number.isSafeInteger(o.port)||(o.port as number)<1||(o.port as number)>65535||o.port===input.port||o.issuer!==`http://127.0.0.1:${o.port}`||o.resource!==`${input.origin}/mcp`||o.consentOrigin!==input.origin){throw new Error();}
   const c=o.client as Record<string,unknown>;
   if(!c||typeof c!=='object'||Array.isArray(c)||Object.keys(c).length!==4||Object.keys(c).some(k=>!['clientId','name','redirectUris','actions'].includes(k))||typeof c.clientId!=='string'||!/^[-a-zA-Z0-9._:]{1,128}$/.test(c.clientId)||typeof c.name!=='string'||!c.name.trim()||c.name.length>128||/[\x00-\x1f\x7f]/.test(c.name)){throw new Error();}
   if(!Array.isArray(c.redirectUris)||c.redirectUris.length<1||c.redirectUris.length>8||new Set(c.redirectUris).size!==c.redirectUris.length){throw new Error();}
   for(const uri of c.redirectUris){if(typeof uri!=='string'||uri.length>2048||uri.includes('#')||/[\x00-\x20\\]/.test(uri)){throw new Error();}const u=new URL(uri);if(u.href!==uri||u.username||u.password||!(u.protocol==='https:'||(u.protocol==='http:'&&u.hostname==='127.0.0.1'&&u.port))||u.search){throw new Error();}}
   const ceiling=['memory:read','memory:capture','evidence:read','proposal:write','review:read','memory:delete','audit:read','health:read','memory:selected:read'];
   if(!Array.isArray(c.actions)||c.actions.length<1||c.actions.length>ceiling.length||new Set(c.actions).size!==c.actions.length||c.actions.some(v=>!ceiling.includes(v))){throw new Error();}
   oauth=Object.freeze({host:'127.0.0.1',port:o.port as number,issuer:o.issuer as string,resource:o.resource as string,consentOrigin:o.consentOrigin as string,client:Object.freeze({clientId:c.clientId,name:c.name,redirectUris:Object.freeze([...c.redirectUris]) as readonly string[],actions:Object.freeze([...c.actions]) as readonly string[]})});
  }
  return {...(workspaceLabel?{workspaceLabel}:{}),...(input.workCapability==='work-plane-compatibility-v1'?{workCapability:'work-plane-compatibility-v1' as const}:{}),host:'127.0.0.1',port:input.port as number,origin:input.origin,mode:mode as CoreConfig['mode'],human,databaseUrl:supplied,cursorKey,...(oauth?{oauth}:{}),...(embedding?{embedding}:{}),...(tls?{tls}:{}),...(scanner?{scanner}:{})};
 }catch{throw new Error('core_configuration_invalid');}
}
