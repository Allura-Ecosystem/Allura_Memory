// Runs only inside the local issuer, never in the dashboard or client bundle.
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';

export const clients = ['hermes', 'codex'] as const;
type Client = typeof clients[number];
type Owner = {installationId: string; accountId: string; principalId: string};
export type Binding = Owner & {
  keyDigest: string; agent: Record<Client, string>; administrator: string; workspace: string; original: Record<Client, string>;
};
export type Command = Owner & {
  action: 'inspect' | 'replace' | 'revoke'; client: Client; revision?: string;
};
type Row = Record<string, unknown>;
export type Query = (statement: string, args?: string[]) => Promise<Row[]>;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const group = 'allura-system';
function requireMatch(value: unknown): asserts value {
  if (!value) throw new Error('denied');
}
function one(rows: Row[]) {
  requireMatch(rows.length === 1);
  return rows[0]!;
}
export function checkBinding(b: Binding) {
  for (const id of [b.installationId, b.accountId, b.principalId, b.workspace]) {
    requireMatch(typeof id === 'string' && uuid.test(id));
  }
  requireMatch(typeof b.keyDigest === 'string' && /^[a-f0-9]{64}$/.test(b.keyDigest));
  requireMatch(typeof b.administrator === 'string' && /^[^\s\x00-\x1f]{1,200}$/.test(b.administrator)
    && b.administrator !== '__ADMIN__');
  for (const client of clients) {
    requireMatch(typeof b.agent[client] === 'string' && /^[a-z0-9][a-z0-9_-]{1,80}$/.test(b.agent[client]));
    const id = b.original[client];
    requireMatch(typeof id === 'string' && id.startsWith('tok_') && uuid.test(id.slice(4)));
  }
  requireMatch(b.agent.hermes !== b.agent.codex);
  requireMatch(b.original.hermes !== b.original['codex']);
}
export function authorize(b: Binding, c: Command) {
  checkBinding(b);
  requireMatch(c.installationId === b.installationId && c.accountId === b.accountId &&
    c.principalId === b.principalId && clients.includes(c.client));
  requireMatch(['inspect','replace','revoke'].includes(c.action));
  const fields = ['installationId','accountId','principalId','action','client'];
  if (c.action !== 'inspect') {
    fields.push('revision');
    requireMatch(typeof c.revision === 'string' && /^[0-9a-f]{64}$/.test(c.revision));
  }
  requireMatch(Object.keys(c).sort().join() === fields.sort().join());
}

// The caller wraps this entire function in one transaction. No caller-supplied SQL,
// workspace, scopes, account mapping, expiry, token reference or key material.
export async function operate(q: Query, b: Binding, c: Command, key: string) {
  authorize(b, c);
  requireMatch(typeof key === 'string' && key.length >= 16 && createHash('sha256').update(key).digest('hex') === b.keyDigest);
  const client = c.client, root = b.original[client];
  await q("SELECT set_config('app.current_group_id',$1,true)", [group]);
  // The tenant write policy reserves row locking for a different authority.
  // Fail immediately on concurrent tenant writes. Hold only until local commit.
  if (c.action !== 'inspect') {
    await q('LOCK TABLE public.tenants IN SHARE MODE NOWAIT');
    // A row lock cannot protect against a new token inserted by a different
    // issuer between the uniqueness check and commit. Fail on a busy writer.
    await q('LOCK TABLE public.mcp_tokens IN SHARE ROW EXCLUSIVE MODE NOWAIT');
  }
  one(await q(`SELECT m.id FROM public.memberships m
      JOIN public.tenants t ON t.group_id=m.group_id
      JOIN public.workspaces w ON w.group_id=m.group_id
      WHERE m.group_id=$1 AND m.user_id=$2 AND m.role='admin'
        AND m.removed_at IS NULL AND t.active AND w.workspace_id=$3
        AND w.lock_mode='normal' FOR SHARE OF m,w`, [group,b.administrator,b.workspace]));
  // Serialize both the first replacement and later requests on the original row.
  const scope = [group,b.workspace,b.agent[client]];
  one(await q(`SELECT id FROM public.mcp_tokens WHERE group_id=$1 AND workspace_id=$2
    AND agent_name=$3 AND id=$4 AND paired_device_id IS NULL FOR UPDATE`, [...scope,root]));
  const history = await q(`SELECT sequence, replacement, operation, receipt FROM desktop_issuer.receipts
    WHERE group_id=$1 AND workspace_id=$2 AND agent_name=$3 AND original=$4
    ORDER BY sequence DESC LIMIT 1`, [...scope,root]);
  const last = history[0];
  const recent = last ? {lastReceipt:last.receipt} : {};
  if (last?.operation === 'revoke') {
    requireMatch(c.action === 'inspect');
    return {client, state:'revoked', ...recent};
  }
  const current = last ? last.replacement : root;
  requireMatch(typeof current === 'string');
  const rows = await q(`SELECT id, revoked_at IS NOT NULL AS revoked,
        CASE WHEN expires_at IS NULL THEN 'persistent'
        WHEN expires_at<=clock_timestamp() THEN 'expired' ELSE 'dated' END AS state,
        paired_device_id IS NULL AND scopes @> ARRAY['memory:read','memory:write']::text[]
        AND cardinality(scopes)=2 AS permitted
      FROM public.mcp_tokens WHERE group_id=$1 AND workspace_id=$2 AND agent_name=$3
      AND (id=$4 OR revoked_at IS NULL) FOR UPDATE`, [...scope,current]);
  const token = one(rows);
  requireMatch(token.id === current && token.permitted === true);
  if (token.revoked === true) {
    requireMatch(c.action === 'inspect');
    return {client, state:'revoked', ...recent};
  }
  requireMatch(token.revoked === false);
  const revision = createHash('sha256').update(JSON.stringify([...scope,current,token.state])).digest('hex');
  if (c.action === 'inspect') return {client, state:token.state, revision, ...recent};
  if (c.revision !== revision) throw new Error('conflict');
  one(await q(`UPDATE public.mcp_tokens SET revoked_at=clock_timestamp()
    WHERE group_id=$1 AND workspace_id=$2 AND agent_name=$3 AND id=$4 AND revoked_at IS NULL
    RETURNING id`, [...scope,current]));
  let replacement: string | undefined, secret: string | undefined;
  if (c.action === 'replace') {
    // Match the legacy gateway's token namespace, prefix and keyed digest.
    secret = 'allura_mcp_' + randomBytes(32).toString('base64url');
    const hash = createHmac('sha256',key).update(secret).digest('hex');
    replacement = 'tok_' + randomUUID();
    one(await q(`INSERT INTO public.mcp_tokens
      (group_id,workspace_id,agent_name,id,token_prefix,token_hash,scopes,expires_at,created_by)
      VALUES ($1,$2,$3,$4,$5,$6,ARRAY['memory:read','memory:write']::text[],NULL,$7)
      RETURNING id`, [...scope,replacement,secret.slice(0,19),hash,b.administrator]));
  }
  const receipt = randomUUID();
  one(await q(`INSERT INTO desktop_issuer.receipts
    (group_id,workspace_id,agent_name,original,previous,replacement,operation,administrator,receipt)
    VALUES ($1,$2,$3,$4,$5,NULLIF($6,''),$7,$8,$9) RETURNING receipt`,
    [...scope,root,current,replacement ?? '',c.action,b.administrator,receipt]));
  return secret ? {client, state:'persistent', receipt, secret} : {client, state:'revoked',receipt};
}
