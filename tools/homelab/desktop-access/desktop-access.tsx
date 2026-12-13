import {useEffect,useRef,useState,type FormEvent} from 'react';
import {LocalAccountError,type LocalAccountTransport} from '../src/local-account-transport.ts';

const path='/auth/local/machines/desktop';
const clients={'hermes':'Hermes Desktop','codex':'Codex Desktop'};
const states={expired:'Expired',dated:'Scheduled to expire',persistent:'Active until revoked',revoked:'Revoked'};
type Client=keyof typeof clients;
type Status={state:keyof typeof states;revision?:string};
type Change='replace'|'revoke';

export function DesktopAccess({transport,busy,run}:{
  transport:LocalAccountTransport;busy:boolean;run:(action:()=>Promise<void>)=>Promise<void>;
}){
  const [client,select]=useState<Client>('hermes');
  const [status,setStatus]=useState<Status|null>(null);
  const [pending,confirm]=useState<Change|null>(null);
  const [secret,show]=useState('');
  const [notice,say]=useState('');
  const version=useRef(0);
  const inFlight=useRef(false);
  const changing=useRef(false);
  const [receipt,setReceipt]=useState('');
  function clear(){
    version.current++;
    setStatus(null);confirm(null);show('');say('');
  }
  useEffect(()=>{
    function leave(){
      version.current++;
      setStatus(null);confirm(null);show('');
      if(secret){say('Credential hidden. Check the last receipt before replacing it again.');}
      if(changing.current){say('A change may have completed. Check access and the last receipt before trying again.');}
    }
    function hide(){if(document.hidden){leave();}}
    window.addEventListener('pagehide',leave);
    document.addEventListener('visibilitychange',hide);
    return ()=>{
      version.current++;
      window.removeEventListener('pagehide',leave);
      document.removeEventListener('visibilitychange',hide);
    };
  },[secret]);
  useEffect(()=>{
    if(!secret){return;}
    const timer=setTimeout(()=>{show('');say('Credential hidden. If you did not save it, check access before replacing it again.');},60000);
    return ()=>clearTimeout(timer);
  },[secret]);
  function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(!pending||!status?.revision||busy||inFlight.current){return;}
    const form=event.currentTarget;
    const data=new FormData(form);
    const input={action:pending,revision:status.revision,passphrase:data.get('passphrase'),consent:data.has('consent')};
    form.reset();
    void request(input);
  }
  async function request(input:{action:'inspect'|Change;revision?:string;passphrase?:FormDataEntryValue|null;consent?:boolean}){
    if(busy||inFlight.current){return;}
    inFlight.current=true;
    clear();
    const at=version.current;
    const change=input.action!=='inspect';
    changing.current=change;
    try{
      await run(async()=>{
        try{
          const result=await transport.request(path,{client,...input});
          if(at!==version.current){return;}
          if(result.client!==client||typeof result.state!=='string'||!Object.hasOwn(states,result.state)){throw new Error();}
          if(!change){
            setReceipt(typeof result.lastReceipt==='string'?result.lastReceipt:'');
            if(result.state==='revoked'){setStatus({state:'revoked'});}
            else if(typeof result.revision==='string'){setStatus({state:result.state as Status['state'],revision:result.revision});}
            else {throw new Error();}
            return;
          }
          if(typeof result.receipt!=='string'){throw new Error();}
          if(input.action==='replace'){
            if(result.state!=='persistent'||typeof result.secret!=='string'||document.hidden){throw new Error();}
            show(result.secret);
          }else if(result.state!=='revoked'){throw new Error();}
          setReceipt(result.receipt);
          say(input.action==='replace'?'Replaced. Save the credential before leaving this tab.':'Revoked');
        }catch(err){
          if(at!==version.current){return;}
          const outcome=err instanceof LocalAccountError?err.outcome:'unknown';
          say(outcome==='denied'?'The owner or client mapping could not be verified.':
            outcome==='unauthorized'?'Verify your sign-in and passphrase.':
            outcome==='conflict'?'Access changed. Check the current status again.':
            outcome==='limited'?'Too many attempts. Wait before checking again.':
            change?'The outcome is unknown. Check the current status before taking another action.':
            'The original service could not verify access. No change was requested.');
        }
      });
    }finally{inFlight.current=false;changing.current=false;}
  }
  return <section className="workspace-members" aria-label="Desktop access">
    <h2>Desktop access</h2>
    <p>Allura system · Read and write memory through Cloudflare. Each app has a separate credential.</p>
    <div className="member-search"><label>Desktop app
      <select value={client} disabled={busy} onChange={e=>{clear();setReceipt('');select(e.target.value as Client);}}>
        {Object.entries(clients).map(([id,name])=><option key={id} value={id}>{name}</option>)}
      </select>
    </label><button disabled={busy} onClick={()=>void request({action:'inspect'})}>Check access</button></div>
    <p role="status" style={{overflowWrap:'anywhere'}}>{notice|| (status?'Allura access · '+states[status.state]:'')}</p>
    {receipt&&<p style={{overflowWrap:'anywhere'}}>Last receipt · {receipt}</p>}
    {status?.revision&&!pending&&<div className="member-search">
      <button disabled={busy} onClick={()=>confirm('replace')}>Replace credential</button>
      <button disabled={busy} onClick={()=>confirm('revoke')}>Revoke access</button>
    </div>}
    {pending&&<form onSubmit={submit}>
      <fieldset className="access-choices">
      <legend>{pending==='replace'?'Replace credential':'Revoke access'}</legend>
      <p>{pending==='replace'?'This turns off the old credential on every device that uses it. The new one works until you revoke it.':
        'Revocation stops this app’s access. Restoring it requires a new owner authorization.'}</p>
      <label><input disabled={busy} name="consent" type="checkbox" required/> I authorize this change for {clients[client]}.</label>
      </fieldset>
      <label className="apply-access">Confirm your Allura passphrase<input required disabled={busy} type="password" autoComplete="current-password" name="passphrase"/></label>
      <div className="member-search apply-access">
      <button disabled={busy}>{pending==='replace'?'Confirm replacement':'Confirm revocation'}</button>
      <button disabled={busy} type="button" onClick={()=>confirm(null)}>Cancel</button>
      </div>
    </form>}
    {secret&&<div><p>Save this credential in the private vault for {clients[client]}. It disappears after one minute or when you leave this tab. Keep it out of chat.</p>
      <code style={{overflowWrap:'anywhere'}}>{secret}</code>
      <p><button onClick={()=>{show('');say('Credential hidden.');}}>Hide credential</button></p></div>}
  </section>;
}
