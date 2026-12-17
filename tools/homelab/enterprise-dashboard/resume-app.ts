// Private, opt-in 052 or 053 application. Startup supplies an already verified native
// installation and explicitly enrolled projects. No server, migrations or
// grants are started here. The caller owns each project's restricted roles.
import type {SQL} from 'bun';
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {authorizeHostedDashboard,createDashboardHandler,type hostedDashboardAccess} from '../src/dashboard-server.ts';
import {readLocalSession} from '../src/local-account-view.ts';
import {LocalIdentityService,type LocalRequestContext} from '../src/local-identity.ts';
import {createLocalIdentityHandler} from '../src/local-identity-api.ts';
import {localGroup,localUUID,LocalIdentityError,type LocalIdentityConfig} from '../src/local-identity-contract.ts';
import {captureWire,type LocalIdentityPersistence} from '../src/local-identity-persistence.ts';
import {LocalMachineService} from '../src/local-machine.ts';
import {createAssessmentAdapter} from './resume-assessment.ts';
import {autoAdmissions,type AutoOptions,type PolicySnapshot} from './resume-auto.ts';
import {decisionMachine,offeredDecisions,verifyLifecycle,verifiedReview,type Lifecycle,type Reviews} from './resume-client.ts';
import {managedNativeWrite} from './resume-native.ts';
import {journalStore} from './resume-journal.ts';
import {policies,policyPath,parsePolicy} from './resume-policy.ts';
import {UnsupportedPolicy,createResumeHandler,decisionPath,scopedHandler,type Provider,type Session} from './resume-session.ts';
import type {Grant} from './resume.ts';

import {appsPath,recoveryPath,type ResumeScope,type AppRight} from './resume-contract.ts';
import {clientConsent,matchesInstance,ownerApps,parseApps,type ClientProvision} from './client-consent.ts';

// The opt-in native profile consumes the trusted transport's one-shot
// evidence. Application consent uses its own independent issuer below.
type NativeEvent={installation:string;ownerAccount:string;physicalDevice:string;application:string;instance:string;
  observedAt:number}&({kind:'use';machineId:string;generation:number}|{kind:'confirmation';reviewed:string});
type NativeChannel={
  peer:string;requests:WeakMap<Request,readonly NativeEvent[]>;
  projectPins?:readonly Readonly<{machineId:string;digest:string}>[];
};
export type ProjectProvision={
  writer:SQL;reader:SQL;settings?:SQL;options:Omit<AutoOptions,'machine'|'snapshot'>;observe:Lifecycle;reviews?:Reviews;
  human:(identity:Pick<Session,'principalId'|'accountId'|'accountRevision'>)=>Grant|undefined;
};
type Provision=ProjectProvision&{
  additionalProjects?:readonly ProjectProvision[];
  observations?:NativeChannel;
  clients?:ClientProvision;
  store:LocalIdentityPersistence;config:LocalIdentityConfig;dashboard:string;
  peer:(request:Request)=>string|null;laptopLogin?:string;codexMachines?:string;
  // Supplied by the trusted launcher for each request on its own connection.
  // This offer negotiates a response format only. Native authority still runs.
  offer?:(request:Request)=>unknown;
};
function check(value:unknown):asserts value{if(!value){throw new Error('denied');}}

type TrackCapture=(transaction:Promise<unknown>)=>void;
export async function createResumeApplication(input:Provision,trackCapture?:TrackCapture,
  hosted?:ReturnType<typeof hostedDashboardAccess>){
  const {store,config,peer}=input;
  check(store.workspaceGrantsReady&&store.semanticReady&&config.mode==='identity-only'&&
    store.installationId===config.installationId&&typeof peer==='function'&&
    (input.additionalProjects===undefined||Array.isArray(input.additionalProjects)));
  const negotiated=new AsyncLocalStorage<boolean>();
  const native=new LocalMachineService(store,config);
  const handles=new Set<SQL>();
  if(input.clients){handles.add(input.clients.db);}
  const scopeId=({groupId,workspaceId}:ResumeScope)=>JSON.stringify([groupId,workspaceId]);
  function configure(source:ProjectProvision){
    const {writer,reader,settings,observe,reviews,human}=source;
    // A host may reuse its enrollment options. The enrollment machine is
    // never a serving dependency. Use only the local native service below.
    const {repository,key,device,locate,mode}=source.options;
    const partition=Object.freeze({...source.options.partition});
    const options={partition,device,key,repository,locate,...(mode===undefined?{}:{mode})};
    check(partition.installationId===store.installationId&&key instanceof Uint8Array&&key.length===32&&
      !('snapshot' in source.options)&&(mode===undefined||mode==='SOC 2'));
    localGroup(partition.groupId);
    localUUID(partition.workspaceId);
    localUUID(device);
    check([human,observe,options.locate,repository?.resolve,repository?.record,repository?.folder,repository?.audit]
      .every(fn=>typeof fn==='function'));
    if(settings!==undefined){check(!options.mode&&reviews);}
    if(reviews){check(typeof reviews.read==='function'&&typeof reviews.hits==='function');}
    for(const role of settings===undefined?[writer,reader]:[writer,reader,settings]){
      check(role&&typeof role.begin==='function'&&!handles.has(role));
      handles.add(role);
    }
    const policy=settings?policies(settings,{...options,machine:native}):undefined;
    const inner=decisionMachine(store,config,writer,options,observe,()=>negotiated.getStore()===true,reviews,
      undefined,policy?.snapshot);
    return {options,reader,observe,reviews,human,policy,inner,lifecycle:verifyLifecycle(options,observe)};
  }
  type Project=ReturnType<typeof configure>;
  const projects=new Map<string,Project>();
  let hasSettings=false;
  for(const source of [input,...(input.additionalProjects??[])]){
    const project=configure(source),id=scopeId(project.options.partition);
    check(!projects.has(id));
    projects.set(id,project);
    if(project.policy){hasSettings=true;}
  }
  // The native API parses the scope once. Select a journal only at that
  // boundary, inside the single application consent and quota path. A
  // configured project never falls through on refusal or unavailability.
  const select=(scope:ResumeScope)=>projects.get(scopeId(scope))?.inner??native;
  class Routed extends LocalMachineService{
    override capabilities(...args:Parameters<LocalMachineService['capabilities']>){
      return select(args[1]).capabilities(...args);
    }
    override approvedCoverage(...args:Parameters<LocalMachineService['approvedCoverage']>){
      return select(args[1]).approvedCoverage(...args);
    }
    override approvedSearch(...args:Parameters<LocalMachineService['approvedSearch']>){
      return select(args[1]).approvedSearch(...args);
    }
    override pendingRead(...args:Parameters<LocalMachineService['pendingRead']>){
      return select(args[1]).pendingRead(...args);
    }
    override capturePending(...args:Parameters<LocalMachineService['capturePending']>){
      return select(args[1]).capturePending(...args);
    }
  }
  const inner=new Routed(store,config);
  const bindings=input.clients&&bindMachines(input,input.clients,inner,native,trackCapture);
  const machines=bindings?.machines??inner;
  // Preserve the real transport peer when admitting the internal session
  // read. Only this request can reuse its parsed context for delivery.
  type Slot={request:Request;context?:LocalRequestContext};
  const admission=new AsyncLocalStorage<Slot>();
  class Accounts extends LocalIdentityService{
    override async session(context:LocalRequestContext){
      const session=await super.session(context);
      const slot=admission.getStore();
      if(slot){slot.context=context;}
      return session;
    }
  }
  const accounts=new Accounts(store);
  const endpoint=[accounts,config,(r:Request)=>peer(admission.getStore()?.request??r),Date.now,machines,
    store.laptopReady&&config.location==='laptop'?input.laptopLogin:undefined,input.codexMachines] as const;
  const launch:(...args:[...typeof endpoint,channel?:NativeChannel])=>ReturnType<typeof createLocalIdentityHandler>=createLocalIdentityHandler;
  const channel=input.observations&&{...input.observations};
  if(channel){
    check(bindings&&'systemLifetimeReady' in store&&store.systemLifetimeReady);
    if(channel.projectPins!==undefined){
      check(Array.isArray(channel.projectPins)&&channel.projectPins.every(pin=>pin&&input.clients?.managedIds.includes(pin.machineId)));
    }
  }
  async function signedReader(project:Project,session:Session,request:ResumeScope,snapshot?:PolicySnapshot){
    const {options,observe,reviews,human,reader}=project;
    const {partition,device,key,repository}=options;
    const active=snapshot?{...options,snapshot}:options;
    const admissions=autoAdmissions(reader,{...active,machine:native});
    const review=verifiedReview(active,reviews,observe);
    const {accountId,principalId,accountRevision}=session;
    const {groupId,workspaceId}=partition;
    check(request.groupId===groupId&&request.workspaceId===workspaceId);
    // Validate the committed Auto enrollment without receiving a device
    // secret or borrowing its permissions for the signed-in reader.
    const enrolled=structuredClone(admissions.authority.resolve(device,partition));
    check(enrolled&&enrolled.device===device&&enrolled.account===accountId&&enrolled.accountRevision===accountRevision);
    const consent=await admissions.authorize(enrolled,0,false);
    const proof=randomUUID();
    const authority=createAssessmentAdapter({
      record:repository.record.bind(repository),folder:repository.folder.bind(repository),audit:repository.audit.bind(repository),
      ...('businessWorkspaces' in repository?{businessWorkspaces:()=>repository.businessWorkspaces!()}:{}),
      ...(repository.links?{links:repository.links.bind(repository)}:{}),
      resolve(candidate,target){
        consent.check();
        check(proof===candidate&&target.groupId===groupId&&target.workspaceId===workspaceId);
        const grant=human({principalId,accountId,accountRevision});
        check(grant&&grant.kind==='human'&&grant.account===accountId&&grant.principal===principalId&&
          grant.accountRevision===accountRevision&&grant.owner===accountId&&grant.rights.includes('read')&&
          grant.installationId===partition.installationId&&grant.groupId===groupId&&grant.workspaceId===workspaceId&&
          isDeepStrictEqual(grant.policy,snapshot?.original??enrolled.policy));
        return {...grant,rights:['read']};
      },
    },snapshot);
    const journal=journalStore(reader,authority,partition,key,{},review,admissions.current);
    return {journal,proof,review};
  }

  // Both origins use the same accounts, abuse limits, projects and native
  // service. Each browser's form and session checks keep its own origin.
  async function dashboardFor(origin:string,api:ReturnType<typeof createLocalIdentityHandler>){
    const admitted=new WeakMap<Session,Slot>();
    const verify:Provider=async(request,previous,signal=request.signal)=>{
      const slot:Slot={request};
      const display='allura-local-display-v1';
      let session;
      if(previous){
        const initial=admitted.get(previous);
        if(![policyPath,appsPath,recoveryPath].includes(new URL(request.url).pathname)){admitted.delete(previous);}
        check(initial?.request===request&&initial.context);
        try{session=readLocalSession(await accounts.session({...initial.context,signal}),display);}
        catch(error){
          if(error instanceof LocalIdentityError&&['unauthorized','denied'].includes(error.outcome)){return;}
          throw error;
        }
      }else{
        const current=new Request(origin+'/auth/local/session',{signal,headers:{
          'Sec-Fetch-Site':'same-origin',Cookie:request.headers.get('Cookie')??'',
        }});
        const response=await admission.run(slot,()=>api(current));
        if(response.status===401||response.status===403){return;}
        if(!response.ok||!slot.context){throw new Error('session unavailable');}
        session=readLocalSession(await response.json(),display);
      }
      signal.throwIfAborted();
      check(session.installation?.installationId===store.installationId&&session.installation.profileDigest===config.profileDigest);
      const account=await store.snapshot(session.self.loginName);
      signal.throwIfAborted();
      check(account?.active&&account.installationId===store.installationId&&account.accountRevision===session.accountRevision);
      const resolved={...session,installation:session.installation,principalId:account.principalId,accountId:account.accountId};
      if(!previous){admitted.set(resolved,slot);}
      return resolved;
    };
    const settings=hasSettings&&scopedHandler(origin,verify,policyPath,parsePolicy,async(request,session,authorize)=>{
      const project=projects.get(scopeId(request));
      if(!project?.policy){
        check(!request.change);
        await authorize(AbortSignal.timeout(2000));
        throw new UnsupportedPolicy();
      }
      const {policy,human,options:{device}}=project;
      const context=admitted.get(session)?.context;
      check(context);
      const {accountId,principalId,accountRevision}=session;
      return policy.settings(request,session,context,()=>human({accountId,principalId,accountRevision}),authorize,
        async(snapshot,recheck)=>{
          const {journal,proof}=await signedReader(project,session,request,snapshot);
          return journal.ownerSummary(proof,request,device,recheck);
        });
    });
    const resume=createResumeHandler(origin,verify,async(session,request)=>{
      const project=projects.get(scopeId(request));
      if(!project){throw new UnsupportedPolicy();}
      const {policy,lifecycle,reader}=project;
      const {journal,proof,review}=await signedReader(project,session,request,await policy?.snapshot());
      const deliver=await journal.forDelivery(proof,request,review?undefined:async(grant,ref,evidence)=>
        (await lifecycle(grant,ref,evidence)).current);
      return authorize=>deliver(reader,authorize);
    });
    const routes=new Map<string,(request:Request)=>Promise<Response>>();
    if(input.clients){
      // Timed registrations remain manageable on an upgraded installation
      // even when no permanent transport has been provisioned.
      const clients={...input.clients,permanentReady:!!input.observations};
      for(const path of [appsPath,recoveryPath]){
        const recovery=path===recoveryPath;
        routes.set(path,scopedHandler(origin,verify,path,text=>parseApps(text,recovery),
          async(data,session,authorize,request)=>{
            const context=admitted.get(session)?.context;
            check(context);
            const signal=AbortSignal.any([request.signal,AbortSignal.timeout(8000)]);
            return ownerApps(clients,data,session,signal,authorize,()=>native.list({...context,signal}));
          },recovery));
      }
    }
    const dashboard=await createDashboardHandler(request=>{
      const path=new URL(request.url).pathname;
      const apps=routes.get(path);
      if(apps){return apps(request);}
      if(path===policyPath&&settings){return settings(request);}
      if(path===decisionPath){return resume(request);}
      if(path!=='/mcp'&&path!=='/api/local-machine/capabilities'){return api(request);}
      if(origin!==config.origin){return Promise.resolve(new Response(null,{status:404}));}
      const offer=input.offer?.(request);
      if(offer!==undefined&&!offeredDecisions(offer)){return Promise.resolve(new Response(null,{status:400}));}
      const call=()=>negotiated.run(offer!==undefined,()=>api(request));
      return bindings?bindings.serve(request,call):call();
    },input.dashboard,'identity-only');
    if(!bindings){return dashboard;}
    // Opt in the compiled shell only on this explicitly provisioned service.
    return async(request:Request)=>{
      const response=await dashboard(request);
      if(request.method!=='GET'||new URL(request.url).pathname!=='/dashboard'||!response.ok){return response;}
      const profile='systemLifetimeReady' in store&&store.systemLifetimeReady?'v2':'v1';
      return new Response((await response.text()).replace('<html ','<html data-client-consent="'+profile+'" '),{headers:response.headers});
    };
  }
  const local=await dashboardFor(config.origin,launch(...endpoint,channel));
  if(!hosted){return local;}
  check(hosted.origin!==config.origin);
  // Only the verified Access middleware can call this handler. Its
  // attribution is for abuse controls, never a native account identity.
  const browserApi=createLocalIdentityHandler(accounts,{...config,origin:hosted.origin},
    request=>(admission.getStore()?.request??request).headers.get('X-Allura-Access-Source'),Date.now,machines);
  const browser=authorizeHostedDashboard(hosted,await dashboardFor(hosted.origin,browserApi));
  return (request:Request)=>{
    const url=new URL(request.url);
    if(url.origin===config.origin){return local(request);}
    const origin=request.headers.get('origin');
    if(url.origin!==hosted.origin||request.headers.get('host')!==url.host||
      ((origin!==null||request.method!=='GET')&&origin!==hosted.origin)){
      return Promise.resolve(new Response(null,{status:403,headers:{'Cache-Control':'no-store'}}));
    }
    return browser(request);
  };
}

// The outermost machine facade covers both the ordinary and negotiated paths.
// The native parser, limiter and proof queues still run before dispatch.
function bindMachines(input:Provision,p:ClientProvision,inner:LocalMachineService,native:LocalMachineService,trackCapture?:TrackCapture){
  const directory=new Set(p.managedIds);
  check(directory.size===p.managedIds.length&&p.key.length===32&&p.policy.installationId===input.config.installationId);
  type Slot={request:Request;signal:AbortSignal;identity?:unknown;deliver?:()=>Promise<void>;writing?:boolean;earlyFailure?:boolean};
  const slots=new AsyncLocalStorage<Slot>();
  type Proof=Parameters<LocalMachineService['capabilities']>[0];
  async function run<T>(proof:Proof,scope:ResumeScope,action:AppRight,signal:AbortSignal|undefined,
    work:()=>Promise<T>,caps=false){
    const slot=slots.getStore();
    check(slot);
    // The permanent transport checks capabilities again before delivery.
    // An early capture error still owns this request's consent lock.
    if(caps&&slot.earlyFailure){throw new LocalIdentityError('unknown');}
    const deadline=signal?AbortSignal.any([slot.signal,signal]):slot.signal;
    deadline.throwIfAborted();
    const current=await native.capabilities(proof,scope,deadline);
    const id=current.machineId;
    check(typeof id==='string');
    const permanent=current.expiresAt==='until-revoked';
    if(permanent&&!directory.has(id)){throw new LocalIdentityError('denied');}
    const evidence=()=>{
      deadline.throwIfAborted();
      const value=p.observe(slot.request);
      if(!value||value.registrationId!==id||value.nativeGeneration!==current.generation){return;}
      if(permanent){
        const nativeProof='observation' in proof&&proof.observation;
        if(!nativeProof||typeof nativeProof!=='object'||
          !('installation' in nativeProof)||nativeProof.installation!==value.installationId||
          !('ownerAccount' in nativeProof)||nativeProof.ownerAccount!==value.accountId||
          !('machineId' in nativeProof)||nativeProof.machineId!==id||
          !('generation' in nativeProof)||nativeProof.generation!==value.nativeGeneration||
          !('instanceDigest' in nativeProof)||!matchesInstance(value.installationId,value.binding,nativeProof.instanceDigest)){return;}
      }
      return value;
    };
    const client=clientConsent(p.db,p.key,p.policy,{account:p.account,now:p.now,issuer:evidence,owner:()=>undefined,consent:()=>undefined});
    if(!directory.has(id)&&!await client.managed(id)){return work();}
    const initial=structuredClone(evidence());
    if(!initial){throw new LocalIdentityError('denied');}
    const identity={...initial,at:0};
    if(slot.identity&&!isDeepStrictEqual(slot.identity,identity)){throw new LocalIdentityError('denied');}
    slot.identity=identity;
    const access={groupId:scope.groupId,workspaceId:scope.workspaceId,action};
    const revalidate=async()=>{
      const fresh=await native.capabilities(proof,scope,deadline);
      const observation=evidence();
      check(isDeepStrictEqual(fresh,current)&&observation&&
        isDeepStrictEqual({...observation,at:0},{...initial,at:0}));
    };
    const checkDelivery=async()=>{
      await revalidate();
      await client.read(access,async()=>undefined);
      deadline.throwIfAborted();
    };
    try{
      let result:T;
      if(action==='capture'){
        const early=Promise.withResolvers<never>();
        const locked=client.capture(scope,async()=>{
          await revalidate();
          slot.writing=true;
          // An error carries no private result. In particular, the timeout
          // reply must never wait for a second acquisition of our own lock.
          delete slot.deliver;
          let nativeWrite:Promise<unknown>|undefined;
          try{return await managedNativeWrite.run(write=>{nativeWrite=write;},work);}
          catch(error){
            if(nativeWrite){
              slot.earlyFailure=true;
              early.reject(error);
              await Promise.allSettled([nativeWrite]);
            }
            throw error;
          }
        });
        // Tell the lease owner when the full transaction settles, without delaying the reply.
        const settled=()=>{delete slot.earlyFailure;};
        void locked.then(settled,settled);
        trackCapture?.(locked);
        result=await Promise.race([locked,early.promise]);
      }else{
        result=await client.read(access,async()=>{
          const value=await work();
          await revalidate();
          return value;
        });
      }
      if(caps){
        const data=result as Record<string,unknown>;
        if(permanent?data.approvedSearch===true:data.approvedSearch!==false){
          try{await client.read({...access,action:'search'},async()=>undefined);}
          catch{result=captureWire({...data,approvedSearch:false}) as T;}
        }
        if(Array.isArray(data.ceiling)&&data.ceiling.includes('memory:capture')){
          try{await client.read({...access,action:'capture'},async()=>undefined);}
          catch{
            result=captureWire({...result,ceiling:data.ceiling.filter(value=>value!=='memory:capture')}) as T;
          }
        }
      }
      slot.deliver=checkDelivery;
      return result;
    }catch(error){
      if(error instanceof LocalIdentityError){throw error;}
      throw new LocalIdentityError(slot.writing?'unknown':'denied');
    }
  }
  class Bound extends LocalMachineService{
    override capabilities(...args:Parameters<LocalMachineService['capabilities']>){
      return run(args[0],args[1],'read',args[2],()=>inner.capabilities(...args),true);
    }
    override approvedCoverage(...args:Parameters<LocalMachineService['approvedCoverage']>){
      return run(args[0],args[1],'search',args[2],()=>inner.approvedCoverage(...args));
    }
    override approvedSearch(...args:Parameters<LocalMachineService['approvedSearch']>){
      return run(args[0],args[1],'search',args[4],()=>inner.approvedSearch(...args));
    }
    override pendingRead(...args:Parameters<LocalMachineService['pendingRead']>){
      if(!('credentialDigest' in args[0])){return inner.pendingRead(...args);}
      return run(args[0],args[1],'read',args[3],()=>inner.pendingRead(...args));
    }
    override capturePending(...args:Parameters<LocalMachineService['capturePending']>){
      return run(args[0],args[1],'capture',args[3],()=>inner.capturePending(...args));
    }
  }
  return {machines:new Bound(input.store,input.config),async serve(request:Request,call:()=>Promise<Response>){
    const slot:Slot={request,signal:AbortSignal.any([request.signal,AbortSignal.timeout(15_000)])};
    const result=await slots.run(slot,call);
    if(result.ok&&slot.deliver){
      try{await slot.deliver();}
      catch{return Response.json({outcome:slot.writing?'unknown':'denied'},
        {status:slot.writing?503:403,headers:{'Cache-Control':'no-store'}});}
    }
    return result;
  }};
}
