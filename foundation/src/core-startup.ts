import { SQL, type TransactionSQL } from 'bun';
import { MIGRATION_LOCK, readMigrations } from './persistence.ts';

export function requireStartupPassword(password: string | undefined, application: string, owner?: string): string {
  if (!password || !/^[0-9a-f]{64}$/.test(password) || password === application || password === owner) {
    throw new Error('startup_credentials_invalid');
  }
  return password;
}

// Use the actual connected identity even for initialization. A URL alone
// cannot tell us which server, database or effective role accepted the login.
export async function requireDatabaseTarget(tx: TransactionSQL, url: URL) {
  const [target] = await tx`SELECT current_database() AS name, session_user AS login, current_user AS role,
    pg_catalog.current_setting('server_version_num') AS version,
    pg_catalog.date_part('epoch',pg_catalog.pg_postmaster_start_time())::text AS started,
    pg_catalog.inet_server_addr()::text AS address, pg_catalog.inet_server_port() AS port`;
  if (!target || target.version !== '160015' || target.name !== url.pathname.slice(1) ||
      target.login !== url.username || target.role !== url.username || !target.started || !target.address || !target.port) {
    throw new Error('startup_target_invalid');
  }
  return target;
}

async function boundStartup(tx: TransactionSQL) {
  await tx.unsafe(`SET LOCAL search_path=pg_catalog; SET LOCAL row_security=off;
    SET LOCAL statement_timeout='5000'; SET LOCAL lock_timeout='2000';
    SET LOCAL idle_in_transaction_session_timeout='10000'`);
}

async function checkLogin(tx: TransactionSQL, url: URL) {
  const identity = await requireDatabaseTarget(tx, url);
  const [role] = await tx`SELECT current_setting('transaction_isolation')='read committed'
    AND current_setting('transaction_read_only')='on'
    AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb
      OR r.rolcreaterole OR r.rolreplication OR r.rolinherit)
    AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid)
    AND NOT EXISTS (SELECT FROM pg_database WHERE datdba=r.oid)
    AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspowner=r.oid)
    AND NOT EXISTS (SELECT FROM pg_class WHERE relowner=r.oid)
    AND NOT EXISTS (SELECT FROM pg_proc WHERE proowner=r.oid)
    AND NOT has_database_privilege(current_database(),'CREATE')
    AND NOT has_schema_privilege('allura','CREATE') AS restricted
    FROM pg_roles r WHERE r.rolname=current_user`;
  if (role?.restricted !== true) { throw new Error('startup_role_invalid'); }
  return identity;
}

async function checkLedger(tx: TransactionSQL) {
  // Reject a filtered, inherited, temporary or substituted relation before
  // selecting anything from it. Never retrieve content or the applied_at field.
  const [ledger] = await tx`WITH user_schemas AS (
      SELECT oid FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname<>'information_schema'
    ), accessible AS (
      SELECT oid FROM user_schemas WHERE has_schema_privilege(oid,'USAGE')
    ) SELECT c.relkind='r' AND c.relpersistence='p'
      AND NOT (c.relrowsecurity OR c.relforcerowsecurity OR c.relispartition OR c.relhasrules)
      AND NOT EXISTS (SELECT FROM pg_inherits WHERE inhparent=c.oid OR inhrelid=c.oid)
      AND EXISTS (SELECT FROM pg_attribute a JOIN pg_index i ON i.indrelid=a.attrelid
        WHERE a.attrelid=c.oid AND a.attname='version' AND a.atttypid='int4'::regtype AND a.attnotnull
          AND i.indisprimary AND i.indisvalid AND i.indnkeyatts=1 AND i.indkey[0]=a.attnum)
      AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=c.oid AND attname='digest'
        AND atttypid='text'::regtype AND attnotnull)
      AND has_schema_privilege(n.oid,'USAGE')
      AND NOT EXISTS (SELECT FROM user_schemas s WHERE has_schema_privilege(s.oid,'CREATE')
        OR has_schema_privilege(s.oid,'USAGE WITH GRANT OPTION'))
      AND has_column_privilege(c.oid,'version','SELECT') AND has_column_privilege(c.oid,'digest','SELECT')
      AND NOT EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
        AND a.attname NOT IN ('version','digest') AND has_column_privilege(c.oid,a.attnum,'SELECT'))
      AND NOT EXISTS (SELECT FROM pg_class t WHERE t.relnamespace IN (SELECT oid FROM accessible) AND t.relkind IN ('r','p','v','m','f')
        AND (has_table_privilege(t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege(t.oid,'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
          OR (t.oid<>c.oid AND has_any_column_privilege(t.oid,'SELECT'))))
      AND NOT EXISTS (SELECT FROM pg_class s WHERE s.relnamespace IN (SELECT oid FROM accessible)
        AND CASE WHEN s.relkind='S' THEN has_sequence_privilege(s.oid,'USAGE,SELECT,UPDATE') ELSE false END)
      AND NOT EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace IN (SELECT oid FROM accessible)
        AND has_function_privilege(p.oid,'EXECUTE'))
      AS valid
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='allura' AND c.relname='schema_migrations'`;
  if (ledger?.valid !== true) { throw new Error('startup_ledger_invalid'); }

  const expected = await readMigrations();
  const actual = await tx`SELECT version, CASE WHEN octet_length(digest)=64 THEN digest END AS digest
    FROM ONLY allura.schema_migrations ORDER BY version LIMIT ${expected.length + 1}`;
  if (actual.length !== expected.length || expected.some(({version, digest}, i) =>
    actual[i]?.version !== version || actual[i]?.digest !== digest)) {
    throw new Error('startup_migration_mismatch');
  }
}

export async function withVerifiedStartup(application: SQL, databaseUrl: string, password: string | undefined,
  listen: (app: TransactionSQL) => Promise<void>): Promise<void> {
  // parseCoreConfig has already validated this URL. No second endpoint or
  // independently supplied migration/ledger snapshot may select the target.
  const appUrl = new URL(databaseUrl);
  if (appUrl.username !== 'allura_app') { throw new Error('startup_target_invalid'); }
  const verifierUrl = new URL(appUrl);
  verifierUrl.username = 'allura_startup';
  verifierUrl.password = requireStartupPassword(password, decodeURIComponent(appUrl.password));
  const verifier = new SQL(verifierUrl.href, {max: 1, connectionTimeout: 5});
  try {
    await verifier.begin('ISOLATION LEVEL READ COMMITTED READ ONLY', async tx => {
      await boundStartup(tx);
      const [lock] = await tx`SELECT pg_try_advisory_xact_lock_shared(${MIGRATION_LOCK}::bigint) AS held,
        pg_backend_pid() AS pid`;
      if (lock?.held !== true) { throw new Error('startup_migration_busy'); }
      const identity = await checkLogin(tx, verifierUrl);
      await checkLedger(tx);
      await application.begin('ISOLATION LEVEL READ COMMITTED READ ONLY', async app => {
        await boundStartup(app);
        const [shared] = await app`SELECT pg_try_advisory_xact_lock_shared(${MIGRATION_LOCK}::bigint) AS held`;
        if (shared?.held !== true) { throw new Error('startup_migration_busy'); }
        const connected = await checkLogin(app, appUrl);
        // Docker's published port need not equal inet_server_port(). Confirm
        // both sessions see the same server and the same database-local lock.
        if (identity.started !== connected.started || identity.address !== connected.address || identity.port !== connected.port) {
          throw new Error('startup_target_invalid');
        }
        const [proof] = await app`SELECT (SELECT count(DISTINCT l.pid)=2 FROM pg_locks l JOIN pg_database d ON d.oid=l.database
          WHERE d.datname=current_database() AND l.pid IN (${lock.pid},pg_backend_pid()) AND l.locktype='advisory'
            AND l.classid=0 AND l.objid=${MIGRATION_LOCK}::oid AND l.objsubid=1
            AND l.mode='ShareLock' AND l.granted)
          AND NOT has_any_column_privilege('allura.schema_migrations','SELECT,INSERT,UPDATE,REFERENCES')
          AND NOT has_table_privilege('allura.schema_migrations','DELETE,TRUNCATE,TRIGGER') AS valid`;
        if (proof?.valid !== true) { throw new Error('startup_target_invalid'); }
        await listen(app);
      });
    });
  } finally {
    await verifier.close({timeout: 0});
  }
}
