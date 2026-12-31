import {type TransactionSQL} from 'bun';
import {createReadStream,fstatSync,readlinkSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {authenticateHuman,type HumanConfig} from './authentication.ts';
import {resolveAuthority,validScope} from './authority.ts';
import {DatabaseStore} from './persistence.ts';
import {workspaceLabelDigest} from './core-config.ts';
import {validWorkspaceName} from './dashboard-contract.ts';
import {objectFields,privateJson,privatePlan} from './private-plan.ts';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function ordinary(text:unknown,max:number):text is string{
 return typeof text==='string'&&!!text&&text===text.trim()&&Buffer.byteLength(text)<=max&&!/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(text);
}
type Slot='owner'|'reviewer'|'contributor';
function person(value:unknown,slot:Slot){
 const {subject,principalId,role,reviewApprove}=objectFields(value,['subject','principalId','role','reviewApprove']);
 if(!ordinary(subject,512)||typeof principalId!=='string'||!uuid.test(principalId)||
    role!==(slot==='owner'?'workspace_admin':'curator')||reviewApprove!==(slot==='reviewer')){throw new Error();}
 return {slot,subject,principalId,role,reviewApprove};
}
async function requireAnonymousInput(){
 const input=fstatSync(0,{bigint:true});
 if(process.platform!=='linux'){throw new Error();}
 const link=readlinkSync('/proc/self/fd/0');
 if(input.isFIFO()&&link==='pipe:['+input.ino+']'){return;}
 if(!input.isSocket()||link!=='socket:['+input.ino+']'){throw new Error();}
 // Bun.spawn uses an unnamed connected AF_UNIX stream for stdin. Refuse
 // network sockets and filesystem/abstract named listeners or endpoints.
 const table=createReadStream('/proc/self/net/unix');
 const lines=createInterface({input:table});
 try{
  for await(const line of lines){
   if(table.bytesRead>1048576){throw new Error();}
   const fields=line.trim().split(/\s+/);
   if(fields[6]===String(input.ino)&&fields.length===7&&fields[4]==='0001'&&fields[5]==='03'){return;}
  }
 }finally{lines.close();table.destroy();}
 throw new Error();
}
async function approvals(config:HumanConfig,digest:string,people:ReturnType<typeof person>[]){
 // No assertion can be passed in a file, argument, environment or TTY.
 await requireAnonymousInput();
 const parts:Buffer[]=[];let total=0;
 try{
  for await(const bytes of process.stdin){
   const part=bytes as Buffer;total+=part.byteLength;
   if(total>(people.length===2?35000:52000)){throw new Error();}
   parts.push(part);
  }
  const raw=Buffer.concat(parts);
  try{
   const proof=objectFields(privateJson(raw),people.map(p=>p.slot));
   return people.map(expected=>{
    const value=proof[expected.slot];
    const {assertion,acceptedPlanSha256}=objectFields(value,['assertion','acceptedPlanSha256']);
    if(acceptedPlanSha256!==digest||typeof assertion!=='string'){throw new Error();}
    const identity=authenticateHuman({assertion},config);
    if(identity.kind!=='human'||identity.subject!==expected.subject){throw new Error();}
    return {identity,expected};
   });
  }finally{raw.fill(0);}
 }finally{for(const part of parts){part.fill(0);}}
}

// Called exclusively from the one-shot installer. The same transaction must
// have established an empty target before invoking the provisioning callback.
export async function preparePrivateInstall(configPath:string,planPath:string){
 const {profile,plan,sha256}=await privatePlan(configPath,planPath,true);
 const includeContributor=Object.hasOwn(plan,'contributor');
 const values=objectFields(plan,['configSha256','systemIdentifier','database','databaseOid','groupId','workspaceId','workspaceName','owner','reviewer',...(includeContributor?['contributor']:[])]);
 const {systemIdentifier,database,databaseOid,groupId,workspaceId,workspaceName}=values;
 if(typeof systemIdentifier!=='string'||!/^\d{1,20}$/.test(systemIdentifier)||typeof database!=='string'||!/^[a-z][a-z0-9_]{0,62}$/.test(database)||
    typeof databaseOid!=='string'||!/^\d{1,10}$/.test(databaseOid)||typeof groupId!=='string'||typeof workspaceId!=='string'||
    !validScope({groupId,workspaceId})||!uuid.test(workspaceId)||!validWorkspaceName(workspaceName)){throw new Error();}
 if(profile.workspaceLabelSha256!==undefined&&
    workspaceLabelDigest({groupId,workspaceId,workspaceName})!==profile.workspaceLabelSha256){throw new Error();}
 const owner=person(values.owner,'owner'),reviewer=person(values.reviewer,'reviewer');
 const contributor=includeContributor?person(values.contributor,'contributor'):undefined;
 const people=contributor?[owner,reviewer,contributor]:[owner,reviewer];
 if(new Set(people.map(p=>p.subject)).size!==people.length||new Set(people.map(p=>p.principalId)).size!==people.length){throw new Error();}
 const approved=await approvals(profile.human,sha256,people);
 const expiry=Math.min(...approved.map(({identity})=>identity.expiresAt));
 const current=()=>{if(expiry<=Math.floor(Date.now()/1000)){throw new Error();}};
 return {
  async verifyTarget(tx:TransactionSQL){
   current();
   const [target]=await tx`SELECT d.datname AS name,d.oid::text AS oid,c.system_identifier::text AS cluster,
      NOT EXISTS(SELECT FROM pg_roles WHERE rolname<>'postgres' AND rolname !~ '^pg_')
      AND NOT EXISTS(SELECT FROM pg_database WHERE datname NOT IN ('postgres','template0','template1',current_database()))
      AND d.datdba='postgres'::regrole
      AND NOT EXISTS(SELECT FROM pg_default_acl)
      AND NOT EXISTS(SELECT FROM aclexplode(d.datacl) a WHERE a.grantee<>d.datdba
        AND (a.privilege_type='CREATE' OR a.is_grantable))
      AND NOT EXISTS(SELECT FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
        WHERE n.nspname='public' AND a.grantee<>n.nspowner AND (a.privilege_type='CREATE' OR a.is_grantable))
      AS isolated
     FROM pg_database d CROSS JOIN pg_control_system() c WHERE d.datname=current_database()`;
   if(!target||target.isolated!==true||target.name!==database||target.oid!==databaseOid||target.cluster!==systemIdentifier){throw new Error();}
  },
  async provision(tx:TransactionSQL){
   current();
   // Check effective rights as well as the original ACLs before committing
   // either login. A failed check rolls back all 35 migrations and roles.
   const [privileges]=await tx`SELECT count(*)=2 AND bool_and(
      has_database_privilege(r.oid,current_database(),'CONNECT')
      AND NOT has_database_privilege(r.oid,current_database(),'CREATE')
      AND has_schema_privilege(r.oid,'allura','USAGE')
      AND NOT EXISTS(SELECT FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
        AND (has_schema_privilege(r.oid,n.oid,'CREATE') OR has_schema_privilege(r.oid,n.oid,'USAGE WITH GRANT OPTION'))))
      AS restricted FROM pg_roles r WHERE r.rolname IN ('allura_app','allura_startup')`;
   if(privileges?.restricted!==true){throw new Error();}
   await tx`INSERT INTO allura.tenants(group_id) VALUES (${groupId})`;
   for(const person of people){
    await tx`INSERT INTO allura.principals(id,kind) VALUES(${person.principalId}::uuid,'human')`;
    await tx`INSERT INTO allura.memberships(group_id,principal_id,org_admin,workspace_create)
      VALUES(${groupId},${person.principalId}::uuid,false,false)`;
    await tx`INSERT INTO allura.identity_bindings(issuer,subject,identity_kind,principal_id)
      VALUES(${profile.human.issuer},${person.subject},'human',${person.principalId}::uuid)`;
   }
   await tx`INSERT INTO allura.workspaces(group_id,id,display_name,created_by)
    VALUES(${groupId},${workspaceId}::uuid,${workspaceName},${owner.principalId}::uuid)`;
   for(const person of people){
    await tx`INSERT INTO allura.workspace_grants(group_id,workspace_id,principal_id,role,review_approve,issuer)
     VALUES(${groupId},${workspaceId}::uuid,${person.principalId}::uuid,${person.role},${person.reviewApprove},${owner.principalId}::uuid)`;
   }
   const store=new DatabaseStore(tx),scope={groupId,workspaceId};
   for(const {identity,expected} of approved){
    const action=expected.slot==='reviewer'?'review:approve':expected.slot==='owner'?'workspace:grants:manage':'proposal:write';
    const authority=await resolveAuthority(identity,scope,action,store);
    const record=await store.resolve(identity,scope);
    if(authority.principalId!==expected.principalId||!record||record.role!==expected.role||record.reviewApprove!==expected.reviewApprove){throw new Error();}
   }
   current();
  },
  current,
  receipt:{event:'initialized',knowledge:'empty',authority:contributor?'private_trio':'private_pair',planSha256:sha256,groupId,workspaceId,
   ownerId:owner.principalId,reviewerId:reviewer.principalId,...(contributor?{contributorId:contributor.principalId}:{})}
 };
}
