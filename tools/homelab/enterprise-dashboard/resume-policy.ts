// The enrollment remains the source of authority for folder, audience,
// calibration rule and ownership. Settings can only narrow or restore it.
import type {SQL,TransactionSQL} from 'bun';
import {createHmac} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {localGroup,localUUID,parseLocalJSON} from '../src/local-identity-contract.ts';
import {readLocalMachines} from '../src/local-account-view.ts';
import type {LocalRequestContext} from '../src/local-identity.ts';
import {autoAdmissions,later,ledger,type AutoOptions,type PolicySnapshot} from './resume-auto.ts';
import {validatePolicy,type PolicyRequest} from './resume-contract.ts';
import {UnsupportedPolicy,type Session} from './resume-session.ts';
import type {Grant} from './resume.ts';

export const policyPath='/auth/local/workspace/memory-policy';
function check(value:unknown):asserts value{if(!value){throw new Error('denied');}}
function stale(value:unknown):asserts value{if(!value){throw new Error('stale');}}
function revision(n:number){return Number.isSafeInteger(n)&&n>0;}
export function parsePolicy(text:string){
  const input=parseLocalJSON(text) as PolicyRequest;
  check(input&&Object.keys(input).every(k=>['groupId','workspaceId','requestId','change'].includes(k)));
  localGroup(input.groupId);
  localUUID(input.workspaceId);
  localUUID(input.requestId);
  if(input.change!==undefined){
    const change=input.change;
    check(change&&Object.keys(change).sort().join(',')==='confirmation,mode,revision'&&
      ['Auto','SOC 2'].includes(change.mode)&&revision(change.revision)&&
      typeof change.confirmation==='string'&&/^[a-f0-9]{64}$/.test(change.confirmation));
  }
  return input;
}

export function policies(db:SQL,options:AutoOptions){
  const log=ledger(db,options);
  const {partition,device,machine}=options;
  const {installationId,groupId,workspaceId}=partition;
  async function load(tx:TransactionSQL){
    const enrolled=await log.load(tx,'enrollment','');
    const activation=await log.load(tx,'activation','');
    check(enrolled&&activation&&activation.enrollmentId===log.enrollmentId(enrolled)&&
      revision(enrolled.issuedAt)&&revision(activation.at)&&activation.at>enrolled.issuedAt);
    const {enrollmentId}=activation;
    const original:Grant['policy']=enrolled.consent.policy;
    check(original.requested==='Auto'&&original.enabled&&original.rule&&revision(original.revision));
    let policy=original,cutoff=Number(activation.at),previous=enrollmentId;
    // Validate every signed revision and its post-commit activation. Never
    // fall back to an older policy during an interrupted transition.
    const rows=await tx`SELECT kind,operation FROM resume.auto WHERE project=${log.project} AND device=${device}::uuid
      AND kind IN ('policy','policy-start')`;
    let remaining=rows.length;
    while(remaining>0){
      const number=policy.revision+1,key=String(number);
      const decision=await log.load(tx,'policy',key);
      check(decision&&decision.previous===previous&&decision.enrollmentId===enrollmentId&&
        decision.revision===number&&decision.account===enrolled.consent.account&&decision.at>cutoff&&
        decision.requested===(policy.requested==='Auto'?'SOC 2':'Auto'));
      previous=log.enrollmentId(decision);
      policy={...original,revision:number,requested:decision.requested,rule:decision.requested==='Auto'?original.rule:null};
      const start=await log.load(tx,'policy-start',key);
      if(!start){
        check(remaining===1);
        return {policy,original,cutoff:0,previous,enrolled,enrollmentId,pending:decision.at as number};
      }
      check(start.decision===previous&&revision(start.at)&&start.at>decision.at);
      cutoff=start.at;
      remaining-=2;
    }
    return {policy,original,cutoff,previous,enrolled,enrollmentId,pending:0};
  }
  type State=Awaited<ReturnType<typeof load>>;
  function pin(state:State):PolicySnapshot{
    stale(!state.pending);
    const {policy,original,cutoff,enrollmentId}=state;
    return {policy,original,cutoff,enrollmentId,async current(tx){
      stale(isDeepStrictEqual(await load(tx),state));
    }};
  }
  const snapshot=async()=>pin(await log.serialized(load));

  async function settings(input:PolicyRequest,session:Session,context:LocalRequestContext,
    human:()=>Grant|undefined,authorize:(deadline:AbortSignal)=>Promise<void>,
    summary:(snapshot:PolicySnapshot,recheck:(deadline:AbortSignal)=>Promise<void>)=>Promise<{summary:'complete'|'partial';groups:{reason:string;count:number}[]}>){
    const {accountId,principalId,accountRevision}=session;
    if(!input.change&&(groupId!==input.groupId||workspaceId!==input.workspaceId)){
      // The transport admitted exactly this readable selection. Do not
      // expose the identity of any other configured workspace.
      await authorize(AbortSignal.timeout(2000));
      throw new UnsupportedPolicy();
    }
    const selected=session.scopes.filter(s=>s.groupId===groupId&&s.workspaceId===workspaceId);
    check(groupId===input.groupId&&workspaceId===input.workspaceId&&selected.length===1&&
      selected[0]!.capabilities.includes('memory:capture')&&selected[0]!.capabilities.includes('memory:read'));
    const admission=autoAdmissions(db,options);
    const writer=structuredClone(admission.authority.resolve(device,partition));
    const owner=structuredClone(human());
    check(writer&&writer.device===device&&writer.principal===device&&writer.account===accountId&&
      writer.accountRevision===accountRevision&&writer.rights.includes('capture')&&owner&&
      owner.kind==='human'&&owner.principal===principalId&&owner.owner===accountId&&owner.account===accountId&&
      owner.accountRevision===accountRevision&&owner.installationId===installationId&&owner.workspaceId===workspaceId&&
      owner.groupId===groupId&&owner.rights.includes('read')&&owner.rights.includes('capture')&&
      isDeepStrictEqual(owner.policy,writer.policy));
    let state=await log.serialized(load);
    // Use the initial authority, including when an activation was interrupted.
    const consent=await admission.enrollmentConsent(writer,state.enrolled.generation,true);
    async function recheck(signal:AbortSignal){
      const inventory=readLocalMachines(await machine.list({...context,signal}),true).filter(m=>m.machineId===device);
      const row=inventory[0];
      check(inventory.length===1&&row&&row.generation===state.enrolled.generation&&row.status==='current'&&
        row.groupId===groupId&&row.workspaceId===workspaceId&&row.ceiling.includes('memory:read')&&
        row.ceiling.includes('memory:capture'));
      await authorize(signal);
      signal.throwIfAborted();
      consent.check();
      check(isDeepStrictEqual(owner,human()));
    }
    const confirmation=()=>createHmac('sha256',options.key).update(JSON.stringify(['settings-v1',session.csrfToken,
      selected,principalId,accountId,accountRevision,owner.rights,writer.rights,state.previous,state.cutoff])).digest('hex');
    await recheck(AbortSignal.timeout(2000));
    const change=input.change;
    if(change){
      stale(change.revision===state.policy.revision&&change.confirmation===confirmation());
      async function locked(work:(tx:TransactionSQL)=>Promise<void>){
        await log.serialized(async tx=>{
          await tx`SELECT pg_advisory_xact_lock(hashtextextended(${log.project},0))`;
          stale(isDeepStrictEqual(await load(tx),state));
          await work(tx);
          // Includes any delay incurred waiting on INSERT. Refusal rolls back.
          await recheck(AbortSignal.timeout(2000));
        });
      }
      if(!state.pending){
        stale(change.mode!==state.policy.requested);
        const number=state.policy.revision+1;
        check(revision(number));
        await locked(async tx=>log.append(tx,'policy',String(number),{
          enrollmentId:state.enrollmentId,previous:state.previous,revision:number,requested:change.mode,
          actor:'human',principal:principalId,account:accountId,accountRevision,requestId:input.requestId,
          at:await later(tx,state.cutoff),
        }));
        state=await log.serialized(load);
        stale(state.policy.revision===number&&state.pending);
      }
      stale(change.mode===state.policy.requested);
      const number=state.policy.revision;
      await locked(async tx=>log.append(tx,'policy-start',String(number),
        {decision:state.previous,at:await later(tx,state.pending)}));
      state=await log.serialized(load);
      stale(state.policy.revision===number&&!state.pending);
    }
    // Never treat missing review evidence as an empty queue. Changing
    // policy does not require an available scorer or review projection.
    // Reauthorize separately before returning any policy fields.
    const exceptions=state.pending?{summary:'held',groups:[]}:
      await summary(pin(state),recheck).catch(()=>({summary:'unavailable',groups:[]}));

    await log.serialized(async tx=>{
      stale(isDeepStrictEqual(await load(tx),state));
      await recheck(AbortSignal.timeout(2000));
    });
    const boundary={groupId,workspaceId,installationId,accountRevision,requestId:input.requestId};
    return validatePolicy({...boundary,revision:state.policy.revision,requested:state.policy.requested,
      effective:state.pending?'Held':state.policy.requested,folder:state.enrolled.consent.folder,
      confirmation:confirmation(),...exceptions,verifiedAt:new Date().toISOString()},boundary);
  }
  return {settings,snapshot};
}
