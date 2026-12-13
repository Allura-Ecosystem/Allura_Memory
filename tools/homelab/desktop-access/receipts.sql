-- Reviewed migration for the original issuer only. Never run at dashboard startup.
BEGIN;
CREATE SCHEMA desktop_issuer;
REVOKE ALL ON SCHEMA desktop_issuer FROM PUBLIC;
GRANT USAGE ON SCHEMA desktop_issuer TO allura_app;
CREATE TABLE desktop_issuer.receipts (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  receipt uuid NOT NULL UNIQUE,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  administrator text NOT NULL,
  group_id text NOT NULL CHECK (group_id='allura-system'),
  workspace_id text NOT NULL,
  FOREIGN KEY(group_id,workspace_id) REFERENCES public.workspaces(group_id,workspace_id),
  agent_name text NOT NULL CHECK (agent_name ~ '^[a-z0-9][a-z0-9_-]{1,80}$'),
  original text NOT NULL REFERENCES public.mcp_tokens(id),
  previous text NOT NULL UNIQUE REFERENCES public.mcp_tokens(id),
  replacement text UNIQUE REFERENCES public.mcp_tokens(id),
  operation text NOT NULL CHECK (operation IN ('replace','revoke')),
  CHECK ((operation='replace') = (replacement IS NOT NULL))
);
ALTER TABLE desktop_issuer.receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_issuer.receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON desktop_issuer.receipts FROM PUBLIC, allura_app;
GRANT SELECT, INSERT ON desktop_issuer.receipts TO allura_app;
CREATE POLICY desktop_tenant ON desktop_issuer.receipts TO allura_app
  USING (group_id=current_setting('app.current_group_id',true))
  WITH CHECK (group_id=current_setting('app.current_group_id',true));
COMMIT;
