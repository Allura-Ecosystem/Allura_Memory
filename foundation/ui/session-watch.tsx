import {type Scope} from '../src/authority.ts';
import {DashboardTransport} from '../src/dashboard-transport.ts';
import {readDashboardContext,type DashboardSession} from '../src/dashboard-view.ts';

// A sign-out in another visible window may produce no local page event. Check
// the current identity only, with no content, draft, or command replay. The
// caller closes every protected view if the check fails or authority changes.
export function watchSession(expected:DashboardSession|{scope:Scope;principalId:string},onLost:()=>void){
 const client=new DashboardTransport(window.location.origin,expected.scope,()=>{});
 let live=true,checking=false,again=false;
 async function current(){
  const {scope,principalId}=expected;
  if('role' in expected){
   const result=await client.request('/api/dashboard/context',undefined,principalId);
   const observed=readDashboardContext(result,scope);
   return observed.principalId===principalId&&observed.role===expected.role&&
    observed.actions.length===expected.actions.length&&expected.actions.every(action=>observed.actions.includes(action));
  }
  // A tenant member without workspace access can still have a private request.
  const member=await client.request('/api/access/identity',undefined,principalId);
  return !!member&&typeof member==='object'&&'principalId' in member&&member.principalId===principalId;
 }
 async function check(){
  if(!live){return;}
  if(checking){again=true;return;}
  checking=true;
  const ok=await current().catch(()=>false);
  checking=false;
  if(!live){return;}
  if(!ok){stop();onLost();return;}
  if(again){again=false;void check();}
 }
 const verify=()=>{void check();};
 const timer=window.setInterval(verify,10000);
 window.addEventListener('focus',verify);
 function stop(){
  if(!live){return;}
  live=false;window.clearInterval(timer);window.removeEventListener('focus',verify);client.close();
 }
 return stop;
}
