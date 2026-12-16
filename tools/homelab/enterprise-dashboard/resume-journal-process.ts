// One invocation models one server process. Its synthetic identity and source
// services are rebuilt locally. Proofs never cross the process boundary.
import {randomUUID} from 'node:crypto';
import {SQL} from 'bun';
import {journalStore} from './resume-journal.ts';
import {createAssessmentAdapter,sourceBinding,type FirstPartySource,type Folder} from './resume-assessment.ts';
import type {ResumeCitation,ResumeMode} from './resume-contract.ts';
import type {Grant} from './resume.ts';

export type Scenario={
  action:'capture'|'submit'|'approve'|'inspect'|'read'|'graph'|'exceptions'|'open'|'ask';
  actor?:'agent'|'peer'|'owner'|'reader';
  second?:boolean;mode?:ResumeMode;sourceId?:string;version?:number;operationKey?:string;
  evidence?:ResumeCitation;link?:{from:ResumeCitation;to:ResumeCitation};
  fault?:'lost'|'interrupt'|'withdrawn'|'consent'|'revoked'|'reader'|'changed'|'foreign'|'audit'|'change-during-search'|'revoke-during-search'
    |'revoke-on-commit'|'swap-on-commit'|'wrong-key'|'swap-citation'|'shared-principal'
    |'changed-next'|'changed-binding'|'lose-consent'|'lose-read'|'change-policy'|'change-source';
};

const {url,key,scenario}=JSON.parse(await Bun.stdin.text()) as {url:string;key:string;scenario:Scenario};
if(!/^postgres:\/\/resume_(first|second):[a-f0-9]{64}@127\.0\.0\.1:\d+\/allura_test$/.test(url)){
  throw new Error('Missing scoped database');
}
const db=new SQL(url,{max:1});
async function run(){
  const {action,actor='owner',second,mode='Auto',sourceId='memo',version=1,operationKey='original',evidence,link,fault}=scenario;
  const proof=randomUUID();
  const partition={installationId:'test-install',groupId:'test-group',workspaceId:second?'project-two':'project-one'};
  const scope={groupId:partition.groupId,workspaceId:fault==='foreign'?'other':partition.workspaceId};
  const grant:Grant={...partition,principal:'principal-'+actor,account:actor==='agent'?'owner':actor,device:'device-'+actor,
    accountRevision:1,kind:actor==='agent'?'agent':'human',owner:'owner',coverage:'complete',
    rights:actor==='agent'||actor==='reader'?['read']:['read','capture','submit','approve'],
    policy:{revision:1,requested:mode,enabled:true,rule:'december-business'}};
  if(fault==='shared-principal'){grant.principal='principal-owner';}
  Object.assign(grant.policy,{sessionProof:'test-only-marker'});
  const context:Folder={...partition,folder:'decisions',category:'receipt',system:'test',enabled:true,consent:true,
    policyRevision:1,audienceRevision:1,consentRevision:1,readers:['owner','peer','reader']};
  const registered=new Map<string,{source:FirstPartySource;binding:string}>();
  for(const [id,v,decision,why] of [
    ['memo',1,'Ship freight by rail.','Lower transport costs.'],
    ['memo',2,'Book a truck.','Faster delivery.'],
    ['linked',1,'Paint the kitchen.','Brighter colors.'],
  ] as const){
    const source:FirstPartySource={
      context,sourceId:id,version:v,author:'owner',readers:context.readers,principal:'principal-owner',title:'Test order',
      content:'PRIVATE TEST EVIDENCE '+id+v,decision,why,createdAt:1_600_000_000_000,classification:'routine',
      firstParty:true,state:fault==='withdrawn'&&id==='memo'?'withdrawn':'available',
    };
    if(fault==='changed'&&id==='memo'){source.why='different';}
    if(v===2&&fault==='changed-next'){source.content+=' shifted';}
    if(v===2&&fault==='changed-binding'){source.createdAt++;}
    registered.set(id+v,{source,binding:sourceBinding(source)});
  }
  let revoked=fault==='revoked';
  let consent=fault!=='consent';
  const assessment=createAssessmentAdapter({
    businessWorkspaces:()=>['project-one','project-two','project-three'].map(workspaceId=>({...partition,workspaceId})),
    resolve:token=>!revoked&&token===proof?grant:undefined,
    folder:()=>({...context,consent,readers:fault==='reader'?['peer']:context.readers}),
    record:(_,ref)=>registered.get(ref.sourceId+ref.version),
    audit:()=>fault==='audit'?undefined:{
      context,status:'complete',startedAt:100,completedAt:1_500_000_000_000,expiresAt:4_000_000_000_000,
      outcomes:Array.from({length:10},(_,index)=>({id:'vote-'+index,sourceId:'sample-'+index,author:'writer',
        authorPrincipal:'writer-p',reviewer:'peer',reviewerPrincipal:'principal-peer',
        reviewerKind:'human' as const,authorized:true,at:1_400_000_000_000,result:'approved' as const})),
    },
    links:()=>link?[{...partition,...link}]:[],
  });
  const authority:typeof assessment={
    ...assessment,
    source(current,ref){
      const record=assessment.source(current,ref);
      if(record){
        Object.assign(record.assessment,{sessionProof:'test-only-marker'});
        if(record.assessment.stamp){Object.assign(record.assessment.stamp,{sessionProof:'test-only-marker'});}
      }
      return record;
    },
  };
  const store=journalStore(db,authority,partition,Buffer.from(key,'hex'),{
    afterInsert(){
      if(fault==='interrupt'){process.exit(72);}
      if(fault==='lose-consent'){consent=false;}
      if(fault==='lose-read'){grant.rights=['approve'];}
      if(fault==='change-policy'){grant.policy.revision++;}
      if(fault==='change-source'){registered.get(sourceId+version)!.source.content+=' changed';}
    },
    afterCommit(){
      if(fault==='revoke-on-commit'){revoked=true;}
      if(fault==='swap-on-commit'){grant.principal='replacement';}
    },
  });
  const input={sourceId,version,operationKey},request={...scope,requestId:randomUUID()};
  switch(action){
    case 'capture':case 'approve':case 'submit':{
      // A delayed summary has no citation that could independently go
      // stale. A pending correction keeps the view, its approval changes it.
      const compare=evidence&&(action==='approve'||action==='capture');
      const prior=compare?(await store.read(proof,request)).item:undefined;
      const delayed=compare?await store.forDelivery(proof,request):undefined;
      const exact=compare&&evidence?await store.forDelivery(proof,{...request,evidence}):undefined;
      const receipt=await store[action](proof,scope,input);
      if(delayed&&exact){
        const next=new SQL(url,{max:1});
        try{
          const current=(await store.read(proof,request)).item;
          if(!prior||!current){throw new Error('missing publication');}
          if(action==='approve'){
            if(current.receiptId===prior.receiptId||current.receiptId!==receipt.receiptId){throw new Error('unchanged');}
            for(const publish of [delayed,exact]){
              let stale=false;
              try{await publish(next,async()=>{});}catch(error){stale=error instanceof Error&&error.message==='stale';}
              if(!stale){throw new Error('stale delivery');}
            }
          }else{
            const summary=await delayed(next,async()=>{}),source=await exact(next,async()=>{});
            if(receipt.state!=='held'||current.receiptId!==prior.receiptId||summary.item?.receiptId!==current.receiptId||
              source.item?.receiptId!==evidence?.receiptId){throw new Error('unrelated interruption');}
          }
        }finally{await next.close();}
      }
      if(fault==='lost'){process.exit(73);}
      return receipt;
    }
    case 'inspect':return store.inspect(proof,scope,operationKey);
    case 'graph':return store.graph(proof,scope);
    case 'exceptions':return store.exceptions(proof,scope);
    case 'read':return (await store.read(proof,request)).item;
    case 'open':{
      if(!evidence){throw new Error('invalid');}
      const pending=store.read(proof,{...request,evidence});
      if(fault==='swap-citation'){evidence.receiptId=randomUUID();}
      const {item}=await pending;
      return item?.content==='PRIVATE TEST EVIDENCE '+evidence.sourceId+evidence.version;
    }
    case 'ask':{
      const {loadLocalEmbedder}=await import('../src/embedding.ts');
      const model=await loadLocalEmbedder();
      let count=0;
      const result=await store.ask(proof,request,'Why transport cargo by train?',{
        async embed(text){
          if(++count===2){
            if(fault==='revoke-during-search'){revoked=true;}
            if(fault==='change-during-search'){
              await store.capture(proof,scope,{sourceId:'linked',version:1,operationKey:'aux'});
            }
          }
          return model.embed(text);
        },
      });
      return result.item;
    }
  }
}
try{
  const result=await run();
  console.log(JSON.stringify({result,pid:process.pid}));
}catch(error){
  const allowed=['denied','invalid','conflict','stale','journal unavailable'];
  const failure=error instanceof Error&&allowed.includes(error.message)?error.message:'fixture failure';
  console.log(JSON.stringify({failure}));
}finally{await db.close();}
