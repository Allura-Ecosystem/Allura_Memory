// Synthetic direct listener only. The fixture supplies trusted observations by
// Request identity. No body, header, cookie, or device label can create one.
import {parseMachineCommand} from './local-machine-contract.ts';
import {LOCAL_CONTRACT,localAssert,localRevision,localUUID,publicDigest,LOCAL_LIMITS} from './local-identity-contract.ts';

export type Instance={
  installation:string;ownerAccount:string;physicalDevice:string;application:string;instance:string;
};
export type Observation=Instance&{observedAt:number}&(
  {kind:'confirmation';reviewed:string}|{kind:'use';machineId:string;generation:number}
);
export type Observations={peer:string;requests:WeakMap<Request,readonly Observation[]>};

export function instanceDigest(value:Instance){
  return publicDigest('native-instance-v1',[localUUID(value.installation),localUUID(value.physicalDevice),
    localUUID(value.application),localUUID(value.instance)]);
}

export function reviewDigest(value:Instance,sessionDigest:string,input:Record<string,unknown>){
  const reviewed=parseMachineCommand('machine_enroll',{contract:LOCAL_CONTRACT,...input},true,true);
  return publicDigest('native-confirmation-v1',[sessionDigest,localUUID(value.ownerAccount),instanceDigest(value),
    ...Object.entries(reviewed).sort(([a],[b])=>a.localeCompare(b))]);
}

function take(source:Observations,request:Request){
  const candidates=source.requests.get(request);
  source.requests.delete(request);
  if(!candidates){return;}
  localAssert(candidates.length===1&&candidates[0],'denied');
  const observation=candidates[0];
  const age=Date.now()-observation.observedAt;
  localAssert(Number.isSafeInteger(observation.observedAt)&&age>=0&&age<=LOCAL_LIMITS.requestMs,'denied');
  return observation;
}

function binding(value:Observation){
  return {instanceDigest:instanceDigest(value),ownerAccount:localUUID(value.ownerAccount),
    installation:value.installation,observedAt:value.observedAt};
}

export function confirmInstance(source:Observations,request:Request,installation:string,
  sessionDigest:string,input:Record<string,unknown>){
  const value=take(source,request);
  localAssert(value?.kind==='confirmation'&&value.installation===installation&&
    value.reviewed===reviewDigest(value,sessionDigest,input),'denied');
  Object.assign(input,binding(value));
}

export function observeMachine(source:Observations,request:Request){
  const value=take(source,request);
  if(!value){return;}
  localAssert(value.kind==='use','denied');
  return {...binding(value),machineId:localUUID(value.machineId),generation:localRevision(value.generation)};
}
