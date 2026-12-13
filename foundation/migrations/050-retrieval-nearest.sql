-- Compare the whole permitted population before transferring a bounded shortlist
-- to the native scorer. Keep historical reader signatures and grants intact.
CREATE FUNCTION allura.retrieval_nearest_vectors(
  g text, w uuid, iv text, query_values jsonb, include_history boolean,
  include_events boolean, n integer
) RETURNS TABLE(id uuid, content text, created_at timestamptz, metadata jsonb, embedding real[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,allura AS $$
DECLARE
  contract record;
  needle real[];
  actor uuid;
  read_all_events boolean;
BEGIN
  IF allura.context_allows(g,w,'memory:read') IS NOT TRUE THEN RAISE EXCEPTION 'forbidden'; END IF;
  -- Preserve the restricted application's underlying read grants, including
  -- operator revocation, when using the model-specific definer reader.
  IF NOT has_table_privilege('allura_app','allura.semantic_versions','SELECT')
     OR NOT has_table_privilege('allura_app','allura.semantic_heads','SELECT')
     OR NOT has_table_privilege('allura_app','allura.source_vectors','SELECT')
     OR (include_events AND NOT has_function_privilege('allura_app','allura.retrieval_event_vectors(text,uuid,integer,text)','EXECUTE'))
    THEN RAISE insufficient_privilege; END IF;
  SELECT * INTO STRICT contract FROM allura.embedding_contract(iv);
  IF n IS NULL OR n NOT BETWEEN 1 AND 101 OR include_history IS NULL OR include_events IS NULL
     OR jsonb_typeof(query_values) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'invalid'; END IF;
  IF jsonb_array_length(query_values) <> contract.dimensions THEN RAISE EXCEPTION 'invalid'; END IF;
  SELECT array_agg(value::real ORDER BY ord) INTO needle
    FROM jsonb_array_elements_text(query_values) WITH ORDINALITY q(value,ord);
  IF EXISTS (SELECT FROM unnest(needle) q WHERE q IS NULL OR q IN ('NaN'::real,'Infinity'::real,'-Infinity'::real))
     OR abs(sqrt((SELECT sum(q::double precision*q) FROM unnest(needle) q))-1)>0.001 THEN
    RAISE EXCEPTION 'invalid';
  END IF;
  actor := current_setting('allura.principal',true)::uuid;
  read_all_events := include_events AND allura.additional_action(g,w,'evidence:read');

  RETURN QUERY
  WITH nearest AS MATERIALIZED (
    SELECT v.source_id,v.source_kind,v.embedding,
           (SELECT sum(x::double precision*y)/sqrt(sum(x::double precision*x))
              FROM unnest(v.embedding,needle) AS pairs(x,y)) AS similarity
      FROM allura.source_vectors v
     WHERE v.group_id=g AND v.workspace_id=w AND v.index_version=iv
       AND v.model_id=contract.model_id AND v.model_revision=contract.model_revision AND v.dimensions=contract.dimensions
       -- Correlated scalar point reads use complete keys. This avoids a
       -- workspace-sized nested scan for every vector on freshly imported data.
       AND CASE v.source_kind
         WHEN 'semantic' THEN (
           SELECT (SELECT include_history OR (h.current_version_id=s.id AND h.lifecycle='current')
                     FROM allura.semantic_heads h
                    WHERE h.group_id=g AND h.workspace_id=w AND h.knowledge_id=s.knowledge_id)
             FROM allura.semantic_versions s WHERE s.group_id=g AND s.workspace_id=w AND s.id=v.source_id)
         WHEN 'event' THEN include_events AND (
           SELECT e.kind='capture' AND (e.actor_id=actor OR read_all_events) AND jsonb_typeof(e.payload->'content')='string'
             FROM allura.events e WHERE e.group_id=g AND e.workspace_id=w AND e.id=v.source_id)
       END
     -- The positive query norm is constant. Stored norm has a tolerance.
     ORDER BY similarity DESC,v.source_id
     LIMIT n
  )
  SELECT hit.source_id,detail.content,detail.created_at,detail.metadata,hit.embedding
    FROM nearest hit
    CROSS JOIN LATERAL (
      SELECT s.content,s.created_at,jsonb_build_object('kind','semantic','approval','approved','knowledgeId',s.knowledge_id,
             'version',s.version,'lifecycle',CASE WHEN h.current_version_id=s.id THEN h.lifecycle ELSE 'superseded' END) AS metadata
        FROM allura.semantic_versions s
        JOIN allura.semantic_heads h USING(group_id,workspace_id,knowledge_id)
       WHERE hit.source_kind='semantic' AND s.group_id=g AND s.workspace_id=w AND s.id=hit.source_id
      UNION ALL
      SELECT e.payload->>'content',e.created_at,jsonb_build_object('kind','evidence','approval','unapproved','actorId',e.actor_id)
        FROM allura.events e WHERE hit.source_kind='event' AND e.group_id=g AND e.workspace_id=w AND e.id=hit.source_id
    ) detail
  -- Preserve the distance order for the caller's bounded lookahead.
  ORDER BY hit.similarity DESC,hit.source_id;
END $$;
REVOKE ALL ON FUNCTION allura.retrieval_nearest_vectors(text,uuid,text,jsonb,boolean,boolean,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION allura.retrieval_nearest_vectors(text,uuid,text,jsonb,boolean,boolean,integer) TO allura_app;

CREATE FUNCTION allura.retrieval_missing_vector(g text,w uuid,iv text,include_history boolean,include_events boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,allura AS $$
DECLARE contract record; actor uuid; read_all_events boolean;
BEGIN
  IF allura.context_allows(g,w,'memory:read') IS NOT TRUE THEN RAISE EXCEPTION 'forbidden'; END IF;
  -- Preserve the restricted application's underlying read grants, including
  -- operator revocation, when using the model-specific definer reader.
  IF NOT has_table_privilege('allura_app','allura.semantic_versions','SELECT')
     OR NOT has_table_privilege('allura_app','allura.semantic_heads','SELECT')
     OR NOT has_table_privilege('allura_app','allura.source_vectors','SELECT')
     OR (include_events AND NOT has_function_privilege('allura_app','allura.retrieval_event_vectors(text,uuid,integer,text)','EXECUTE'))
    THEN RAISE insufficient_privilege; END IF;
  SELECT * INTO STRICT contract FROM allura.embedding_contract(iv);
  actor := current_setting('allura.principal',true)::uuid;
  read_all_events := include_events AND allura.additional_action(g,w,'evidence:read');
  RETURN EXISTS (
    SELECT FROM allura.semantic_versions s
    WHERE s.group_id=g AND s.workspace_id=w AND (
        SELECT include_history OR (h.current_version_id=s.id AND h.lifecycle='current')
        FROM allura.semantic_heads h WHERE h.group_id=g AND h.workspace_id=w AND h.knowledge_id=s.knowledge_id)
      AND (SELECT true FROM allura.source_vectors v WHERE v.group_id=g AND v.workspace_id=w
        AND v.source_kind='semantic' AND v.source_id=s.id AND v.index_version=iv
        AND v.model_id=contract.model_id AND v.model_revision=contract.model_revision AND v.dimensions=contract.dimensions) IS NOT TRUE
  ) OR (include_events AND EXISTS (
    SELECT FROM allura.events e
    WHERE e.group_id=g AND e.workspace_id=w AND e.kind='capture' AND jsonb_typeof(e.payload->'content')='string'
      AND (e.actor_id=actor OR read_all_events) AND (SELECT true
        FROM allura.source_vectors v WHERE v.group_id=g AND v.workspace_id=w AND v.source_kind='event'
          AND v.source_id=e.id AND v.index_version=iv AND v.model_id=contract.model_id
          AND v.model_revision=contract.model_revision AND v.dimensions=contract.dimensions) IS NOT TRUE
  ));
END $$;
REVOKE ALL ON FUNCTION allura.retrieval_missing_vector(text,uuid,text,boolean,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION allura.retrieval_missing_vector(text,uuid,text,boolean,boolean) TO allura_app;
