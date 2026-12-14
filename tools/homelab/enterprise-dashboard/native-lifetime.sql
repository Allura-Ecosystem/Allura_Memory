-- Private synthetic successor only. No production version assignment.
-- Derived from 5e6647dc8d862247c945bd8065f51e4a49f18c07, 053.
-- Preserve the existing owner transaction, rotation, revocation and installation
-- checks. A fresh installer decision is required. No existing device is upgraded.
CREATE OR REPLACE FUNCTION allura.local_capture_ready_v1(profile_arg text, expected_migrations_arg jsonb)
RETURNS allura.local_installation
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,allura AS $$
DECLARE installation allura.local_installation; actual_manifest jsonb; complete boolean;
BEGIN
  installation := allura.local_ready_v1(false);
  IF installation.installation_id IS NULL OR installation.phase IS DISTINCT FROM 'active'
    OR installation.restore_state IS DISTINCT FROM 'ready' THEN RAISE EXCEPTION 'identity_unavailable'; END IF;
  PERFORM allura.local_display_profile_v1(profile_arg);
  SELECT jsonb_agg(jsonb_build_object('version',version,'digest',digest) ORDER BY version),
         count(*)=53 AND min(version)=1 AND max(version)=53 AND bool_and(digest ~ '^[0-9a-f]{64}$')
    INTO actual_manifest,complete FROM allura.schema_migrations;
  IF complete IS DISTINCT FROM true OR actual_manifest IS DISTINCT FROM expected_migrations_arg
    THEN RAISE EXCEPTION 'identity_unavailable'; END IF;
  RETURN installation;
END $$;


-- The installation policy is operator-owned. The immutable 049 decision
-- identifies the enabled installer. Its original eleven-device limit and
-- request digest remain historical evidence, never rewritten as a new grant.
CREATE TABLE allura.local_machine_policy (
  installation_id uuid PRIMARY KEY REFERENCES allura.local_installation(installation_id),
  owner_device_limit smallint NOT NULL CHECK (owner_device_limit BETWEEN 8 AND 25)
);
ALTER TABLE allura.local_machine_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE allura.local_machine_policy FORCE ROW LEVEL SECURITY;
REVOKE ALL ON allura.local_machine_policy FROM PUBLIC,allura_app,allura_identity_app;
INSERT INTO allura.local_machine_policy(installation_id,owner_device_limit)
  SELECT installation_id,25 FROM allura.local_installation WHERE singleton;

-- Both callers hold the installation gate and supply an authenticated session.
-- Expiry, credential changes and additional workspace grants do not free a slot.
CREATE FUNCTION allura.local_machine_capacity_v1(i allura.local_installation,s allura.local_sessions)
RETURNS TABLE(occupied bigint, allowed smallint)
LANGUAGE sql STABLE SET search_path=pg_catalog,allura AS $$
  SELECT count(*), coalesce((
    SELECT p.owner_device_limit FROM allura.local_machine_policy p
    JOIN allura.local_enrollments e ON e.installation_id=p.installation_id
    JOIN allura.local_accounts a ON (a.installation_id,a.id,a.principal_id)=(e.installation_id,e.account_id,e.principal_id)
    JOIN allura.local_identity_receipts r ON r.installation_id=e.installation_id AND r.subject_account_id=e.account_id
    WHERE e.method='installer-proof' AND e.installation_id=i.installation_id
      AND e.account_id=s.account_id AND e.principal_id=s.principal_id AND a.state='active'
      AND r.actor_class='provisioner' AND r.actor_principal_id IS NULL
      AND r.command='enable_owner_device_capacity' AND r.outcome='committed'
      AND r.security_sequence<=i.security_sequence
      AND r.public_result=jsonb_build_object('principalId',e.principal_id,'limit',11)
      AND r.request_digest=sha256(convert_to(format(
        '["allura-local-identity-v1","enable_owner_device_capacity","%s","%s","%s",11]',
        e.installation_id,e.account_id,e.principal_id),'UTF8'))
  ),8::smallint)
  FROM allura.local_machine_bindings b JOIN allura.device_owners d ON d.device_id=b.device_id
  WHERE b.installation_id=i.installation_id AND b.owner_account_id=s.account_id AND NOT d.revoked
$$;
REVOKE ALL ON FUNCTION allura.local_machine_capacity_v1(allura.local_installation,allura.local_sessions)
  FROM PUBLIC,allura_app,allura_identity_app;

-- Immutable, one-time binding. Rotation keeps the enrollment receipt.
-- A revoked identity cannot be recycled. A new installation needs a new instance.
CREATE UNIQUE INDEX local_bound_instance ON allura.local_identity_receipts
 (installation_id,(public_result->>'instanceDigest'))
 WHERE command='machine_enroll' AND outcome='committed' AND public_result ? 'instanceDigest';

-- Project authority is an installer decision on this installation. Both
-- system identifiers are reserved, even when paired with a different scope.
CREATE FUNCTION allura.local_project_scope_v1(i allura.local_installation,person uuid,g text,w uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,allura AS $$
 SELECT i.origin='https://allura.home.arpa:8443' AND g<>'allura-system'
   AND w<>'__PINNED_SYSTEM_WORKSPACE__'::uuid
   AND EXISTS(SELECT FROM allura.local_workspace_metadata WHERE group_id=g AND workspace_id=w
     AND (kind<>'personal' OR owner_principal_id=person))
   AND coalesce('memory:read'=ANY(allura.local_machine_ceiling_v1(person,g,w)),false)
$$;
REVOKE ALL ON FUNCTION allura.local_project_scope_v1(allura.local_installation,uuid,text,uuid)
 FROM PUBLIC,allura_app,allura_identity_app;

-- Search consent is separate. Each perpetual registration must resolve to
-- one exact enrollment by the installer and the original scoped ceiling.
CREATE FUNCTION allura.local_lifetime_receipt_v1(i allura.local_installation,d allura.device_owners,b allura.local_machine_bindings)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,allura AS $$
 SELECT CASE WHEN count(*)=1 THEN jsonb_agg(r.public_result)->0 END
 FROM allura.local_identity_receipts r
 JOIN allura.local_enrollments e ON e.installation_id=r.installation_id AND e.account_id=r.subject_account_id
   AND e.principal_id=r.actor_principal_id AND e.method='installer-proof'
 JOIN allura.machine_credentials c ON c.id=d.current_credential_id AND c.principal_id=d.device_id
 WHERE b.device_id=d.device_id AND b.installation_id=i.installation_id
   AND r.installation_id=i.installation_id AND r.subject_account_id=b.owner_account_id
   AND r.actor_class='human' AND r.actor_principal_id=d.owner_id AND r.security_sequence<=i.security_sequence
   AND r.command='machine_enroll' AND r.outcome='committed' AND r.group_id=d.group_id AND r.workspace_id=d.workspace_id
   AND r.public_result->>'instanceDigest' ~ '^[a-f0-9]{64}$'
   AND r.public_result = jsonb_build_object('contract','allura-local-machine-v1','machineId',d.device_id,
     'generation',1,'outcome','enrolled','expiresAt','until-revoked',
     'ceiling',c.actions,'instanceDigest',r.public_result->>'instanceDigest',
     'approvedSearch',EXISTS(SELECT FROM allura.local_approved_search_devices consent
       WHERE consent.device_id=d.device_id AND consent.enrollment_receipt=r.id))
   AND (d.group_id='allura-system')=(d.workspace_id='__PINNED_SYSTEM_WORKSPACE__'::uuid)
$$;
REVOKE ALL ON FUNCTION allura.local_lifetime_receipt_v1(allura.local_installation,allura.device_owners,allura.local_machine_bindings)
 FROM PUBLIC,allura_app,allura_identity_app;

CREATE OR REPLACE FUNCTION allura.local_machine_effect_v1(command_arg text,context_arg jsonb,input_arg jsonb,expected_head uuid,next_head uuid,apply_effect boolean) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,allura AS $$
DECLARE i allura.local_installation;s allura.local_sessions;a allura.local_accounts;d allura.device_owners;b allura.local_machine_bindings;c allura.machine_credentials;r allura.local_identity_receipts;required text[];k text;actions text[];expiry timestamptz;target uuid;credential uuid;group_arg text;workspace_arg uuid;generation_arg bigint;digest bytea;operation uuid;result jsonb;now_at timestamptz:=clock_timestamp();BEGIN
 i:=allura.local_ready_v1(true);
 IF i.security_head IS DISTINCT FROM expected_head OR i.security_sequence>=9007199254740991 THEN RAISE EXCEPTION 'identity_conflict';END IF;
 required:=CASE command_arg WHEN 'machine_enroll' THEN ARRAY['groupId','workspaceId','label','ceiling','expiresAt','consent','operationKey','machineId','credentialId','credentialDigest','publicDigest'] WHEN 'machine_rotate' THEN ARRAY['machineId','expectedGeneration','operationKey','consent','credentialId','credentialDigest','publicDigest'] WHEN 'machine_revoke' THEN ARRAY['machineId','operationKey','publicDigest'] ELSE NULL END;
 IF command_arg='machine_enroll' AND input_arg->>'expiresAt'='until-revoked' THEN
  required:=required||ARRAY['instanceDigest','ownerAccount','installation','observedAt','searchConsent'];
  IF jsonb_typeof(input_arg->'instanceDigest') IS DISTINCT FROM 'string'
     OR input_arg->>'instanceDigest' !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(input_arg->'searchConsent') IS DISTINCT FROM 'boolean'
     THEN RAISE EXCEPTION 'identity_invalid'; END IF;
 END IF;
 IF required IS NULL OR jsonb_typeof(input_arg) IS DISTINCT FROM 'object' OR jsonb_typeof(context_arg) IS DISTINCT FROM 'object' OR octet_length(input_arg::text)>8192 OR octet_length(context_arg::text)>8192 OR NOT input_arg ?& required OR (SELECT count(*) FROM jsonb_object_keys(input_arg))<>cardinality(required) OR (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(context_arg) key) IS DISTINCT FROM ARRAY['csrfHex','sessionDigest'] THEN RAISE EXCEPTION 'identity_invalid';END IF;
 FOREACH k IN ARRAY required LOOP IF input_arg->k='null'::jsonb THEN RAISE EXCEPTION 'identity_invalid';END IF;END LOOP;
 FOREACH k IN ARRAY ARRAY['machineId','operationKey','credentialId'] LOOP IF input_arg ? k AND (jsonb_typeof(input_arg->k) IS DISTINCT FROM 'string' OR input_arg->>k!~'^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$') THEN RAISE EXCEPTION 'identity_invalid';END IF;END LOOP;
 FOREACH k IN ARRAY ARRAY['publicDigest','credentialDigest'] LOOP IF input_arg ? k AND (jsonb_typeof(input_arg->k) IS DISTINCT FROM 'string' OR input_arg->>k!~'^[a-f0-9]{64}$') THEN RAISE EXCEPTION 'identity_invalid';END IF;END LOOP;
 IF jsonb_typeof(context_arg->'csrfHex') IS DISTINCT FROM 'string' OR context_arg->>'csrfHex'!~'^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'identity_unauthorized';END IF;
 s:=allura.local_session_v1(context_arg,true);SELECT * INTO a FROM allura.local_accounts WHERE id=s.account_id;
 IF input_arg ? 'instanceDigest' AND (input_arg->>'ownerAccount' IS DISTINCT FROM a.id::text
    OR input_arg->>'installation' IS DISTINCT FROM i.installation_id::text
    OR i.origin<>'https://allura.home.arpa:8443'
    OR jsonb_typeof(input_arg->'observedAt') IS DISTINCT FROM 'number'
    OR extract(epoch FROM clock_timestamp())*1000-(input_arg->>'observedAt')::numeric NOT BETWEEN 0 AND 15000)
   THEN RAISE EXCEPTION 'identity_denied'; END IF;
 operation:=(input_arg->>'operationKey')::uuid;digest:=decode(input_arg->>'publicDigest','hex');target:=(input_arg->>'machineId')::uuid;
 SELECT * INTO r FROM allura.local_identity_receipts WHERE installation_id=i.installation_id AND actor_principal_id=s.principal_id AND command=command_arg AND operation_key=operation;
 IF r.id IS NOT NULL THEN IF r.request_digest<>digest
    OR (command_arg='machine_enroll' AND (r.public_result->'instanceDigest' IS DISTINCT FROM input_arg->'instanceDigest'
        OR (input_arg ? 'instanceDigest' AND (r.public_result->'ceiling' IS DISTINCT FROM input_arg->'ceiling'
           OR r.public_result->'approvedSearch' IS DISTINCT FROM input_arg->'searchConsent'))
        OR r.group_id IS DISTINCT FROM input_arg->>'groupId' OR r.workspace_id::text IS DISTINCT FROM input_arg->>'workspaceId'))
    OR (command_arg<>'machine_enroll' AND r.public_result->>'machineId' IS DISTINCT FROM target::text) THEN RAISE EXCEPTION 'identity_conflict';END IF;RETURN jsonb_build_object('replay',true,'result',r.public_result||jsonb_build_object('secretUnavailable',true));END IF;
 IF command_arg='machine_enroll' THEN
  group_arg:=input_arg->>'groupId';workspace_arg:=(input_arg->>'workspaceId')::uuid;actions:=ARRAY(SELECT jsonb_array_elements_text(input_arg->'ceiling'));generation_arg:=1;
  IF input_arg->>'expiresAt'='until-revoked' THEN
   IF NOT EXISTS(SELECT FROM allura.local_enrollments e WHERE e.installation_id=i.installation_id
        AND e.account_id=s.account_id AND e.principal_id=s.principal_id AND e.method='installer-proof')
      THEN RAISE EXCEPTION 'identity_denied'; END IF;
   IF (group_arg,workspace_arg) IS DISTINCT FROM ('allura-system'::text,'__PINNED_SYSTEM_WORKSPACE__'::uuid)
      AND allura.local_project_scope_v1(i,s.principal_id,group_arg,workspace_arg) IS DISTINCT FROM true
      THEN RAISE EXCEPTION 'identity_denied'; END IF;
   IF EXISTS(SELECT FROM allura.local_identity_receipts WHERE installation_id=i.installation_id
       AND command='machine_enroll' AND outcome='committed'
       AND public_result->>'instanceDigest'=input_arg->>'instanceDigest')
      THEN RAISE EXCEPTION 'identity_conflict'; END IF;
   expiry:='infinity'::timestamptz;
  ELSE
   expiry:=(input_arg->>'expiresAt')::timestamptz;
   IF NOT isfinite(expiry) OR expiry>clock_timestamp()+interval '30 days' THEN RAISE EXCEPTION 'identity_invalid'; END IF;
  END IF;
  IF input_arg->'consent'<>'true'::jsonb OR jsonb_typeof(input_arg->'label') IS DISTINCT FROM 'string' OR octet_length(input_arg->>'label') NOT BETWEEN 1 AND 80 OR input_arg->>'label'~'[[:cntrl:]]' OR jsonb_typeof(input_arg->'ceiling') IS DISTINCT FROM 'array' OR NOT allura.local_actions_valid_v1(actions,false) OR NOT actions<@ARRAY['memory:capture','memory:read']::text[] OR NOT 'memory:read'=ANY(actions) OR expiry<=clock_timestamp() THEN RAISE EXCEPTION 'identity_invalid';END IF;
 ELSE
  SELECT * INTO d FROM allura.device_owners WHERE device_id=target;SELECT * INTO b FROM allura.local_machine_bindings WHERE device_id=target;
  IF d.device_id IS NULL OR b.device_id IS NULL OR b.owner_account_id<>a.id OR b.installation_id<>i.installation_id OR d.owner_id<>s.principal_id THEN RAISE EXCEPTION 'identity_not_found';END IF;
  group_arg:=d.group_id;workspace_arg:=d.workspace_id;SELECT * INTO c FROM allura.machine_credentials WHERE id=d.current_credential_id;actions:=c.actions;expiry:=c.expires_at;generation_arg:=d.generation;
  IF command_arg='machine_rotate' AND NOT isfinite(expiry) AND (
     allura.local_lifetime_receipt_v1(i,d,b) IS NULL
     OR (group_arg<>'allura-system' AND allura.local_project_scope_v1(i,d.owner_id,group_arg,workspace_arg) IS DISTINCT FROM true)
     OR (c.principal_id,c.group_id,c.workspace_id) IS DISTINCT FROM (target,group_arg,workspace_arg)
     OR c.client_bound OR c.oauth_bound OR b.resource<>i.origin OR d.owner_issuer<>s.issuer OR d.owner_subject<>s.subject)
    THEN RAISE EXCEPTION 'identity_denied'; END IF;
  IF command_arg='machine_rotate' AND (input_arg->'consent'<>'true'::jsonb OR jsonb_typeof(input_arg->'expectedGeneration') IS DISTINCT FROM 'number' OR input_arg->>'expectedGeneration'!~'^[1-9][0-9]*$' OR (input_arg->>'expectedGeneration')::numeric>9007199254740991 OR d.generation<>(input_arg->>'expectedGeneration')::bigint OR d.generation>=9007199254740991 OR d.revoked OR c.revoked OR b.installation_epoch<>i.epoch OR b.owner_security_revision<>a.security_revision OR expiry<=clock_timestamp()) THEN RAISE EXCEPTION 'identity_conflict';END IF;
 END IF;
 IF command_arg<>'machine_revoke' AND (NOT coalesce(actions<@allura.local_machine_ceiling_v1(s.principal_id,group_arg,workspace_arg),false) OR NOT EXISTS(SELECT FROM allura.local_recovery_kits WHERE account_id=a.id AND security_revision=a.security_revision AND state='active') OR (command_arg='machine_rotate' AND NOT coalesce(actions<@allura.local_machine_ceiling_v1(target,group_arg,workspace_arg),false))) THEN RAISE EXCEPTION 'identity_denied';END IF;
 -- Recheck in both preflight and write, after authorization under the same
 -- security head. Existing devices remain manageable even above a lowered limit.
 IF command_arg='machine_enroll' THEN
  IF apply_effect THEN
   -- Serialize the final check and insert with an operator policy change.
   PERFORM 1 FROM allura.local_machine_policy WHERE installation_id=i.installation_id FOR SHARE;
  END IF;
  IF EXISTS(SELECT FROM allura.local_machine_capacity_v1(i,s) WHERE occupied>=allowed)
   THEN RAISE EXCEPTION 'identity_limited'; END IF;
 END IF;
 IF apply_effect THEN
  IF command_arg='machine_enroll' THEN
   INSERT INTO allura.principals(id,kind) VALUES(target,'device');INSERT INTO allura.memberships(group_id,principal_id) VALUES(group_arg,target);
   INSERT INTO allura.workspace_grants(group_id,workspace_id,principal_id,role,issuer,policy_version,explicit_actions) VALUES(group_arg,workspace_arg,target,'viewer',s.principal_id,'explicit-v2',actions);
  END IF;
  IF command_arg='machine_revoke' THEN UPDATE allura.device_owners SET revoked=true WHERE device_id=target;UPDATE allura.machine_credentials SET revoked=true WHERE principal_id=target;
  ELSE
   credential:=(input_arg->>'credentialId')::uuid;
   IF command_arg='machine_rotate' THEN UPDATE allura.machine_credentials SET revoked=true WHERE principal_id=target;generation_arg:=generation_arg+1;END IF;
   INSERT INTO allura.machine_credentials(id,principal_id,digest,group_id,workspace_id,actions,expires_at) VALUES(credential,target,decode(input_arg->>'credentialDigest','hex'),group_arg,workspace_arg,actions,expiry);
   IF command_arg='machine_enroll' THEN
    INSERT INTO allura.device_owners(device_id,group_id,workspace_id,owner_id,owner_issuer,owner_subject,current_credential_id) VALUES(target,group_arg,workspace_arg,s.principal_id,s.issuer,s.subject,credential);
    INSERT INTO allura.local_machine_bindings(device_id,installation_id,installation_epoch,owner_account_id,owner_security_revision,audience,resource,label) VALUES(target,i.installation_id,i.epoch,a.id,a.security_revision,'allura-local-machine-v1',i.origin,input_arg->>'label');
   ELSE UPDATE allura.device_owners SET current_credential_id=credential,generation=generation_arg WHERE device_id=target;END IF;
  END IF;
 ELSIF command_arg='machine_rotate' THEN generation_arg:=generation_arg+1;
 END IF;
 result:=jsonb_build_object('contract','allura-local-machine-v1','machineId',target,'generation',generation_arg,'outcome',CASE command_arg WHEN 'machine_enroll' THEN 'enrolled' WHEN 'machine_rotate' THEN 'rotated' ELSE 'revoked' END,'expiresAt',CASE WHEN isfinite(expiry) THEN allura.local_iso_v1(expiry) ELSE 'until-revoked' END);
 IF input_arg ? 'instanceDigest' THEN
   result:=result||jsonb_build_object('instanceDigest',input_arg->>'instanceDigest',
     'ceiling',actions,'approvedSearch',input_arg->'searchConsent');
 END IF;
 IF apply_effect THEN
  INSERT INTO allura.local_identity_receipts(id,installation_id,actor_principal_id,actor_class,command,operation_key,request_digest,subject_account_id,group_id,workspace_id,security_sequence,previous_head,outcome,public_result,created_at) VALUES(next_head,i.installation_id,s.principal_id,'human',command_arg,operation,digest,a.id,group_arg,workspace_arg,i.security_sequence+1,i.security_head,'committed',result,now_at);
  UPDATE allura.local_installation SET security_sequence=security_sequence+1,security_head=next_head,revision=revision+1 WHERE singleton;
 END IF;RETURN jsonb_build_object('replay',false,'result',result,'commandDigest',encode(digest,'hex'));
END $$;

CREATE OR REPLACE FUNCTION allura.local_machine_review_enroll_v1(cmd text,ctx jsonb,input jsonb,head uuid,next_head uuid,writing boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,allura AS $$
DECLARE result jsonb;
BEGIN
 IF cmd='machine_enroll' AND input->>'expiresAt'='until-revoked' THEN
  IF input ? 'searchConsent' THEN RAISE EXCEPTION 'identity_invalid'; END IF;
  input:=input||jsonb_build_object('searchConsent',input ? 'approvedSearch');
 END IF;
 IF input ? 'approvedSearch' AND (cmd IS DISTINCT FROM 'machine_enroll' OR input->'approvedSearch' IS DISTINCT FROM 'true'::jsonb) THEN
  RAISE EXCEPTION 'identity_invalid';
 END IF;
 result:=allura.local_machine_effect_v1(cmd,ctx,input-'approvedSearch',head,next_head,writing);
 IF writing AND input ? 'approvedSearch' AND (result->>'replay')::boolean IS FALSE THEN
  INSERT INTO allura.local_approved_search_devices(device_id,enrollment_receipt) VALUES ((input->>'machineId')::uuid,next_head);
 END IF;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION allura.local_machine_review_enroll_v1(text,jsonb,jsonb,uuid,uuid,boolean) FROM PUBLIC,allura_app,allura_identity_app;

CREATE OR REPLACE FUNCTION allura.local_machine_workspace_effect_v1(cmd text,ctx jsonb,args jsonb,head uuid,next_head uuid,writing boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,allura AS $$
DECLARE
  i allura.local_installation; s allura.local_sessions; d allura.device_owners;
  b allura.local_machine_bindings; c allura.machine_credentials; prior allura.local_identity_receipts;
  g text:=args->>'groupId'; w uuid:=(args->>'workspaceId')::uuid; target uuid:=(args->>'machineId')::uuid;
  op uuid:=(args->>'operationKey')::uuid; digest bytea:=decode(args->>'publicDigest','hex');
  keys text[]:=ARRAY['groupId','workspaceId','machineId','operationKey','publicDigest','expectedGeneration'];
  actions text[]; result jsonb;
BEGIN
  IF cmd NOT IN ('machine_grant','machine_ungrant') OR cmd IS NULL THEN RAISE EXCEPTION 'identity_invalid'; END IF;
  IF cmd='machine_grant' THEN
    keys:=keys||ARRAY['ceiling','consent'];
    IF args ? 'approvedSearch' THEN keys:=array_append(keys,'approvedSearch'); END IF;
    IF args->'consent' IS DISTINCT FROM 'true'::jsonb
       OR (args ? 'approvedSearch' AND args->'approvedSearch' IS DISTINCT FROM 'true'::jsonb)
       OR jsonb_typeof(args->'ceiling') IS DISTINCT FROM 'array'
       THEN RAISE EXCEPTION 'identity_invalid'; END IF;
    actions:=ARRAY(SELECT jsonb_array_elements_text(args->'ceiling'));
    IF NOT allura.local_actions_valid_v1(actions,false) OR NOT actions<@ARRAY['memory:read','memory:capture']::text[]
       OR NOT 'memory:read'=ANY(actions) THEN RAISE EXCEPTION 'identity_invalid'; END IF;
  END IF;
  IF jsonb_typeof(args) IS DISTINCT FROM 'object' OR NOT args ?& keys
     OR args - keys <> '{}'::jsonb OR octet_length(args::text)>8192
     OR g IS NULL OR w IS NULL OR target IS NULL OR op IS NULL OR octet_length(digest) IS DISTINCT FROM 32
     OR args->>'expectedGeneration' IS NULL OR jsonb_typeof(args->'expectedGeneration') IS DISTINCT FROM 'number'
     OR args->>'expectedGeneration' !~ '^[1-9][0-9]{0,15}$'
     OR NOT ctx ?& ARRAY['csrfHex','sessionDigest'] OR ctx - ARRAY['csrfHex','sessionDigest'] <> '{}'::jsonb
     OR jsonb_typeof(ctx->'csrfHex') IS DISTINCT FROM 'string' OR ctx->>'csrfHex' !~ '^[a-f0-9]{64}$'
     THEN RAISE EXCEPTION 'identity_invalid'; END IF;

  i:=allura.local_ready_v1(true);
  IF i.security_head IS DISTINCT FROM head OR i.security_sequence>=9007199254740991 THEN RAISE EXCEPTION 'identity_conflict'; END IF;
  s:=allura.local_session_v1(ctx,true);
  SELECT * INTO d FROM allura.device_owners WHERE device_id=target AND owner_id=s.principal_id;
  SELECT * INTO b FROM allura.local_machine_bindings WHERE device_id=target AND owner_account_id=s.account_id AND installation_id=i.installation_id;
  IF d.device_id IS NULL OR b.device_id IS NULL THEN RAISE EXCEPTION 'identity_not_found'; END IF;
  SELECT * INTO prior FROM allura.local_identity_receipts WHERE installation_id=i.installation_id
    AND actor_principal_id=s.principal_id AND command=cmd AND operation_key=op;
  IF FOUND THEN
    IF prior.request_digest IS DISTINCT FROM digest OR prior.group_id IS DISTINCT FROM g OR prior.workspace_id IS DISTINCT FROM w
       OR prior.public_result->>'machineId' IS DISTINCT FROM target::text THEN RAISE EXCEPTION 'identity_conflict'; END IF;
    RETURN jsonb_build_object('replay',true,'result',prior.public_result);
  END IF;
  IF (g,w)=(d.group_id,d.workspace_id) OR d.generation<>(args->>'expectedGeneration')::numeric
     OR d.generation>=9007199254740991 THEN RAISE EXCEPTION 'identity_conflict'; END IF;
  IF cmd='machine_grant' THEN
    SELECT * INTO c FROM allura.machine_credentials WHERE id=d.current_credential_id AND principal_id=target;
    IF NOT isfinite(c.expires_at) THEN
      IF c.expires_at IS DISTINCT FROM 'infinity'::timestamptz OR d.group_id='allura-system'
        OR allura.local_lifetime_receipt_v1(i,d,b) IS NULL
        OR allura.local_project_scope_v1(i,d.owner_id,g,w) IS DISTINCT FROM true
        OR (c.group_id,c.workspace_id) IS DISTINCT FROM (d.group_id,d.workspace_id)
        OR c.client_bound OR c.oauth_bound OR b.resource<>i.origin OR d.owner_issuer<>s.issuer OR d.owner_subject<>s.subject
        THEN RAISE EXCEPTION 'identity_denied'; END IF;
    END IF;
    IF d.revoked OR c.id IS NULL OR c.revoked OR c.expires_at<=clock_timestamp()
       OR b.installation_epoch<>i.epoch OR b.owner_security_revision<>s.security_revision
       OR NOT EXISTS(SELECT FROM allura.principals WHERE id=target AND kind='device' AND active)
       OR NOT actions<@c.actions OR NOT coalesce(actions<@allura.local_machine_ceiling_v1(s.principal_id,g,w),false)
       OR NOT EXISTS(SELECT FROM allura.local_workspace_metadata WHERE group_id=g AND workspace_id=w
          AND (kind<>'personal' OR owner_principal_id=s.principal_id))
       OR NOT EXISTS(SELECT FROM allura.local_recovery_kits WHERE account_id=s.account_id AND security_revision=s.security_revision AND state='active')
       THEN RAISE EXCEPTION 'identity_denied'; END IF;
  END IF;
  IF EXISTS(SELECT FROM allura.local_machine_workspace_grants WHERE device_id=target AND group_id=g AND workspace_id=w)
     = (cmd='machine_grant') THEN RAISE EXCEPTION 'identity_conflict'; END IF;
  result:=jsonb_build_object('contract','allura-local-machine-v1','machineId',target,'groupId',g,'workspaceId',w,
      'generation',d.generation+1,'outcome',CASE WHEN cmd='machine_grant' THEN 'granted' ELSE 'ungranted' END);
  IF cmd='machine_grant' THEN
    result:=result||jsonb_build_object('ceiling',to_jsonb(actions),'approvedSearch',args ? 'approvedSearch');
    IF NOT isfinite(c.expires_at) THEN
      result:=result||jsonb_build_object('instanceDigest',allura.local_lifetime_receipt_v1(i,d,b)->>'instanceDigest');
    END IF;
  END IF;
  IF writing THEN
    -- Proposal authors require a durable (group, principal) identity row. This
    -- inactive row exists only for that foreign key and conveys no tenant access.
    IF cmd='machine_grant' THEN
      INSERT INTO allura.memberships(group_id,principal_id,active) VALUES(g,target,false)
        ON CONFLICT (group_id,principal_id) DO NOTHING;
    END IF;
    UPDATE allura.device_owners SET generation=generation+1 WHERE device_id=target;
    INSERT INTO allura.local_identity_receipts(id,installation_id,actor_principal_id,actor_class,command,operation_key,request_digest,
      subject_account_id,group_id,workspace_id,security_sequence,previous_head,outcome,public_result)
    VALUES(next_head,i.installation_id,s.principal_id,'human',cmd,op,digest,s.account_id,g,w,i.security_sequence+1,head,'committed',result);
    UPDATE allura.local_installation SET security_sequence=security_sequence+1,security_head=next_head,revision=revision+1 WHERE singleton;
  END IF;
  RETURN jsonb_build_object('replay',false,'result',result,'commandDigest',encode(digest,'hex'));
END $$;
REVOKE ALL ON FUNCTION allura.local_machine_workspace_effect_v1(text,jsonb,jsonb,uuid,uuid,boolean) FROM PUBLIC,allura_app,allura_identity_app;

CREATE OR REPLACE FUNCTION allura.local_machine_grants_v1(context_arg jsonb,input_arg jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,allura AS $$
DECLARE
  i allura.local_installation; b allura.local_machine_bindings; d allura.device_owners;
  c allura.machine_credentials; a allura.local_accounts; ceiling text[]; scoped_actions text[];
  g text:=input_arg->>'groupId'; w uuid; enrollment jsonb; project boolean:=false;
BEGIN
  i:=allura.local_ready_v1(false);
  IF jsonb_typeof(context_arg) IS DISTINCT FROM 'object' OR jsonb_typeof(input_arg) IS DISTINCT FROM 'object'
    OR octet_length(context_arg::text)>8192 OR octet_length(input_arg::text)>8192
    OR (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(context_arg-'observation') key) IS DISTINCT FROM ARRAY['audience','credentialDigest','resource']
    OR (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(input_arg) key) IS DISTINCT FROM ARRAY['groupId','workspaceId']
    OR jsonb_typeof(context_arg->'credentialDigest') IS DISTINCT FROM 'string' OR context_arg->>'credentialDigest' !~ '^[a-f0-9]{64}$'
    OR context_arg->>'audience' IS DISTINCT FROM 'allura-local-machine-v1' OR context_arg->>'resource' IS DISTINCT FROM i.origin
    OR jsonb_typeof(input_arg->'workspaceId') IS DISTINCT FROM 'string'
    OR input_arg->>'workspaceId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN RAISE EXCEPTION 'identity_unauthorized'; END IF;
  w:=(input_arg->>'workspaceId')::uuid;
  SELECT * INTO c FROM allura.machine_credentials WHERE digest=decode(context_arg->>'credentialDigest','hex')
    AND NOT revoked AND NOT client_bound AND NOT oauth_bound AND expires_at>clock_timestamp();
  SELECT * INTO d FROM allura.device_owners WHERE device_id=c.principal_id AND current_credential_id=c.id AND NOT revoked
    AND generation BETWEEN 1 AND 9007199254740991 AND group_id=c.group_id AND workspace_id=c.workspace_id;
  SELECT * INTO b FROM allura.local_machine_bindings WHERE device_id=d.device_id;
  SELECT * INTO a FROM allura.local_accounts WHERE id=b.owner_account_id;
  IF c.id IS NULL OR d.device_id IS NULL OR b.device_id IS NULL OR a.id IS NULL
    OR b.installation_id<>i.installation_id OR b.installation_epoch<>i.epoch OR b.owner_security_revision<>a.security_revision
    OR a.installation_id<>i.installation_id OR a.principal_id<>d.owner_id OR d.owner_issuer<>'urn:allura:local:'||i.installation_id::text
    OR d.owner_subject<>a.id::text OR NOT allura.local_account_valid_v1(a.id) OR b.resource<>i.origin OR b.audience<>context_arg->>'audience'
    OR NOT EXISTS(SELECT FROM allura.local_recovery_kits WHERE account_id=a.id AND security_revision=a.security_revision AND state='active')
    OR NOT EXISTS(SELECT FROM allura.principals WHERE id=d.device_id AND kind='device' AND active)
    OR NOT c.actions<@ARRAY['memory:capture','memory:read']::text[] OR array_position(c.actions,NULL) IS NOT NULL
    THEN RAISE EXCEPTION 'identity_unauthorized'; END IF;
  IF NOT isfinite(c.expires_at) THEN
    enrollment:=allura.local_lifetime_receipt_v1(i,d,b);
    IF enrollment IS NULL THEN RAISE EXCEPTION 'identity_unauthorized'; END IF;
    -- The native credential alone is insufficient. Recheck the server's
    -- request-scoped issuer observation on every native operation.
    IF context_arg->'observation' IS DISTINCT FROM jsonb_build_object(
        'instanceDigest',enrollment->>'instanceDigest','machineId',d.device_id,'generation',d.generation,
        'installation',i.installation_id,'ownerAccount',a.id,'observedAt',context_arg#>'{observation,observedAt}')
      OR jsonb_typeof(context_arg#>'{observation,observedAt}') IS DISTINCT FROM 'number'
      OR extract(epoch FROM clock_timestamp())*1000-(context_arg#>>'{observation,observedAt}')::numeric NOT BETWEEN 0 AND 15000
      THEN RAISE EXCEPTION 'identity_unauthorized'; END IF;
    project:=d.group_id<>'allura-system';
    IF project THEN
      IF allura.local_project_scope_v1(i,d.owner_id,g,w) IS DISTINCT FROM true
        THEN RAISE EXCEPTION 'identity_unauthorized'; END IF;
    ELSIF (g,w) IS DISTINCT FROM (d.group_id,d.workspace_id)
       OR EXISTS(SELECT FROM allura.local_machine_workspace_grants WHERE device_id=d.device_id)
       THEN RAISE EXCEPTION 'identity_unauthorized'; END IF;
  ELSIF context_arg ? 'observation' THEN RAISE EXCEPTION 'identity_unauthorized';
  END IF;
  IF (g,w)=(d.group_id,d.workspace_id) THEN
    scoped_actions:=allura.local_machine_ceiling_v1(d.device_id,g,w);
  ELSE
    SELECT ARRAY(SELECT jsonb_array_elements_text(gr.ceiling)) INTO scoped_actions
    FROM allura.local_machine_workspace_grants gr
    JOIN allura.local_identity_receipts r ON r.id=gr.receipt_id
    WHERE gr.device_id=d.device_id AND gr.group_id=g AND gr.workspace_id=w
      AND (NOT project OR (r.installation_id=i.installation_id AND r.subject_account_id=b.owner_account_id
        AND r.actor_class='human' AND r.actor_principal_id=d.owner_id AND r.outcome='committed'
        AND r.security_sequence<=i.security_sequence AND r.public_result->>'instanceDigest'=enrollment->>'instanceDigest'
        AND r.public_result->>'groupId'=g AND r.public_result->>'workspaceId'=w::text
        AND (r.public_result->>'generation')::bigint<=d.generation));
  END IF;
  SELECT ARRAY(SELECT DISTINCT action COLLATE "C" FROM unnest(c.actions) action
    WHERE action=ANY(scoped_actions) AND action=ANY(allura.local_machine_ceiling_v1(d.owner_id,g,w))
    ORDER BY action COLLATE "C") INTO ceiling;
  IF NOT 'memory:read'=ANY(ceiling) OR c.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'identity_unauthorized'; END IF;
  RETURN jsonb_build_object('contract','allura-local-machine-v1','machineId',d.device_id,'kind','device','groupId',g,
    'workspaceId',w,'generation',d.generation,'expiresAt',CASE WHEN isfinite(c.expires_at) THEN allura.local_iso_v1(c.expires_at) ELSE 'until-revoked' END,'ceiling',ceiling,
    'audience',b.audience,'resource',b.resource,'availableNow',jsonb_build_array('capability-read'),
    'unavailable',jsonb_build_array('memory','review','sharing','administration'))
    || CASE WHEN NOT isfinite(c.expires_at) THEN jsonb_build_object('approvedSearch',allura.local_scope_search_consent_v1(d.device_id,g,w))
       ELSE '{}'::jsonb END;
END $$;

-- Show effective actions to the owner without exposing any credential or
-- presenting stored permissions as current after a withdrawal or policy change.
CREATE FUNCTION allura.local_project_display_v1(i allura.local_installation,d allura.device_owners,
 c allura.machine_credentials,g text,w uuid,actions jsonb,status text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,allura AS $$
 SELECT CASE WHEN status='current' AND actions ? 'memory:read' AND 'memory:read'=ANY(c.actions)
    AND ((g,w)=('allura-system'::text,'__PINNED_SYSTEM_WORKSPACE__'::uuid)
       OR allura.local_project_scope_v1(i,d.owner_id,g,w))
    AND EXISTS(SELECT FROM allura.principals WHERE id=d.device_id AND kind='device' AND active)
   THEN to_jsonb(ARRAY(SELECT action FROM unnest(c.actions) action
     WHERE actions ? action AND action=ANY(allura.local_machine_ceiling_v1(d.owner_id,g,w))
       AND (action<>'memory:capture' OR NOT coalesce((allura.local_policy_head_v1(g,w,d.device_id)->>'activeDenySave')::boolean,false))))
   ELSE '[]'::jsonb END
$$;
REVOKE ALL ON FUNCTION allura.local_project_display_v1(allura.local_installation,allura.device_owners,allura.machine_credentials,text,uuid,jsonb,text)
 FROM PUBLIC,allura_app,allura_identity_app;

CREATE OR REPLACE FUNCTION allura.local_machine_read_v1(command_arg text,context_arg jsonb,input_arg jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,allura AS $$
DECLARE result jsonb; devices jsonb; capacity jsonb; i allura.local_installation; s allura.local_sessions;
BEGIN
  result:=allura.local_machine_read_native_v1(command_arg,context_arg,input_arg);
  IF command_arg='machines' THEN
    i:=allura.local_ready_v1(false);
    s:=allura.local_session_v1(context_arg);
    SELECT to_jsonb(policy) INTO capacity FROM allura.local_machine_capacity_v1(i,s) policy;
    -- The native status also reports invalid credentials as revoked. Only
    -- revoking the device itself releases the binding.
    SELECT coalesce(jsonb_agg(item||
      CASE WHEN NOT isfinite(c.expires_at) THEN jsonb_build_object('instanceDigest',enrollment->>'instanceDigest',
        'ceiling',allura.local_project_display_v1(i,d,c,d.group_id,d.workspace_id,item->'ceiling',item->>'status'))
        ELSE '{}'::jsonb END ||jsonb_build_object(
      'occupiesSlot',NOT d.revoked,
      'expiresAt',CASE WHEN isfinite(c.expires_at) THEN allura.local_iso_v1(c.expires_at) ELSE 'until-revoked' END,
      'credentialCeiling',c.actions,'grants',(
        SELECT coalesce(jsonb_agg(jsonb_build_object('groupId',gr.group_id,'workspaceId',gr.workspace_id,
          'ceiling',effective,'approvedSearch',gr.approved_search AND effective ? 'memory:read')
          ORDER BY gr.group_id,gr.workspace_id),'[]'::jsonb)
        FROM allura.local_machine_workspace_grants gr
        CROSS JOIN LATERAL (SELECT CASE WHEN NOT isfinite(c.expires_at) THEN
          allura.local_project_display_v1(i,d,c,gr.group_id,gr.workspace_id,gr.ceiling,item->>'status')
          ELSE gr.ceiling END AS effective) rights
        WHERE gr.device_id=d.device_id
      )) ORDER BY position),'[]'::jsonb) INTO devices
    FROM jsonb_array_elements(result->'machines') WITH ORDINALITY AS m(item,position)
    JOIN allura.device_owners d ON d.device_id=(item->>'machineId')::uuid
    JOIN allura.machine_credentials c ON c.id=d.current_credential_id
    JOIN allura.local_machine_bindings b ON b.device_id=d.device_id
    CROSS JOIN LATERAL (SELECT CASE WHEN NOT isfinite(c.expires_at)
      THEN allura.local_lifetime_receipt_v1(i,d,b) END AS enrollment) binding;
    IF EXISTS(SELECT FROM jsonb_array_elements(devices) row_data
       WHERE row_data->>'expiresAt'='until-revoked' AND row_data->>'instanceDigest' IS NULL)
      THEN RAISE EXCEPTION 'identity_unavailable'; END IF;
    result:=result||jsonb_build_object('machines',devices,'capacity',capacity);
    IF EXISTS(SELECT FROM allura.local_enrollments e WHERE e.installation_id=i.installation_id
      AND e.account_id=s.account_id AND e.principal_id=s.principal_id AND e.method='installer-proof') THEN
      result:=result||jsonb_build_object('installerEligible',true);
    END IF;
  END IF;
  RETURN result;
END $$;
