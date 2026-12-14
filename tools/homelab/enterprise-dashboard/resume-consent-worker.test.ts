import {SQL} from 'bun';
import {test,expect} from 'bun:test';
import {createHash} from 'node:crypto';
import {ownedInput} from './resume-owned.ts';
import {createJournalSchema,provision} from './resume-journal-fixture.ts';
import {clientConsent,clientPartition,clientMac,type Access,type Change,type ConsentAuthority,type Registration} from './client-consent.ts';

const owner={installationId:'island',accountId:'primary'},other={...owner,accountId:'other'};
const system={groupId:'system',workspaceId:'core'},home={groupId:'group',workspaceId:'project'};
const read:Access={...home,action:'read'},save:Access={...home,action:'capture'},search:Access={...home,action:'search'};
const globalRead:Access={...system,action:'read'},globalSearch:Access={...system,action:'search'};
const partial=[{...read,groupId:system.groupId},{...read,workspaceId:system.workspaceId}];
const another:Access={...read,workspaceId:'second'};
const start=1_700_000_000_000,day=86_400_000;
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
const enrollment=(id:string,grants:Access[]=[read],deviceId='desk',kind:'application'|'agent'='application')=>({
  action:'enroll' as const,operationKey:'enable-'+id,registrationId:id,expiresAt:null,grants,
  binding:{deviceId,applicationId:id,instanceId:'app-'+id,kind,issuer:'verified-fixture'},
});
type Enrollment=Extract<Change,{action:'enroll'}>;
type Evidence=NonNullable<ReturnType<ConsentAuthority['issuer']>>;
type Consent=NonNullable<ReturnType<ConsentAuthority['consent']>>;
function issuer(entry:Enrollment|Registration,at=start,generation=1,account=owner):Evidence{
  return {...account,at,generation,registrationId:entry.registrationId,binding:entry.binding};
}

// Trusted import preserves old IDs, grants, generation and timed authority.
// Legacy labels cannot establish a physical device or application instance.
async function populate(admin:SQL,key:Buffer){
  const project=clientPartition(owner),legacy:Registration[]=[];
  let previous='';
  for(let seq=1;seq<=11;seq++){
    const registrationId='prior-'+seq;
    const registration:Registration={registrationId,generation:seq,revoked:false,grants:[seq===3?another:read],
      binding:{kind:'legacy',issuer:'old-test',legacyId:'original-'+seq},expiresAt:seq===1?start-1:start+60*day};
    const receipt={registrationId,generation:seq,action:'legacy',receiptId:'receipt-'+seq,at:start-day,revoked:false};
    const operation=sha('legacy-'+seq),body=JSON.stringify({registration,receipt,payload:sha(registrationId)});
    const mac=clientMac(key,project,seq,previous,operation,body);
    await admin`INSERT INTO resume.events(project,seq,operation,body,mac) VALUES(${project},${seq},${operation},${body},${mac})`;
    previous=mac;
    legacy.push(registration);
  }
  return legacy;
}
test('scoped identity and exact action at entry and return',async()=>{
  const connection=await ownedInput(),admin=new SQL(connection),opened:SQL[]=[];
  let stage='provision';
  try{
    await createJournalSchema(admin);
    const main=await provision(admin,connection,clientPartition(owner));
    const second=await provision(admin,connection,clientPartition(other),'resume_second');
    const legacy=await populate(admin,Buffer.from(main.key,'hex'));
    let clock=start,enabled=true,authenticated=true;
    let machine:Evidence|undefined,consent:Consent|undefined;
    const member={...owner,revision:1,projects:[read,save,search,another,globalRead,...partial],system:['read','search'] as ('read'|'search')[]};
    const authority:ConsentAuthority={
      now:()=>clock,owner:()=>authenticated?owner:undefined,account:()=>enabled?member:undefined,
      issuer:()=>machine,consent:()=>consent,
    };
    function connect(credentials=main,account=owner,adapter=authority){
      const db=new SQL(credentials.url,{max:1});
      opened.push(db);
      const store=clientConsent(db,Buffer.from(credentials.key,'hex'),{...account,system,provisionedOwner:owner.accountId},adapter);
      return {...store,db};
    }
    const initial=connect(),peer=connect();
    async function activate(store:typeof initial,enroll:Enrollment){
      consent={...owner,change:enroll,at:clock};
      machine=issuer(enroll,clock);
      return store.change(enroll);
    }
    function approve(store:typeof initial,change:Change){
      consent={...owner,change,at:clock};
      return store.change(change);
    }
    const denied=async(result:Promise<unknown>,reason='denied')=>{await expect(result).rejects.toThrow(reason);};
    const lookup=async(id:string)=>id;
    const before=await initial.inventory(home);
    expect(before).toMatchObject({occupied:11,limit:25});
    expect(before.registrations).toHaveLength(10);
    expect(before.registrations.every(item=>!item.client&&item.health==='unknown')).toBe(true);
    expect(before.registrations[0]).toMatchObject({state:'expired',actions:[],expiresAt:start-1});
    expect((await initial.inventory({...home,workspaceId:'second'})).registrations).toHaveLength(1);
    const privileges:{privilege_type:string}[]=await initial.db`SELECT privilege_type FROM information_schema.table_privileges
      WHERE grantee=current_user AND table_schema='resume' AND table_name='events' ORDER BY privilege_type`;
    expect(privileges.map(row=>row.privilege_type)).toEqual(['INSERT','SELECT']);
    expect((await initial.db`SELECT row_security_active('resume.events') AS restricted`)[0].restricted).toBe(true);
    for(const entry of legacy){
      machine=issuer(entry,clock,entry.generation);
      if(entry.expiresAt!<=clock){await denied(initial.read(read,lookup));}
      else{expect(await initial.read(entry.grants[0]!,lookup)).toBe(entry.registrationId);}
      await denied(initial.read(save,lookup));
    }
    stage='enroll';
    const first=enrollment('first',[read,save,another,globalRead]),app=enrollment('second',[read,search,globalRead]),
      agent=enrollment('third',[globalRead],'station','agent');
    const timed={...enrollment('short'),expiresAt:clock+day};
    await denied(initial.change(first));
    consent={...owner,change:first,at:clock};
    await denied(initial.change(first));
    machine=issuer(first,clock);
    await denied(initial.change({...first,grants:[read,globalSearch]}));
    await denied(initial.change({...first,...{owner:'other'}}),'invalid');
    await denied(initial.change({...first,grants:[read,read]}),'invalid');
    consent={...owner,change:first,at:clock-60_001};
    await denied(initial.change(first));
    consent={...other,change:first,at:clock};
    await denied(initial.change(first));
    consent={...owner,change:first,at:clock};
    machine=issuer(first,clock,1,other);
    await denied(initial.change(first));
    for(const item of [...partial,{...read,workspaceId:'unassigned'}]){
      await denied(activate(initial,{...first,grants:[item]}));
    }
    await denied(activate(initial,{...first,expiresAt:clock}));
    expect((await initial.inventory(home)).occupied).toBe(11);
    const original=await activate(initial,first);
    expect(original).toMatchObject({registrationId:'first',generation:1,revoked:false});
    for(const extra of [{issuer:'other'},{kind:'agent' as const},{deviceId:'other'},{applicationId:'other'}]){
      await denied(activate(initial,{...first,registrationId:'copy',operationKey:'copy',
        binding:{...first.binding,...extra}}),'conflict');
    }
    await activate(initial,app);
    await activate(initial,agent);
    await activate(initial,timed);
    expect(await initial.read(read,lookup)).toBe('short');
    const list=await initial.inventory(home);
    expect(list.occupied).toBe(15);
    expect(list.registrations.find(item=>item.registrationId==='first')).toMatchObject({
      actions:['read','capture'],client:{deviceId:'desk',applicationId:'first'},health:'unknown',
    });
    expect(list.registrations.some(item=>item.registrationId==='third')).toBe(false);
    let ticks=0;
    const boundary=connect(main,owner,{...authority,now:()=>timed.expiresAt-1+ticks++});
    const snapshot=async()=> (await boundary.inventory(home)).registrations.find(item=>item.registrationId==='short');
    expect(await snapshot()).toMatchObject({state:'granted',actions:['read']});
    expect(await snapshot()).toMatchObject({state:'expired',actions:[]});
    expect(ticks).toBe(2);
    await boundary.recoveryInventory();
    expect(ticks).toBe(3);
    await initial.db.close();
    opened.splice(opened.indexOf(initial.db),1);
    stage='restart';
    clock+=31*day;
    const current=connect();
    await denied(current.read(read,lookup));
    machine=issuer(timed,clock);
    await denied(current.read(read,lookup));
    await denied(approve(current,{action:'rotate',operationKey:'renew',registrationId:'short',generation:1}));
    expect((await current.inventory(home)).occupied).toBe(15);
    machine=issuer(first,start);
    await denied(current.read(read,lookup));
    machine=issuer(first,clock);
    expect(await current.read(read,lookup)).toBe('first');
    expect(await current.read(save,lookup)).toBe('first');
    expect(await current.read(another,lookup)).toBe('first');
    expect(await current.read(globalRead,lookup)).toBe('first');
    await denied(current.read(globalSearch,lookup));
    await denied(current.read(search,lookup));
    await denied(current.read({...read,groupId:'off-scope'},lookup));
    await denied(current.read({...read,workspaceId:'wrong'},lookup));
    expect(await current.change(first)).toEqual(original);
    await denied(current.change({...first,expiresAt:clock+day}),'conflict');
    for(const delta of [{accountId:'other'},{installationId:'other'},{generation:2},{registrationId:'second'},
      {at:clock+1},{at:clock-60_001}]){
      machine={...issuer(first,clock),...delta};
      await denied(current.read(read,lookup));
    }
    for(const delta of [{deviceId:'station'},{applicationId:'other'},{issuer:'other'},{instanceId:'other'},{kind:'agent' as const}]){
      machine={...issuer(first,clock),binding:{...first.binding,...delta}};
      await denied(current.read(read,lookup));
    }
    machine=issuer(app,clock);
    expect(await current.read(search,lookup)).toBe('second');
    let entered=false;
    await denied(current.read(save,async()=>{entered=true;return 'private';}));
    expect(entered).toBe(false);
    await denied(current.read({...read,...{accountId:'other'}},lookup),'invalid');
    machine=issuer(agent,clock);
    expect(await current.read(globalRead,lookup)).toBe('third');
    await denied(current.read(read,lookup));
    member.system=[];
    await denied(current.read(globalRead,lookup));
    await denied(current.inventory(system));
    member.system=['read','search'];
    stage='interruptions';
    machine=issuer(first,clock);
    await denied(current.read(read,async()=>{enabled=false;return 'private';}));
    await denied(current.change(first));
    enabled=true;
    await denied(current.read(read,async()=>{member.revision++;return 'private';}));
    await denied(current.read(read,async()=>{member.projects=member.projects.filter(item=>item!==read);return 'private';}));
    await denied(current.inventory(home));
    member.projects.push(read);
    await denied(current.read(read,async()=>{machine=undefined;return 'private';}));
    authenticated=false;
    await denied(current.inventory(home));
    await denied(current.change(first));
    await denied(current.read(read,lookup));
    authenticated=true;
    machine=issuer(first,clock);
    // An independent manager changes consent while a read-only lookup waits.
    async function interrupted(target:Access,change:Change){
      const ready=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
      const pending=current.read(target,async()=>{ready.resolve();await release.promise;return 'private';});
      await Promise.race([ready.promise,pending.then(()=>{throw new Error('expected pause');})]);
      try{await approve(peer,change);}finally{release.resolve();}
      await denied(pending);
    }
    await interrupted(save,{action:'remove',registrationId:'first',generation:1,operationKey:'remove-save',grant:save});
    await denied(current.read(read,lookup));
    machine=issuer(first,clock,2);
    expect(await current.read(read,lookup)).toBe('first');
    expect(await current.read(globalRead,lookup)).toBe('first');
    await denied(current.read(save,lookup));
    expect((await current.inventory(home)).occupied).toBe(15);
    const rotate={action:'rotate',registrationId:'first',generation:2,operationKey:'rotate-first'} as const;
    const lost=await approve(peer,rotate);
    consent=undefined;
    expect(await connect().change(rotate)).toEqual(lost);
    expect(lost.generation).toBe(3);
    await denied(current.change({...rotate,generation:3}),'conflict');
    const records=()=>peer.db`SELECT seq,operation,body,mac FROM resume.events ORDER BY seq`;
    const recorded=await records();
    await denied(approve(current,{...rotate,operationKey:'rotate-outdated'}),'stale');
    expect(await records()).toEqual(recorded);
    await denied(current.read(read,lookup));
    machine=issuer(first,clock,3);
    expect(await current.read(read,lookup)).toBe('first');
    const add={action:'grant',registrationId:'first',generation:3,operationKey:'plus-search',grant:search} as const;
    await approve(peer,add);
    await denied(current.read(search,lookup));
    machine=issuer(first,clock,4);
    expect(await current.read(search,lookup)).toBe('first');
    expect((await peer.inventory(home)).occupied).toBe(15);
    stage='replace';
    let generation=4;
    for(const rights of [['read'],[]] as const){
      await approve(peer,{action:'replace',registrationId:'first',generation,scope:home,rights:[...rights],
        operationKey:'workspace-change-'+generation});
      await denied(current.read(globalRead,lookup));
      machine=issuer(first,clock,++generation);
      expect(await current.read(another,lookup)).toBe('first');
      expect(await current.read(globalRead,lookup)).toBe('first');
      await denied(current.read(globalSearch,lookup));
      await denied(current.read(search,lookup));
      if(rights.length){expect(await current.read(read,lookup)).toBe('first');}
      else{await denied(current.read(read,lookup));}
    }
    stage='capacity';
    for(let i=0;i<9;i++){await activate(current,enrollment('additional-'+i));}
    expect((await current.inventory(home)).occupied).toBe(24);
    const contenders=['left','right'].map(id=>{
      const change=enrollment(id);
      return connect(main,owner,{...authority,issuer:()=>issuer(change,clock),
        consent:()=>({...owner,change,at:clock})}).change(change);
    });
    const race=await Promise.allSettled(contenders);
    expect(race.filter(item=>item.status==='fulfilled')).toHaveLength(1);
    expect(race.find(item=>item.status==='rejected')?.reason.message).toBe('capacity');
    expect((await current.inventory(home)).occupied).toBe(25);
    await denied(activate(peer,enrollment('overflow')),'capacity');
    const revoke={action:'revoke',registrationId:'first',generation,operationKey:'retire-first'} as const;
    machine=issuer(first,clock,generation);
    await interrupted(globalRead,revoke);
    machine=issuer(first,clock,generation+1);
    await denied(current.read(globalRead,lookup));
    expect((await current.inventory(home)).occupied).toBe(24);
    expect((await current.inventory(system)).registrations.find(item=>item.registrationId==='first'))
      .toMatchObject({generation:generation+1,state:'revoked',actions:[]});
    const replacement={...first,registrationId:'replacement',operationKey:'replace'};
    await activate(current,replacement);
    expect(await current.read(read,lookup)).toBe('replacement');
    machine=issuer(first,clock,1);
    await denied(current.read(read,lookup));
    machine=issuer(app,clock);
    expect(await current.read(globalRead,lookup)).toBe('second');
    machine=issuer(agent,clock);
    expect(await current.read(globalRead,lookup)).toBe('third');
    stage='recover';
    await approve(peer,{action:'remove',registrationId:'additional-0',grant:read,generation:1,operationKey:'last-grant'});
    consent=undefined;
    machine=undefined;
    const reconnected=connect(main,owner,{...authority,account:()=>enabled?{...member,projects:[],system:[]}:undefined});
    await denied(reconnected.inventory(home));
    expect((await current.inventory(home)).registrations.some(item=>item.registrationId==='additional-0')).toBe(false);
    const recovery=await reconnected.recoveryInventory();
    expect(recovery).toMatchObject({occupied:25,limit:25});
    expect(recovery.registrations).toHaveLength(25);
    expect(recovery.registrations.every(item=>Object.keys(item).sort().join(',')==='client,expired,expiresAt,generation,registrationId')).toBe(true);
    expect(recovery.registrations.some(item=>item.registrationId==='first')).toBe(false);
    expect(recovery.registrations.find(item=>item.registrationId==='prior-1')).toEqual({
      registrationId:'prior-1',generation:1,expiresAt:start-1,expired:true,client:null,
    });
    expect(recovery.registrations.find(item=>item.registrationId==='short')).toMatchObject({expired:true,expiresAt:timed.expiresAt});
    const unassigned=recovery.registrations.find(item=>item.client?.instanceId==='app-additional-0')!;
    expect(unassigned).toEqual({registrationId:'additional-0',generation:2,expiresAt:null,expired:false,
      client:{kind:'application',deviceId:'desk',applicationId:'additional-0',instanceId:'app-additional-0'}});
    authenticated=false;
    await denied(reconnected.recoveryInventory());
    authenticated=true;
    enabled=false;
    await denied(reconnected.recoveryInventory());
    enabled=true;
    await denied(connect(main,owner,{...authority,owner:()=>other}).recoveryInventory());
    const {registrationId,generation:slotGeneration}=unassigned;
    const freed=await approve(reconnected,{action:'revoke',operationKey:'recover-slot',registrationId,generation:slotGeneration});
    expect(freed.revoked).toBe(true);
    const remaining=await reconnected.recoveryInventory();
    expect(remaining.occupied).toBe(24);
    expect(remaining.registrations.some(item=>item.registrationId===registrationId)).toBe(false);
    await activate(current,enrollment('recovered'));
    expect((await current.recoveryInventory()).occupied).toBe(25);
    stage='other-account';
    const ordinary=connect(second,other,{...authority,owner:()=>other,account:()=>({...member,...other})});
    expect((await ordinary.inventory(home)).occupied).toBe(0);
    expect((await ordinary.recoveryInventory()).registrations).toEqual([]);
    expect(await ordinary.db`SELECT seq FROM resume.events WHERE project=${clientPartition(owner)}`).toHaveLength(0);
    await denied(ordinary.read(globalRead,lookup));
    for(let i=0;i<8;i++){
      const change=enrollment('ordinary-'+i);
      machine={...issuer(change,clock,1,other),...{privateMarker:'never-persist'}};
      consent={...other,change,at:clock,...{privateMarker:'never-persist'}};
      await ordinary.change(change);
    }
    expect(await ordinary.inventory(home)).toMatchObject({occupied:8,limit:8});
    const overflow=enrollment('ordinary-overflow');
    machine=issuer(overflow,clock,1,other);
    consent={...other,change:overflow,at:clock};
    await denied(ordinary.change(overflow),'capacity');
    const rows:{body:string;operation:string}[]=await admin`SELECT body,operation FROM resume.events`;
    expect(rows.filter(row=>row.operation===sha(rotate.operationKey))).toHaveLength(1);
    expect(rows.filter(row=>row.operation===sha(revoke.operationKey))).toHaveLength(1);
    const output=JSON.stringify(rows);
    expect(['never-persist',main.key,second.key,'operationKey','postgres:','proof','credential'].some(text=>output.includes(text))).toBe(false);
  }catch(error){
    console.error('safe-stage: '+stage);
    throw error;
  }finally{await Promise.all([admin,...opened].map(db=>db.close()));}
},90_000);
