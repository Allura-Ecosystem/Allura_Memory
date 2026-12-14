// Shared disposable 042/051 proof. The native owner's connection stays in the test authority.
import type {localIdentityFixture} from './local-account-browser-fixture.ts';
import type {ReviewEvidence,Reviews} from './resume-client.ts';
import type {ResumeScope} from './resume-contract.ts';

export function reviewFixture(f:Awaited<ReturnType<typeof localIdentityFixture>>,partition:ResumeScope&{installationId:string},
  accountId:string,writer:{id:string},hooks:{
    change?:(row:ReviewEvidence)=>void;afterRead?:()=>void|Promise<void>;
    changeHits?:(rows:Awaited<ReturnType<Reviews['hits']>>)=>void;afterHits?:()=>void;
  }={}):Reviews{
  const {groupId,workspaceId}=partition;
  return {
    async read(grant,link,signal){
      signal.throwIfAborted();
      if(grant.installationId!==partition.installationId||grant.groupId!==groupId||
        grant.workspaceId!==workspaceId||grant.account!==accountId){throw new Error('denied');}
      // 042 calls decide_proposal inside the authenticated review transaction.
      // Its audit row, decision event and human-review-v1 receipt record the
      // authority exercised then. A present-day role alone cannot prove it.
      const rows=await f.owner`SELECT a.installation_id AS "installationId",a.group_id AS "groupId",
        a.workspace_id AS "workspaceId",a.owner_account_id AS account,oa.revision::int AS "accountRevision",
        a.owner_principal_id AS "ownerPrincipal",a.device_principal_id AS writer,k.operation_key AS "operationKey",
        jsonb_build_object('proposalId',a.proposal_id,'receiptId',r.id,'eventId',e.id,'digest',r.digest,
          'acceptedAt',allura.local_iso_v1(r.created_at)) AS native,
        s.state,s.current_version AS "currentVersion",e.payload->>'content' AS content,
        e.payload->>'trace_type' AS trace_type,e.payload->'metadata' AS metadata,e.payload->'threshold' AS threshold,
        CASE WHEN sub.receipt_id IS NOT NULL THEN jsonb_build_object('receiptId',sub.receipt_id,'submitter',sub.submitter,
          'version',sub.version,'proposalId',sub.proposal_id,'at',sub.submitted_at) END AS submission,
        d.receipt_text::jsonb AS decision,
        CASE WHEN de.id IS NOT NULL AND au.id IS NOT NULL THEN
          jsonb_build_object('receiptId',d.id,'reviewer',d.reviewer_id,'reviewerAccount',ra.id,'kind',ra.principal_kind,
            'at',d.created_at,'proposalId',d.proposal_id,'version',d.proposal_version,'eventId',a.event_id,
            'decisionEventId',de.id) END AS verdict,
        CASE WHEN h.id IS NOT NULL AND pv.event_id IS NOT NULL THEN
          jsonb_build_object('semanticId',h.id,'knowledgeId',h.knowledge_id,'content',h.content) END AS eligible
        FROM allura.capture_pending_associations a
        JOIN allura.local_accounts oa ON (oa.installation_id,oa.id,oa.principal_id,oa.security_revision)=
          (a.installation_id,a.owner_account_id,a.owner_principal_id,a.captured_owner_security_revision)
          AND allura.local_account_valid_v1(oa.id)
        JOIN allura.proposal_state s ON (s.group_id,s.workspace_id,s.id,s.requester_id)=
          (a.group_id,a.workspace_id,a.proposal_id,a.device_principal_id)
        JOIN allura.events e ON (e.group_id,e.workspace_id,e.id,e.actor_id,e.kind)=
          (a.group_id,a.workspace_id,a.event_id,a.device_principal_id,'capture')
        JOIN allura.capture_receipts r ON (r.group_id,r.workspace_id,r.id,r.event_id,r.principal_id)=
          (a.group_id,a.workspace_id,a.receipt_id,a.event_id,a.device_principal_id)
        JOIN allura.capture_replay k ON (k.group_id,k.workspace_id,k.receipt_id,k.event_id,k.principal_id,k.digest)=
          (r.group_id,r.workspace_id,r.id,r.event_id,r.principal_id,r.digest) AND k.operation_kind='memory_add'
        LEFT JOIN allura.local_review_submissions sub ON (sub.group_id,sub.workspace_id,sub.proposal_id,sub.version)=
          (a.group_id,a.workspace_id,a.proposal_id,a.initial_version)
        LEFT JOIN allura.decision_receipts d ON (d.group_id,d.workspace_id,d.proposal_id,d.proposal_version)=
          (a.group_id,a.workspace_id,a.proposal_id,a.initial_version) AND d.decision=CASE s.state
            WHEN 'approved' THEN 'approve' WHEN 'rejected' THEN 'reject' WHEN 'needs_evidence' THEN 'request_evidence' END
        LEFT JOIN allura.local_accounts ra ON ra.installation_id=a.installation_id AND ra.principal_id=d.reviewer_id
        LEFT JOIN allura.events de ON (de.group_id,de.workspace_id,de.id,de.actor_id,de.created_at)=
          (d.group_id,d.workspace_id,d.event_id,d.reviewer_id,d.created_at) AND de.kind='decision'
          AND de.payload->>'receiptId'=d.id::text AND de.payload->>'outcome'=s.state AND de.payload->>'decision'=d.decision
        LEFT JOIN allura.proposal_audit au ON (au.group_id,au.workspace_id,au.proposal_id,au.version,au.actor_id)=
          (d.group_id,d.workspace_id,d.proposal_id,d.proposal_version,d.reviewer_id) AND au.state=s.state
        LEFT JOIN allura.local_semantic_eligible_v1 h ON (h.group_id,h.workspace_id,h.id,h.created_at)=
          (d.group_id,d.workspace_id,d.semantic_version_id,d.created_at)
        LEFT JOIN allura.semantic_provenance pv ON (pv.group_id,pv.workspace_id,pv.semantic_version_id,pv.proposal_id,pv.proposal_version,pv.event_id)=
          (h.group_id,h.workspace_id,h.id,a.proposal_id,a.initial_version,a.event_id)
        WHERE a.group_id=${groupId} AND a.workspace_id=${workspaceId}::uuid AND a.initial_version=1
          AND a.installation_id=${partition.installationId}::uuid AND a.owner_account_id=${accountId}::uuid
          AND a.device_principal_id=${writer.id}::uuid AND a.proposal_id=${link.proposalId}::uuid
          AND a.receipt_id=${link.receiptId}::uuid AND a.event_id=${link.eventId}::uuid
          AND r.digest=${link.digest} AND r.created_at=${link.acceptedAt}::timestamptz`;
      if(rows.length!==1){return;}
      const row=rows[0] as ReviewEvidence;
      hooks.change?.(row);
      await hooks.afterRead?.();
      return row;
    },
    async hits(target,ids){
      if(target.groupId!==groupId||target.workspaceId!==workspaceId){throw new Error('denied');}
      const rows=await f.owner`SELECT h.id,h.knowledge_id AS "knowledgeId",left(h.content,160) AS excerpt,
        a.proposal_id AS "proposalId",a.device_principal_id AS writer,a.event_id AS "eventId",k.operation_key AS "operationKey",
        r.digest,allura.local_iso_v1(r.created_at) AS "acceptedAt"
        FROM allura.local_semantic_eligible_v1 h JOIN allura.semantic_versions v USING(group_id,workspace_id,id)
        JOIN allura.capture_pending_associations a ON (a.group_id,a.workspace_id,a.proposal_id,a.initial_version)=
          (v.group_id,v.workspace_id,v.proposal_id,v.proposal_version)
        JOIN allura.capture_replay k ON (k.group_id,k.workspace_id,k.receipt_id,k.event_id,k.principal_id)=
          (a.group_id,a.workspace_id,a.receipt_id,a.event_id,a.device_principal_id) AND k.operation_kind='memory_add'
        JOIN allura.capture_receipts r ON (r.group_id,r.workspace_id,r.id,r.event_id,r.principal_id,r.digest)=
          (k.group_id,k.workspace_id,k.receipt_id,k.event_id,k.principal_id,k.digest)
        WHERE h.group_id=${groupId} AND h.workspace_id=${workspaceId}::uuid
          AND a.installation_id=${partition.installationId}::uuid AND h.id IN ${f.owner(ids)}`;
      hooks.changeHits?.(rows);
      hooks.afterHits?.();
      return rows;
    },
  };
}
