import {LOCAL_CONTRACT,exactKeys,localAssert,localUUID} from './local-identity-contract.ts';
import type {LocalIdentityService,LocalRequestContext} from './local-identity.ts';

const socket = '/run/allura-desktop/issuer.sock';
export const desktopPath = '/auth/local/machines/desktop';
export async function desktopAccess(
  service:LocalIdentityService, context:LocalRequestContext, installationId:string,
  csrf:string|null, body:unknown, signal:AbortSignal,
) {
  localAssert(process.env.ALLURA_DESKTOP_ISSUER === 'enabled','unavailable');
  const fields = exactKeys(body,['contract','client','action'],['revision','passphrase','consent']);
  const {client,action}=fields;
  localAssert(fields.contract===LOCAL_CONTRACT && (client==='hermes'||client==='codex'));
  localAssert(action==='inspect'||action==='replace'||action==='revoke');
  const mutation=action!=='inspect';
  if (mutation) {
    localAssert(fields.consent===true && typeof fields.passphrase==='string' &&
      typeof fields.revision==='string' && /^[a-f0-9]{64}$/.test(fields.revision));
  } else {
    localAssert(Object.keys(fields).length===3);
  }
  const owner=await service.desktopOwner(context,csrf,fields.passphrase);
  localAssert(owner.accountId===process.env.ALLURA_DESKTOP_OWNER_ACCOUNT && owner.installationId===installationId,'denied');
  const payload={...owner,client,action,...(mutation?{revision:fields.revision}:{})};
  // Never forward the user's session, passphrase, or CSRF proof to the issuer.
  const res=await fetch('http://localhost/v1',{
    unix:socket, method:'POST', headers:{'Content-Type':'application/json'},
    redirect:'error', signal, body:JSON.stringify(payload),
  });
  localAssert(res.ok,res.status===403?'denied':res.status===409?'conflict':'unavailable');
  const value=await res.json() as Record<string,unknown>;
  localAssert(value.client===client,'unavailable');
  const state=value.state;
  if (!mutation) {
    const last=value.lastReceipt===undefined?{}:{lastReceipt:localUUID(value.lastReceipt)};
    if (state==='revoked') {return {client,state,...last};}
    localAssert((state==='persistent'||state==='expired'||state==='dated') &&
      typeof value.revision==='string' && /^[a-f0-9]{64}$/.test(value.revision),'unavailable');
    return {client,state,revision:value.revision,...last};
  }
  const receipt=localUUID(value.receipt);
  if (action==='revoke') {
    localAssert(state==='revoked','unavailable');
    return {client,state,receipt};
  }
  localAssert(state==='persistent' && typeof value.secret==='string' &&
    /^allura_mcp_[a-zA-Z0-9_-]{43}$/.test(value.secret),'unavailable');
  return {client,state,receipt,secret:value.secret};
}
