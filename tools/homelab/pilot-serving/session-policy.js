// Runs inside the qualified pilot image so the operator uses its anchor and transaction protocol.
import { SQL } from "bun";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const imageModule = (name) => import(pathToFileURL(process.cwd() + "/src/" + name + ".ts").href);
const command = "retire_trusted_laptop_sessions";
function requireState(value) {
  if (!value) throw new Error("session policy check failed");
}

async function readFence(tx) {
  const [row] = await tx`SELECT contype = 'c' AND convalidated AND
    pg_get_expr(conbin, conrelid, true) = 'NOT trusted_laptop OR revoked_at IS NOT NULL' AS valid
    FROM pg_catalog.pg_constraint WHERE conrelid = 'allura.local_sessions'::regclass
    AND conname = 'local_no_active_trusted_laptop'`;
  if (row) requireState(row.valid);
  return Boolean(row);
}

async function readManifest(tx, config) {
  const [row] = await tx`SELECT allura.local_identity_manifest_v1() AS manifest`;
  const m = row.manifest;
  requireState(m.installationId === config.installationId && m.origin === config.origin &&
    m.profileDigest === config.profileDigest && m.phase === "active" && m.restoreState === "ready");
  return m;
}

async function apply(owner, config) {
  const { LocalSecurityAnchor } = await imageModule("local-identity-anchor");
  const { withReservedIdentityTransaction } = await imageModule("local-identity-persistence");
  const { readMigrationManifest } = await imageModule("persistence");
  const { publicDigest } = await imageModule("local-identity-contract");
  const anchor = await LocalSecurityAnchor.load(config.securityDirectory);
  const conn = await owner.reserve();
  let after, cancelIntent, workRolledBack = false, discarded = false;
  const digest = publicDigest(command, [config.installationId]);
  try {
    const [lease] = await conn`SELECT current_user = 'postgres' AND rolsuper AS owner,
      pg_try_advisory_lock(1095520850, 2) AS offline FROM pg_roles WHERE rolname = current_user`;
    requireState(lease.owner && lease.offline);
    await withReservedIdentityTransaction(conn, () => { discarded = true; anchor.hold(); }, async tx => {
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SELECT pg_advisory_xact_lock(20861026)`;
      await tx`SELECT pg_advisory_xact_lock(1095520850, 1)`;
      await tx`SELECT singleton FROM allura.local_installation WHERE singleton FOR UPDATE`;
      const before = await readManifest(tx, config);
      const n = before.migrations.length;
      requireState([44, 45, 46, 47, 48, 49, 51, 52, 53].includes(n));
      const expected = await readMigrationManifest(...[36,37,38,39,40,41,42,43,44,45,46,47,48,49,51,52,53].map(v => v <= n));
      requireState(expected.length === n && expected.every(({version, digest}, k) =>
        before.migrations[k].version === version && before.migrations[k].digest === digest));
      const [roles] = await tx`SELECT NOT has_database_privilege('allura_app', current_database(), 'CONNECT')
        AND NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database() AND usename = 'allura_app')
        AND NOT EXISTS (SELECT FROM pg_proc WHERE pronamespace = 'allura'::regnamespace
          AND has_function_privilege('allura_app', oid, 'EXECUTE')) AS fenced`;
      requireState(roles.fenced);
      const head = { installationId:before.installationId, epoch:before.epoch,
        sequence:before.sequence, head:before.head, committedAt:before.committedAt };
      await anchor.reconcile(head, {id:head.head, sequence:head.sequence,
        command:before.receiptCommand, commandDigest:before.receiptDigest});
      const [prior] = await tx`SELECT EXISTS (SELECT FROM allura.local_identity_receipts
        WHERE installation_id = ${head.installationId}::uuid AND command = ${command}
        AND actor_class = 'provisioner' AND outcome = 'committed'
        AND request_digest = decode(${digest}, 'hex')) AS committed`;
      const installed = await readFence(tx);
      requireState(installed === prior.committed);
      if (installed) return;

      await tx`UPDATE allura.local_sessions s SET revoked_at = clock_timestamp()
        FROM allura.local_accounts a WHERE a.installation_id = ${head.installationId}::uuid
        AND (a.id, a.principal_id) = (s.account_id, s.principal_id)
        AND s.trusted_laptop AND s.revoked_at IS NULL`;
      await tx`ALTER TABLE allura.local_sessions ADD CONSTRAINT local_no_active_trusted_laptop
        CHECK (NOT trusted_laptop OR revoked_at IS NOT NULL)`;
      requireState(await readFence(tx));
      after = {...head, sequence:head.sequence + 1, head:randomUUID(), committedAt:new Date().toISOString()};
      await tx`INSERT INTO allura.local_identity_receipts (id, installation_id, actor_class, command,
        request_digest, security_sequence, previous_head, outcome, public_result, created_at)
        VALUES (${after.head}::uuid, ${head.installationId}::uuid, 'provisioner', ${command},
          decode(${digest}, 'hex'), ${after.sequence}, ${head.head}::uuid, 'committed',
          '{"trustedSessions":"retired"}'::jsonb, ${after.committedAt}::timestamptz)`;
      await tx`UPDATE allura.local_installation SET security_sequence = ${after.sequence},
        security_head = ${after.head}::uuid, revision = revision + 1 WHERE singleton`;
      cancelIntent = await anchor.intent(head, after.head, digest);
    }, () => { workRolledBack = true; });
    if (after) await anchor.finalize(after, digest);
  } catch (err) {
    if (workRolledBack && cancelIntent) await cancelIntent();
    throw err;
  } finally {
    if (!discarded) {
      try { await conn`SELECT pg_advisory_unlock(1095520850, 2)`; } finally { conn.release(); }
    }
  }
}

let sql;
try {
  const mode = process.argv[2];
  requireState(["apply", "verify"].includes(mode));
  const { parseLocalIdentityConfig } = await imageModule("core-config");
  const path = "/state/config.json";
  const st = await lstat(path);
  requireState(st.isFile() && st.size <= 65536);
  const config = parseLocalIdentityConfig(await Bun.file(path).json(),
    {ALLURA_IDENTITY_DATABASE_URL:process.env.ALLURA_IDENTITY_DATABASE_URL});
  requireState(config.securityDirectory === "/state/security");
  let url = config.databaseUrl;
  if (mode === "apply") {
    const owner = new URL(process.env.ALLURA_INIT_DATABASE_URL);
    const app = new URL(url);
    requireState(owner.protocol === app.protocol && owner.host === app.host && owner.pathname === app.pathname &&
      owner.username === "postgres" && owner.password && !owner.search && !owner.hash);
    url = owner.href;
  }
  sql = new SQL(url, {max:1, connectionTimeout:5});
  if (mode === "apply") {
    await apply(sql, config);
  } else {
    await sql.begin(async tx => {
      await tx`SET TRANSACTION READ ONLY`;
      await readManifest(tx, config);
      requireState(await readFence(tx));
    });
  }
  console.log("Trusted-session fence " + (mode === "apply" ? "applied" : "verified"));
} catch {
  console.error("Trusted-session fence unavailable. Keep the dashboard and ingress stopped.");
  process.exitCode = 1;
} finally {
  if (sql) await sql.close();
}
