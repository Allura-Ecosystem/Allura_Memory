import { SQL } from 'bun';
import { createHash, generateKeyPair, type KeyPairKeyObjectResult, randomBytes, randomUUID, sign } from 'node:crypto';
import { authenticateHuman, authenticateMachine, type Identity } from '../src/authentication.ts';
import { DatabaseStore, migrate } from '../src/persistence.ts';

// Overlap RSA generation with fixture work. Only one unused pair lives in this test process.
let nextSigningKeys: Promise<KeyPairKeyObjectResult> | undefined;
function freshSigningKeys() {
  const keys = new Promise<KeyPairKeyObjectResult>((resolve, reject) => {
    generateKeyPair('rsa', {modulusLength:2048}, (error, publicKey, privateKey) => {
      if (error) { reject(error); } else { resolve({publicKey, privateKey}); }
    });
  });
  // Handle abandoned work and evict failed lookahead. Awaiting the original still throws.
  void keys.catch(() => { if (nextSigningKeys === keys) { nextSigningKeys = undefined; } });
  return keys;
}

export async function fixture(groupId:string,target=process.env.ALLURA_DISPOSABLE_DB_URL) {
  if(!target||new URL(target).hostname!=='127.0.0.1'||process.env.ALLURA_DISPOSABLE_DB!=='owned-test-container'){throw new Error('Requires owned disposable runner');}
  // Claim and replace before the first await so concurrent fixtures never share keys.
  const signingKeys = nextSigningKeys ?? freshSigningKeys();
  nextSigningKeys = freshSigningKeys();
  const {publicKey,privateKey}=await signingKeys;
  const owner=new SQL(target,{max:4}),pools=[owner];
  try{
    await migrate(owner);
    const password=randomBytes(32).toString('hex');await owner.unsafe(`ALTER ROLE allura_app LOGIN PASSWORD '${password}'`);
    const url=new URL(target);url.username='allura_app';url.password=password;
    const app=new SQL(url.toString(),{max:8}),workspaceId=randomUUID(),foreignWorkspace=randomUUID();
    pools.push(app);
    const scope={groupId,workspaceId};
    const humanConfig={issuer:'https://lifecycle.cloudflareaccess.com',audience:'fixture',keys:new Map([['key',publicKey]])};
    const names=['author','reviewer','curator','viewer','org','machine'] as const;
    type Name=typeof names[number];
    const ids={} as Record<Name,string>,identities={} as Record<Name,Identity>;
    const jwt=(name:Name)=>{
      const now=Math.floor(Date.now()/1000),data=[{alg:'RS256',kid:'key'},{iss:humanConfig.issuer,aud:humanConfig.audience,sub:`${groupId}:${name}`,email:`${name}@example.invalid`,type:'app',iat:now,exp:now+3600}].map(v=>Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
      return `${data}.${sign('RSA-SHA256',Buffer.from(data),privateKey).toString('base64url')}`;
    };

    // One parameterized statement per table, in foreign-key order.
    async function seed(){
      await owner`INSERT INTO allura.tenants(group_id) VALUES (${groupId})`;
      for(const name of names){ids[name]=randomUUID();}
      const humans=names.filter(name=>name!=='machine');
      await owner`INSERT INTO allura.principals ${owner(names.map(name=>({
        id:ids[name],kind:name==='machine'?'service':'human'
      })))}`;
      await owner`INSERT INTO allura.memberships ${owner(names.map(name=>({
        group_id:groupId,principal_id:ids[name],org_admin:name==='org'
      })))}`;
      await owner`INSERT INTO allura.identity_bindings ${owner(humans.map(name=>({
        issuer:humanConfig.issuer,subject:`${groupId}:${name}`,identity_kind:'human',principal_id:ids[name]
      })))}`;
      for(const name of humans){identities[name]=authenticateHuman({assertion:jwt(name)},humanConfig);}
      await owner`INSERT INTO allura.workspaces ${owner([workspaceId,foreignWorkspace].map(id=>({
        group_id:groupId,id,display_name:'Lifecycle fixture',created_by:ids.author
      })))}`;
      await owner`INSERT INTO allura.workspace_grants ${owner(names.filter(name=>name!=='org').map(name=>({
        group_id:groupId,workspace_id:workspaceId,principal_id:ids[name],
        role:name==='author'?'workspace_admin':name==='viewer'?'viewer':'curator',
        review_approve:name==='reviewer',issuer:ids.author
      })))}`;
      const token=randomBytes(32).toString('base64url'),digest=createHash('sha256').update(token).digest('hex');
      await owner`INSERT INTO allura.machine_credentials(principal_id,digest,group_id,workspace_id,actions,expires_at) VALUES (${ids.machine},decode(${digest},'hex'),${groupId},${workspaceId},ARRAY['memory:capture','memory:read','proposal:write','review:read'],clock_timestamp()+interval '1 hour')`;
      return token;
    }

    // Connect as the fresh app role while the owner seeds. Authenticate the machine only after both finish.
    const [connected,seeded]=await Promise.allSettled([app.connect(),seed()]);
    if(seeded.status==='rejected'){throw seeded.reason;}
    if(connected.status==='rejected'){throw connected.reason;}
    const token=seeded.value;
    identities.machine=await authenticateMachine(token,d=>new DatabaseStore(app).lookupMachine(d));
    return {owner,app,appUrl:url.toString(),scope,foreignWorkspace,ids,identities,humanConfig,jwt,close:async()=>{await app.close();await owner.close();}};
  }catch(error){
    await Promise.allSettled(pools.map(sql=>sql.close()));
    throw error;
  }
}
