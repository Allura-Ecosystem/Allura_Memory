import { type SQL, type TransactionSQL } from 'bun';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAuthority, isAuthority, AuthorityError, type Authority, type AuthorityStore, type AuthorityRecord, type Scope, type Action } from './authority.ts';
import { type Identity, type MachineCredential } from './authentication.ts';

export const MIGRATION_LOCK = 20861026;
const migrationFiles = Object.freeze(['001-authority.sql', '002-access.sql', '003-capture.sql', '004-proposals.sql', '005-decisions.sql', '006-corrections.sql', '007-lifecycle.sql', '008-restoration.sql', '009-index.sql', '010-retrieval.sql', '011-federation.sql', '012-operations.sql', '013-device-authority.sql', '014-device-lifecycle.sql', '015-projection.sql', '016-bumblebee-configuration.sql', '017-bumblebee-leases.sql', '018-bumblebee-ingestion.sql', '019-app-modules.sql', '020-embedding-providers.sql', '021-client-authority.sql', '022-client-oauth.sql', '023-selected-version-sharing.sql', '024-selected-client.sql', '025-durable-runs.sql', '026-run-prepare.sql', '027-run-decision.sql', '028-run-resume.sql', '029-run-cancel.sql', '030-run-inspection.sql', '031-run-prepare-expiry.sql', '032-work-plane.sql', '033-work-plane-http-run8.sql', '034-work-plane-list.sql', '035-work-plane-create.sql']);
// SHA256 of ordered "filename digest\n" records for this release. Keep the
// SQL identity independent of source HEAD, dirty builds and package metadata.
const inventoryDigest = '281ce153a09affcd5533957b99adf50aa4296dc6a37d4c2ed9f00e5a652c5441';

export async function readMigrations(root = fileURLToPath(new URL('..', import.meta.url))) {
  const directory = join(root, 'migrations');
  const entries = (await readdir(directory)).sort();
  if (entries.length !== migrationFiles.length || entries.some((file, i) => file !== migrationFiles[i])) {
    throw new Error('migration inventory mismatch');
  }
  const migrations = await Promise.all(migrationFiles.map(async (file, i) => {
    const path = join(directory, file);
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.size > 2 * 1024 * 1024) { throw new Error('invalid migration'); }
    const bytes = await readFile(path);
    return { file, version: i + 1, digest: createHash('sha256').update(bytes).digest('hex'), source: bytes.toString('utf8') };
  }));
  const records = migrations.map(({file, digest}) => file + ' ' + digest + '\n').join('');
  if (createHash('sha256').update(records).digest('hex') !== inventoryDigest) { throw new Error('migration inventory mismatch'); }
  return migrations;
}

export async function migrate(owner: SQL): Promise<'applied' | 'unchanged'> {
  return owner.begin('ISOLATION LEVEL READ COMMITTED', applyMigrations);
}

export async function applyMigrations(tx: TransactionSQL): Promise<'applied' | 'unchanged'> {
  const migrations = await readMigrations();
  const [lock] = await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK}::bigint),
    current_setting('transaction_isolation') AS isolation`;
  if (lock?.isolation !== 'read committed') { throw new Error('migration isolation mismatch'); }
  await tx.unsafe('CREATE SCHEMA IF NOT EXISTS allura; REVOKE ALL ON SCHEMA allura FROM PUBLIC; CREATE TABLE IF NOT EXISTS allura.schema_migrations(version integer PRIMARY KEY, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())');
  let applied = false;
  for (const { version, source, digest } of migrations) {
    const existing = await tx`SELECT digest FROM allura.schema_migrations WHERE version=${version}`;
    if (existing.length) {
      if (existing[0].digest !== digest) { throw new Error('migration checksum mismatch'); }
    } else {
      await tx.unsafe(source);
      await tx`INSERT INTO allura.schema_migrations(version,digest) VALUES(${version},${digest})`;
      applied = true;
    }
  }
  return applied ? 'applied' : 'unchanged';
}

export class DatabaseStore implements AuthorityStore {
  constructor(private readonly sql: SQL) {}
  async selectedConnect(identity: Identity, scope: Scope): Promise<boolean> {
    if(identity.kind==='human'||identity.selected!==true){return false;}
    const [row]=await this.sql`SELECT allura.selected_lookup(${identity.credentialDigest},${identity.oauthResource??''}) AS credential`;const c=row?.credential;
    return !!c && c.revoked===false && c.principalId===identity.principalId && c.oauthClientId===identity.oauthClientId && c.groupId===scope.groupId && c.workspaceId===scope.workspaceId;
  }
  async resolveMember(identity: Identity, groupId: string): Promise<{ principalId: string; groupId: string; active: boolean } | null> {
    if (identity.kind !== 'human') { return null; }
    const [row] = await this.sql`SELECT allura.resolve_member(${identity.issuer},${identity.subject},${groupId}) AS member`;
    return row?.member ?? null;
  }
  async resolve(identity: Identity, scope: Scope): Promise<AuthorityRecord | null> {
    const human = identity.kind === 'human';
    const [row] = await this.sql`SELECT allura.resolve_authority(${human ? identity.issuer : ''},${human ? identity.subject : ''},${identity.kind},${human ? '' : identity.principalId},${human ? '' : identity.credentialDigest},${scope.groupId},${scope.workspaceId}) AS authority, allura.lookup_machine(${human ? '' : identity.credentialDigest}) AS credential`;
    if (!row?.authority) { return null; }
    return { ...row.authority, ...(human ? {} : { credentialActions: row.credential?.actions ?? [] }) } as AuthorityRecord;
  }
  async lookupMachine(digest: string): Promise<MachineCredential | null> {
    const [row] = await this.sql`SELECT CASE WHEN allura.selected_lookup(${digest},'') IS NOT NULL THEN allura.selected_lookup(${digest},'') ELSE allura.lookup_machine(${digest}) END AS credential`;
    return (row?.credential ?? null) as MachineCredential | null;
  }
}

// Trusted server boundary, not a public arbitrary-SQL API. Local settings are
// service assertions; clients never receive this connection or callback.
export async function scopedTransaction<T>(sql: SQL, identity: Identity, scope: Scope, action: Action, work: (tx: TransactionSQL) => Promise<T>, admitted?: Authority): Promise<T> {
  return sql.begin(async tx => {
    await tx`SELECT set_config('statement_timeout','5000',true),set_config('lock_timeout','2000',true),set_config('idle_in_transaction_session_timeout','5000',true)`;
    const store = new DatabaseStore(tx);
    // A review request may already have been admitted for a specific actor.
    // The issued authority can only narrow each current database resolution.
    const verify = (current: Authority) => {
      if (admitted !== undefined && (!isAuthority(admitted) || admitted.principalId !== current.principalId ||
          admitted.kind !== current.kind || admitted.action !== current.action ||
          admitted.groupId !== current.groupId || admitted.workspaceId !== current.workspaceId)) {
        throw new AuthorityError('forbidden');
      }
      return current;
    };
    const authority = verify(await resolveAuthority(identity, scope, action, store));
    await tx`SELECT allura.lock_authority(${authority.principalId}::uuid,${scope.groupId},${scope.workspaceId}::uuid)`;
    verify(await resolveAuthority(identity, scope, action, store));
    const human = identity.kind === 'human';
    await tx`SELECT set_config('allura.principal',${authority.principalId},true),set_config('allura.kind',${identity.kind},true),set_config('allura.group',${scope.groupId},true),set_config('allura.workspace',${scope.workspaceId},true),set_config('allura.action',${action},true),set_config('allura.issuer',${human ? identity.issuer : ''},true),set_config('allura.subject',${human ? identity.subject : ''},true),set_config('allura.credential',${human ? '' : identity.credentialDigest},true)`;
    const result = await work(tx);
    verify(await resolveAuthority(identity, scope, action, store));
    return result;
  });
}
export async function appendEvent(sql: SQL, identity: Identity, scope: Scope, payload: Record<string, unknown>): Promise<string> {
  const serialized = JSON.stringify(payload);
  if (!payload || Array.isArray(payload) || Buffer.byteLength(serialized) > 60000) { throw new AuthorityError('invalid'); }
  return scopedTransaction(sql, identity, scope, 'memory:capture', async tx => {
    const id = randomUUID();
    // Explicit id avoids INSERT RETURNING requiring raw-evidence SELECT rights.
    await tx`INSERT INTO allura.events(group_id,workspace_id,id,actor_id,kind,payload) VALUES(${scope.groupId},${scope.workspaceId}::uuid,${id}::uuid,current_setting('allura.principal')::uuid,'capture',${payload}::jsonb)`;
    return id;
  });
}
export type EvidenceRow = { id: string; actor_id: string; payload: Record<string, unknown>; created_at: Date };
export async function readEvents(sql: SQL, identity: Identity, scope: Scope, limit = 100): Promise<EvidenceRow[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) { throw new AuthorityError('invalid'); }
  return scopedTransaction(sql, identity, scope, 'evidence:read', async tx => {
    return await tx`SELECT id,actor_id,payload,created_at FROM allura.events WHERE group_id=${scope.groupId} AND workspace_id=${scope.workspaceId}::uuid ORDER BY created_at,id LIMIT ${limit}` as EvidenceRow[];
  });
}
