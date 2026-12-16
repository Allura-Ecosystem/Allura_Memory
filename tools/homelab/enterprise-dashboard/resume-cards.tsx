// Revalidate every visit and each selection. Only the opaque visit ID enters
// history. Never keep a source body or a card list in the navigation map.
function DecisionCards({session,scope,busy,graph,selected,remember,showGraph,recheckAccess}:{
  session:LocalSessionView;scope:LocalScope;busy:boolean;graph:boolean;selected:ResumeCitation|undefined;
  remember:(ref?:ResumeCitation)=>void;showGraph:(ref:ResumeCitation)=>void;recheckAccess:()=>void;
}){
  const [request,setRequest]=useState<Pick<ResumeRequest,'overview'|'evidence'>>({overview:true});
  const view=useDecisionRead(session,scope,request);
  const [choice,setChoice]=useState(selected);
  const result=typeof view==='object'?view:null;
  const items=result?.overview?.items??[];
  const exact=result?.item;
  const current=choice?items.find(item=>item.receiptId===choice.receiptId&&item.version===choice.version&&item.sourceId===choice.sourceId):items[0];
  const missing=!!(choice&&result?.overview&&!current);
  const target=useRef<HTMLHeadingElement>(null);
  const status=useRef<HTMLParagraphElement>(null);
  const focus=useRef(!!selected);
  useLayoutEffect(()=>{
    if(view!=='loading'&&focus.current){
      focus.current=false;
      const active=document.activeElement;
      if(active===document.body||active?.matches('#content > h1')){
        (target.current??status.current)?.focus();
      }
    }
  },[view]);
  useLayoutEffect(()=>{
    if(graph&&current&&!choice){
      const ref=citation(current);
      remember(ref);
      setChoice(ref);
    }
  },[graph,current,choice,remember]);
  function check(ref?:ResumeCitation,source=false){
    const next=ref&&citation(ref);
    remember(next);
    setChoice(next);
    focus.current=true;
    setRequest(next&&source?{evidence:next}:{overview:true});
  }
  function openGraph(item:ResumeItem){
    const ref=citation(item);
    remember(ref);
    showGraph(ref);
  }
  const partial=result?.coverage==='partial';
  const heading=graph?'Decision relationships':'Approved decisions';
  // A number within the current result distinguishes even identical names,
  // decisions and dates without exposing receipt or source identifiers.
  const normalize=(value:string)=>value.trim().replace(/\s+/g,' ').toLowerCase();
  const duplicate=(values:string[])=>new Set(values.map(normalize)).size<values.length;
  const decisions=items.map(item=>item.decision);
  const titles=items.map(item=>item.title);
  const options=items.map(item=>item.title+' · '+item.decision);
  const repeated=duplicate(decisions);
  const numbered=duplicate(titles)||duplicate(options)||repeated;
  function label(index:number,values:string[]){
    return (numbered?'Decision '+(index+1)+' · ':'')+values[index];
  }
  function card(item:ResumeItem){
    const active=!!exact||current===item;
    const related=result?.overview?.links.filter(link=>link.from.receiptId===item.receiptId||link.to.receiptId===item.receiptId)??[];
    return <article key={item.receiptId} onKeyDown={event=>{if(exact&&event.key==='Escape'){check(item);}}}>
      <h3 tabIndex={-1} ref={active?target:undefined}>{repeated?label(items.indexOf(item),decisions):item.decision}</h3>
      <p><strong>Why</strong> {item.why}</p>
      <p className="ux-verified"><strong>{item.title}</strong> · {item.actor==='policy'?'Automated decision':'Independent human review'} · Version {item.version} · Decided <CheckedTime value={item.decidedAt}/></p>
      {graph&&!exact&&<>
        {related.length?<ul aria-label="Recorded relationships">{related.map(link=>{
          const outbound=link.from.receiptId===item.receiptId;
          const other=outbound?link.to:link.from;
          const neighbor=items.findIndex(value=>value.receiptId===other.receiptId);
          return <li key={link.from.receiptId+':'+link.to.receiptId}>
            {outbound?'Links to':'Linked from'} <button disabled={busy} onClick={()=>check(other)}>{label(neighbor,titles)}</button>
          </li>;
        })}</ul>:!partial&&<p>No recorded relationships available to you.</p>}
      </>}
      {exact&&<section className="ux-evidence"><h4>Source evidence</h4><p>{item.content}</p></section>}
      <div className="ux-card-actions">
        {exact?<button disabled={busy} onClick={()=>check(item)}>Close source</button>:
          <button disabled={busy} className="ux-primary" onClick={()=>check(item,true)}>Open source</button>}
        {!graph&&!exact&&<button disabled={busy} onClick={()=>openGraph(item)}>View in graph</button>}
        <details><summary>Receipt</summary><code>{item.receiptId}</code>
          <p>Source {item.sourceId} · Policy revision {item.policyRevision}</p>
        </details>
      </div>
    </article>;
  }
  return <section className="ux-decisions" aria-label={heading}>
    <h2>{heading}</h2>
    {typeof view==='string'&&<>
      <p tabIndex={-1} ref={status} role="status">{view==='loading'?'Checking decisions…':decisionMessages[view]}</p>
      {view==='denied'?<button disabled={busy} onClick={recheckAccess}>Recheck access</button>:
        view!=='loading'&&view!=='unavailable'&&<button disabled={busy} onClick={()=>check(request.evidence??choice,!!request.evidence)}>Retry decisions</button>}
    </>}
    {partial&&<p role="status" tabIndex={-1} ref={status}>Showing a partial result. Some decisions or relationships may be missing.</p>}
    {missing&&<><p tabIndex={-1} ref={status} role="status">The selected decision is no longer in this result.</p>
      <button disabled={busy} onClick={()=>check()}>Show available decisions</button></>}
    {result?.overview&&!missing&&!items.length&&!partial&&<p tabIndex={-1} ref={status} role="status">No approved decisions available to you.</p>}
    {exact?card(exact):graph?current&&<>
      {items.length>1&&<label>Decision<select disabled={busy} value={items.indexOf(current)}
        onChange={event=>check(items[Number(event.target.value)])}>
        {items.map((item,index)=><option key={item.receiptId} value={index}>{label(index,options)}</option>)}
      </select></label>}
      {card(current)}
    </>:items.map(card)}
  </section>;
}
