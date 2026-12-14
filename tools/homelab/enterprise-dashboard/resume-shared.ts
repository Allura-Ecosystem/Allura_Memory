// Synthetic evidence and operator authority for the pinned session test.
// The provisioner alone receives the disposable database owner connection.
import {SQL} from 'bun';
import {randomUUID} from 'node:crypto';
import {loadLocalEmbedder} from '../src/embedding.ts';
import {createAssessmentAdapter,sourceBinding,type Folder,type FirstPartySource} from './resume-assessment.ts';
import {journalStore} from './resume-journal.ts';
import {createJournalSchema,provision} from './resume-journal-fixture.ts';
import {digest,type Grant} from './resume.ts';
import type {Session} from './resume-session.ts';
import type {ResumeItem,ResumeRequest} from './resume-contract.ts';

function check(condition:unknown):asserts condition{if(!condition){throw new Error('denied');}}
async function credentials(connection:string,project:string){
  const admin=new SQL(connection,{max:1});
  try{
    await createJournalSchema(admin);
    const writer=await provision(admin,connection,project);
    const reader=await provision(admin,connection,project,'resume_reader');
    return {write:writer.url,read:reader.url,key:Buffer.from(writer.key,'hex')};
  }finally{await admin.close();}
}

export async function sharedFixture(connection:string,initial:Session){
  const homes=initial.scopes.filter(scope=>scope.kind==='home');
  const home=homes[0];
  check(homes.length===1&&home&&initial.state==='ready');
  const {groupId,workspaceId}=home,{installationId}=initial.installation;
  const scope={groupId,workspaceId},partition={...scope,installationId};
  const project=JSON.stringify([installationId,groupId,workspaceId]);
  const account=initial.accountId,principal=initial.principalId,accountRevision=initial.accountRevision;
  const access=await credentials(connection,project);
  const owner:Grant={...partition,principal,account,owner:account,accountRevision,kind:'human',
    device:'owner',rights:['read','capture'],coverage:'complete',
    policy:{requested:'Auto',revision:1,enabled:true,rule:{above:0.70}}};
  const context:Folder={...partition,folder:'archives',system:'test',category:'routine',policyRevision:1,
    audienceRevision:1,consentRevision:1,readers:[account],enabled:true,consent:true};
  const ref={sourceId:'handbook',version:1};
  const source:FirstPartySource={
    ...ref,context,principal,author:account,readers:[account],title:'Packing handbook',
    owner:'Archive team',next:'Move the boxes upstairs.',change:'Storage moved out of the basement.',blocker:'Wait for dry shelving.',
    decision:'Store records upstairs.',why:'The basement floods.',content:'The archives need dry storage.',
    state:'available',firstParty:true,createdAt:1_600_000_000_000,classification:'routine',
  };
  const binding=sourceBinding(source);
  function human(session:Session,writing=false):Grant{
    const matches=session.scopes.filter(item=>item.groupId===groupId&&item.workspaceId===workspaceId);
    const selected=matches[0];
    check(session.state==='ready'&&session.accountId===account&&session.principalId===principal&&
      session.accountRevision===accountRevision&&session.installation.installationId===installationId&&
      matches.length===1&&selected?.kind==='home'&&selected.capabilities.includes('memory:read')&&
      (!writing||selected.capabilities.includes('memory:capture')));
    return writing?owner:{...owner,rights:['read'],device:'home'};
  }
  async function connect<T>(write:boolean,run:(db:SQL)=>Promise<T>){
    const db=new SQL(write?access.write:access.read,{max:1});
    try{
      const [row]=await db`SELECT current_user AS name,
        has_table_privilege(current_user,'resume.events','INSERT') AS writable,
        row_security_active('resume.events') AS restricted`;
      check(row.name===(write?'resume_first':'resume_reader')&&row.writable===write&&row.restricted===true);
      return await run(db);
    }finally{await db.close();}
  }
  function store(db:SQL,grant:Grant,proof:string){
    const authority=createAssessmentAdapter({
      resolve:(candidate,target)=>candidate===proof&&target.groupId===groupId&&target.workspaceId===workspaceId?
        grant:undefined,
      folder:()=>context,
      record:(_,target)=>target.sourceId===ref.sourceId&&target.version===ref.version?{source,binding}:undefined,
      audit:()=>({
        context,status:'complete',startedAt:100,completedAt:1_500_000_000_000,expiresAt:4_000_000_000_000,
        outcomes:Array.from({length:10},(_,index)=>({id:'review-'+index,sourceId:'prior-'+index,
          author:'writer',authorPrincipal:'writer-principal',reviewer:'peer',reviewerPrincipal:'peer-principal',
          reviewerKind:'human' as const,authorized:true,at:1_400_000_000_000,result:'approved' as const})),
      }),
    });
    return journalStore(db,authority,partition,access.key);
  }
  async function count(){
    return connect(false,async db=>(await db`SELECT count(*)::int AS n FROM resume.events`)[0].n as number);
  }
  async function read(session:Session,input:ResumeRequest){
    const grant=human(session),proof=randomUUID();
    const publish=await connect(false,db=>store(db,grant,proof).forDelivery(proof,input));
    return (authorize:(signal:AbortSignal)=>Promise<void>)=>connect(false,db=>publish(db,authorize));
  }
  async function save(session:Session){
    const proof=randomUUID(),grant=human(session,true);
    return connect(true,async db=>{
      const journal=store(db,grant,proof),operationKey='save-handbook';
      const receipt=await journal.capture(proof,scope,{...ref,operationKey});
      const original=await journal.inspect(proof,scope,operationKey);
      check(receipt.state==='approved'&&receipt.actor.kind==='policy'&&original.receipt.receiptId===receipt.receiptId&&
        original.audit.author===principal&&original.audit.digest===digest(ref,source)&&
        original.audit.assessment.stamp?.ruleRevision==='wilson-95-v1'&&
        (original.audit.assessment.score??0)>0.70);
      return {...ref,receiptId:receipt.receiptId,decidedAt:receipt.at};
    });
  }
  async function agent(expected:Awaited<ReturnType<typeof save>>){
    // This simulated principal has its own proof and only the read right.
    // No session cookie, browser token or owner connection is reused.
    const proof=randomUUID();
    const grant:Grant={...owner,principal:randomUUID(),kind:'agent',device:'test-agent',rights:['read']};
    return connect(false,async db=>{
      const journal=store(db,grant,proof),input={...scope,requestId:randomUUID()};
      let denied=false;
      try{await journal.read(randomUUID(),input);}catch(error){denied=error instanceof Error&&error.message==='denied';}
      check(denied);
      const model=await loadLocalEmbedder();
      const summary=(await journal.ask(proof,input,'Why move the records to a higher floor?',model)).item;
      check(summary&&summary.receiptId===expected.receiptId&&summary.decidedAt===expected.decidedAt&&
        summary.sourceId===ref.sourceId&&summary.version===ref.version&&summary.decision===source.decision&&
        summary.why===source.why&&summary.owner===source.owner&&summary.next===source.next&&
        summary.change===source.change&&summary.blocker===source.blocker&&summary.actor==='policy'&&summary.content===undefined);
      const exact=(await journal.read(proof,{...input,evidence:{...ref,receiptId:expected.receiptId}})).item;
      check(exact&&exact.content===source.content);
      return (item:ResumeItem|null,evidence:boolean)=>{
        check(JSON.stringify(item)===JSON.stringify(evidence?exact:summary));
      };
    });
  }
  return {count,read,save,agent,scope,setWithdrawn:(withdrawn:boolean)=>{source.state=withdrawn?'withdrawn':'available';}};
}
