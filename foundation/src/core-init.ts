import { SQL } from 'bun';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { verifyCoreRelease } from './core-release.ts';
import { applyMigrations, MIGRATION_LOCK } from './persistence.ts';

// PostgreSQL 16 SCRAM-SHA-256 storage format (RFC 5802/7677). The input
// is already restricted to lowercase ASCII hex. DDL receives only a verifier.
function scramVerifier(password: string): string {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, 4096, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest('base64');
  const serverKey = createHmac('sha256', salted).update('Server Key').digest('base64');
  salted.fill(0);
  clientKey.fill(0);
  return 'SCRAM-SHA-256$4096:' + salt.toString('base64') + '$' + storedKey + ':' + serverKey;
}

async function main() {
  const deadline = setTimeout(() => {
    console.error(JSON.stringify({outcome:'unavailable',reason:'core_initialization_timeout'}));
    process.exit(1);
  }, 30000);
  let owner: SQL | undefined;
  try {
    const paired = process.argv.length === 5 && process.argv[2] === '--private';
    if ((!paired && process.argv.length !== 2) || Bun.version !== '1.3.14') { throw new Error(); }
    const release = await verifyCoreRelease(fileURLToPath(new URL('..', import.meta.url)));
    if (paired && !['src/private-plan.ts','src/core-private-init.ts','src/authentication.ts','src/authority.ts'].every(file=>Object.hasOwn(release.inputs,file))) { throw new Error(); }
    const {requireDatabaseTarget, requireStartupPassword} = await import('./core-startup.ts');
    const supplied = process.env.ALLURA_INIT_DATABASE_URL, password = process.env.ALLURA_INIT_APP_PASSWORD;
    if (!supplied || !password || !/^[a-f0-9]{64}$/.test(password)) { throw new Error(); }
    const url = new URL(supplied);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username !== 'postgres' || !url.password || url.search || url.hash || !/^\/[a-z][a-z0-9_]{0,62}$/.test(url.pathname) ||
      ['/postgres','/template0','/template1'].includes(url.pathname) || password === decodeURIComponent(url.password)) {
      throw new Error();
    }
    const startup = requireStartupPassword(process.env.ALLURA_INIT_STARTUP_PASSWORD, password, decodeURIComponent(url.password));
    const install = paired ? await (await import('./core-private-init.ts')).preparePrivateInstall(process.argv[3]!,process.argv[4]!) : undefined;
    owner = new SQL(url.href, {max: 1, connectionTimeout: 5});
    // Occupancy must reflect commits made while either advisory lock was pending.
    await owner.begin('ISOLATION LEVEL READ COMMITTED', async tx => {
      await tx.unsafe("SET LOCAL search_path=pg_catalog; SET LOCAL statement_timeout='15000'; SET LOCAL lock_timeout='2000'");
      await requireDatabaseTarget(tx, url);
      await tx`SELECT pg_advisory_xact_lock(20861027)`;
      await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK}::bigint)`;
      const [existing] = await tx`SELECT
        NOT EXISTS(SELECT FROM pg_database WHERE datname=current_database() AND NOT datistemplate)
        OR EXISTS(SELECT FROM pg_largeobject_metadata)
        OR EXISTS(SELECT FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_')
        OR EXISTS(SELECT FROM pg_class WHERE relnamespace='public'::regnamespace)
        OR EXISTS(SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace)
        OR EXISTS(SELECT FROM pg_type WHERE typnamespace='public'::regnamespace)
        OR EXISTS(SELECT FROM pg_extension WHERE extname<>'plpgsql')
        OR EXISTS(SELECT FROM pg_roles WHERE rolname IN ('allura_app','allura_startup')) AS occupied`;
      if (existing?.occupied !== false) { throw new Error(); }
      await install?.verifyTarget(tx);
      // Role names are cluster-wide. Reserve both before migration 001 can
      // reuse any concurrently created account in a different database.
      await tx.unsafe(`CREATE ROLE allura_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
        CREATE ROLE allura_startup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
      if (await applyMigrations(tx) !== 'applied') { throw new Error(); }
      await tx.unsafe(`GRANT USAGE ON SCHEMA allura TO allura_startup;
        GRANT SELECT (version,digest) ON allura.schema_migrations TO allura_startup`);
      await install?.provision(tx);
      await tx.unsafe(`ALTER ROLE allura_startup LOGIN PASSWORD '${scramVerifier(startup)}'`);
      await tx.unsafe(`ALTER ROLE allura_app LOGIN PASSWORD '${scramVerifier(password)}'`);
      install?.current();
    });
    console.log(JSON.stringify(install?.receipt ?? {event:'initialized',knowledge:'empty',principals:'empty',authority:'none_provisioned'}));
  } catch {
    console.error(JSON.stringify({outcome:'unavailable',reason:'core_initialization_failed'}));
    process.exitCode=1;
  } finally {
    if (owner) { await owner.close().catch(()=>{}); }
    clearTimeout(deadline);
  }
}
if (import.meta.main) { await main(); }
