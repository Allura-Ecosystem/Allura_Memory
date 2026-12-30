import {useRef,useState,type ReactNode} from 'react';
import {AlertDialog} from '@base-ui/react/alert-dialog';
export function Confirm({title,children,confirm,disabled=false,label='Review decision',attestation}:{title:string;children:ReactNode;confirm:()=>Promise<void>;disabled?:boolean;label?:string;attestation?:string}){
 const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[checked,setChecked]=useState(false),cancel=useRef<HTMLButtonElement>(null);
 return <AlertDialog.Root open={open} onOpenChange={next=>{setChecked(false);setOpen(next);}}><AlertDialog.Trigger disabled={disabled}>{label}</AlertDialog.Trigger>
  <AlertDialog.Portal><AlertDialog.Backdrop className="backdrop"/><AlertDialog.Popup className="dialog" initialFocus={cancel}>
   <AlertDialog.Title>{title}</AlertDialog.Title><AlertDialog.Description render={<div/>}>{children}</AlertDialog.Description>
   {attestation&&<label className="check"><input type="checkbox" disabled={busy} checked={checked} onChange={event=>setChecked(event.target.checked)}/>{attestation}</label>}
   <div className="toolbar"><AlertDialog.Close ref={cancel} disabled={busy}>Cancel</AlertDialog.Close>
    <button disabled={busy||disabled||(!!attestation&&!checked)} onClick={()=>{setBusy(true);void confirm().finally(()=>{setBusy(false);setChecked(false);setOpen(false);});}}>Confirm decision</button>
   </div>
  </AlertDialog.Popup></AlertDialog.Portal>
 </AlertDialog.Root>;
}
