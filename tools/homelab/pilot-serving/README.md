# Serve a prepared pilot with protected keys

The pilot image expects its TLS material under `/state` and atomically replaces `/state/security/anchor.json`. Use `serving_state_mounts(state)` in the dashboard launcher's Docker create arguments. Run it while the candidate state is quiescent, after the operator finishes preparing the state. The function validates mount inputs using directory metadata and never reads key contents.

This layout preserves the host journal path across restarts, replacement and recovery. The serving UID can read both keys. A read-only state mount protects the TLS key. A read-only file mount protects the HMAC key within the writable journal directory. Operator proof files there are masked. Keep the serving root filesystem read-only, remove all Linux capabilities, and use no-new-privileges. The operator continues to use its separately authorized writable state mount.

## Retire trusted laptop sessions

Use the qualified pilot image containing the local identity operator and migrations, on the same host as the database and installation state. Schedule the original cutover as a security change. Active trusted-laptop sessions will require a new ordinary login. Ordinary sessions retain their existing 12-hour absolute limit and 30-minute idle limit.

1. Close external ingress, suspend automatic dashboard restarts and stop every dashboard for this installation. Keep the selected database running. Preserve a matched, quiescent database and state backup in the approved backup location.
2. Supply the existing serving and operator credentials through the environment using `ALLURA_IDENTITY_DATABASE_URL` and `ALLURA_INIT_DATABASE_URL`. Both URLs must point to the same local database. Apply the fence to the intended installation.

   ```sh
   python3 session_policy.py --state "$candidate_state" --image "$qualified_image_digest" \
     --database-container "$database_container_id"
   ```

3. Drop the operator credential from the serving environment. Run the same command with `--verify-only`. Create a protected dashboard, test ordinary sign-in and expiry through the dashboard, then reopen ingress.

The operator acquires the existing exclusive service lease, checks the migration manifest against the image and reconciles the signed security journal. One transaction marks this installation’s unrevoked trusted sessions revoked, validates a table constraint that forbids any active trusted session, and appends a provisioner receipt to the existing security chain. Retrying the command checks the existing receipt and constraint. The old binary retains its required function privileges. The database rejects its attempt to issue a trusted session even when the old setting is supplied. The supported launcher omits the setting, so its login form offers ordinary sign-in.

## Roll back or restore offline

Keep ingress closed and suspend restart policies **before** changing a database volume or application state. A running legacy container can serve a pre-cutover snapshot as soon as its database returns. Restore the matching database and application state together with the dashboard stopped. Run the operator command above against the restored pair and require `--verify-only` to pass before starting the old image. A snapshot taken before cutover needs the full operator command. An older database paired with a different journal must remain offline until the existing recovery procedure reconciles them. Retain the current volume for literal fallback after accepting public writes.

The standalone launcher checks the policy before creating the container and on every launch or restart, before the server can bind. Use the launcher and policy file from the same reviewed revision. The trusted launcher pins the SHA-256 of the policy bytes. The operator and both launch paths check that digest before handing the file to Docker. Each operator invocation and each new dashboard process checks the mounted bytes again and executes the verified in-memory copy. An edited or missing file holds startup before the dashboard binds. Keep the reviewed launcher, the immutable image selection, and Docker administration under operator control. A policy change requires an accompanying digest review and dashboard recreation. Recreate the dashboard with the supported launcher when rolling back images. An archived original container may still show its historical trusted-login option, and its database will deny that request.

## Create a candidate from a qualified image

Use a Linux Docker engine on the same host as the launcher and candidate state. The launcher’s metadata checks and Docker’s bind sources must resolve to the same files. Use the serving process's environment. Provide the current database URL through the existing credential mechanism. The launcher passes its variable name directly to Docker. It also forwards the configured dashboard origin, Access issuer and audience, and local meaning provider when present. The database container supplies the network namespace and the loopback port publication.

```sh
python3 pilot_serving_mounts.py --state "$candidate_state" --name "$candidate_name" \
  --image "$qualified_image_digest" --database-container "$database_container_id" \
  --search-mode semantic
```

This command creates a stopped container and prints its ID. The deployment operator owns startup and readiness checks on the candidate, rollback, and ingress. Select `--search-mode literal` when rehearsing fallback. For an approved persistent server, `--restart-unless-stopped` preserves the pilot's restart policy. Changes to keys or operator proof files require stopping and recreating the dashboard with the new protected mounts.

## Existing pilot launcher

`release.patch` adapts the versioned F2 operator layout. In a fresh operator working copy with the launcher's usual dependencies and checked release inputs, place `pilot_serving_mounts.py` and `session-policy.js` next to `release.py`, then apply the patch with `patch --batch --forward --fuzz=0 -p1 < /path/to/release.patch`. Check the complete diff before rehearsal. The patched `serve()` consumes the protected options for initial candidate startup, public activation and literal fallback. The archive requires a previously fenced original before rehearsal or cutover. It applies the policy only to its clone. Its pre-exposure recovery starts the original database, checks the fence with the dashboard stopped and only then starts the original services. A failed check leaves the dashboard offline. Apply the operator command separately to a restored original under closed ingress. The original release's backup, promotion and readiness checks still apply.

For other candidate launchers, use the same helper on every serving path. With a new synthetic installation, verify authenticated TLS before and after a real identity transition, confirm that key writes, replacement and unlink fail as the serving process, then recreate the dashboard using the persisted journal.

## Codex memory traffic on pilot 052

The pilot source is separate from this launcher. In a clean private checkout of
`747e54d519cc9215c7e8088e3c02ee75c3356e25`, check and apply the reviewed delta
before qualifying a new image. Set `pilot_tools` to this directory's absolute path.

```sh
test "$(git rev-parse HEAD)" = 747e54d519cc9215c7e8088e3c02ee75c3356e25 &&
  git apply --check "$pilot_tools/codex-memory.patch" &&
  git apply "$pilot_tools/codex-memory.patch" &&
  sh foundation/scripts/with-toolchain.sh bun test ./tests/local-identity.test.ts
```

Use the normal source, release, review and deployment checks for the resulting
revision. The focused test uses synthetic persistence. Neither applying a patch
nor passing a variable changes an existing image.

On the protected launcher, supply `ALLURA_CODEX_MACHINE_CREDENTIALS` as a comma-separated
list of private bindings from verified Codex enrollments. Each binding consists
of the canonical lowercase v4 device UUID, a colon and the lowercase SHA-256 hex
digest of the exact UTF-8 Authorization header value including the Bearer prefix
without a newline. Never print headers, identifiers or digests. The fingerprint
selects a separate verification queue, including for the first request.
Use dedicated devices only. All clients sharing the same enrolled credential
have the same identity. Never supply tokens, account names or workspace IDs.
Omitting the variable gives no exemptions. Invalid entries prevent startup.
Recreate the dashboard when this list changes, including after rotation or replacement.

Only a configured fingerprint with the matching authenticated device ID
returned for the requested group and workspace selects the exemption. Those devices have no per-minute allowance on MCP and
capability reads. Other devices retain 60 requests per minute each, separate
from interactive sessions. After 60 failed ordinary proofs per peer in one
minute, only recognized ordinary proofs for that peer and scope can attempt fresh
verification until reset. Dedicated credentials have separate failure protection
for each requested scope. No saved proof grants access. Bounded queues and request deadlines
still apply. Reconcile uncertain writes by their original operation key.

Before cutover, exercise mixed calls beyond 120 and concurrent requests on the
qualified isolated candidate, including an independent agent and login on the
same peer. Verify a denied workspace and a revoked credential, then check the
approved running image and scoped readback after deployment. For rollback,
restore the prior qualified image using the protected launcher and existing
session fence, with the variable omitted.

The historical F2 `release.patch` does not supply the Codex list. Use the standalone
protected launcher described above for this candidate.

## Separate legacy HTTP gateway

`legacy-memory.patch` targets the canonical HTTP gateway and auth/budget files of
the private `845ddf3718b7` image only. Do not apply this patch to pilot 052.
The legacy operator setting `ALLURA_CODEX_MCP_CREDENTIALS` accepts comma-separated
pairs of an exact credential row ID, a colon and the lowercase
SHA-256 hex digest of the canonical UTF-8 Authorization header value (the Bearer
prefix, one space, and the token, without a newline). Retain the issuer's
`tok_` prefix on lowercase UUIDs. A bare lowercase UUID matches only a row
stored without a prefix. Provision it through private service
configuration. Never print header values, credential IDs or digests. Select only
dedicated, single-tenant, workspace-bound MCP token credentials with memory
read/write scopes. Omit this setting for no exemptions. Rotate its bindings
with credentials and restart through the legacy deployment process.

Only a matching header on the MCP route can defer the IP check. Authentication
still runs on every request. The ordinary IP check applies to failed or
mismatched credentials. The handler binds an isolated budget to the verified
write capability. It records duration and retains the other budget checks.
Do not disable the global limiter or budget enforcement.

Use a disposable copy of the legacy application's `src` tree, with no secrets or
live environment. From the copy's root, run the following focused checks with
Bun 1.3.14. The test mocks persistence, hash verification, session storage and
external dependencies. It exercises the auth policy, limiter and budget adapter,
and checks the gateway source wiring. Full gateway acceptance requires the
complete reviewed legacy application and its integration suite.

```sh
git apply --check "$pilot_tools/legacy-memory.patch" &&
  git apply "$pilot_tools/legacy-memory.patch" &&
  cp "$pilot_tools/legacy-memory.test.ts" . &&
  printf '%s\n' '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}' > tsconfig.json &&
  bun test ./legacy-memory.test.ts
```
