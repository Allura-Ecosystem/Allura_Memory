# Allura memory consumer — private prerelease 0.1.0-dev.1

Owner: Brooks. Contract: allura-consumer-v1, dated2026-10-27. Local rebuild, not published/deployed and not backward-compatible with the separately configured legacy tunnel. Pack receipt records exact source HEAD/input SHA256 and tarball SHA256; a HEAD without dirty-input digests is insufficient evidence. Runtime pins: Bun1.3.14, Node24.19.0; official MCP SDK1.32.2. Do not substitute a subscription/agent persona for authenticated machine authority.

## Storage and first use

All consumer capture writes use authenticated MCP memory_add at your explicitly configured /mcp endpoint. There is NO generic REST capture route. PostgreSQL stores append-only evidence/replay/receipts; capture is not semantic approval, scoring, or a generated proposal. Independent authorized human promotion remains required. Indexing is separately observable. External projection is not configured. Get/list default to current semantic versions; `get({kind:'receipt',id:receipt_id})` reads your exact capture receipt. These identifiers are not interchangeable. Search `status:'all'` explicitly includes eligible unapproved evidence, never other workspaces. Threshold is only an accepted future proposal-selection hint, never approval.

SDK: import {AlluraClient} from '@allura/memory-consumer'; construct with endpoint,groupId,workspaceId and an async token callback supplied by your secret manager. await client.connect(), then add/search/get/list/delete, finally close(). Inputs are typed; result data is a versioned record with server contract enforcement. invoke() retains the full MCP content/structured result for exact receipt bytes. No provider credential discovery, DevAuth or database access in this package.

CLI: allura-memory memory_add < request.json (likewise memory_search/get/list/delete). Request example: {"content":"An observed deployment fact","idempotency_key":"capture-unique-stable-key"}. Supply ALLURA_ENDPOINT (HTTPS URL ending /mcp with no query/credentials), ALLURA_GROUP_ID, ALLURA_WORKSPACE_ID, ALLURA_TOKEN through your approved environment/secret-injection mechanism, never command arguments. No default endpoint, production credential lookup or silent localhost fallback. ALLURA_ALLOW_LOOPBACK=1 permits only127.0.0.1/[::1] for an explicitly owned fixture. stdout is result JSON; disclosure/errors go to stderr. --help needs no credentials.

MCP stdio: configure the installed allura-memory-mcp executable with the same environment. It proxies the same five tools through official MCP transport; it cannot approve semantic memory or grant access. No runtime agent configuration is changed by installation. Human approval uses the separately authenticated same-origin server review API, not machine tools.

## Read-back: match the identifier to the result kind

Capture confirms durable evidence, not approved knowledge. Keep the response's `event_id` and `receipt_id` separately; neither is a semantic-version ID.

| What you have | Supported follow-up | What it proves |
| --- | --- | --- |
| Your capture response's `receipt_id` | `await client.get({id: receipt.receipt_id, kind: 'receipt'})` | The exact capture-time receipt, not the source text, current indexing health or approval. |
| A search hit with `kind: 'semantic'` | `await client.get({id: hit.id})` | The exact authorized semantic version under the current/history policy. Use `history: true` explicitly when reading authorized historical versions. |
| A search hit with `kind: 'evidence'` / capture `event_id` | Inspect `kind`, `approval` and `contentTruncated`; retain the source reference | A bounded evidence preview. These five tools do not expose a full evidence reader. Do not pass this ID to default get or invent `kind: 'evidence'`. |

For tool calls the request field is `id`, not `receipt_id`: `memory_get({id: capture.receipt_id, kind: 'receipt'})`. An evidence event or receipt ID sent to default semantic get returns `not_found`; this alone does not prove data loss. Receipt lookup is limited to the caller's own capture receipts and does not grant access to another principal's receipt. A receipt's `indexing` value is immutable capture-time state, not a live status probe.

`await client.search({query, status: 'all'})` explicitly includes eligible evidence as well as semantic results. Evidence content is limited to a 256-character preview; `contentTruncated: true` means omitted source text, not a retrieval failure. A match does not imply approval. A successful default search may return no results immediately after capture because no approved semantic version exists yet. Do not claim the full source was read from a truncated preview; request the source through an independently authorized path when the task needs it.

## Distinguish empty results from errors

Read the successful response's `outcome` and degradation information before interpreting `results`. A successful, non-degraded empty result means no eligible match for that request, not that the service failed or evidence was erased. The SDK throws `ConsumerError` for tool errors and transport uncertainty; inspect its sanitized `outcome` rather than converting every exception to `[]`:

- `not_found`: no disclosable record for that exact identifier/kind/current authority; check the identifier class without probing other principals.
- `forbidden` / `unauthenticated`: access was denied; do not broaden scope or switch credentials automatically.
- `invalid`, `conflict`, or `unavailable`: the request or service could not complete normally; these are not empty successful searches.
- `unknown`: transport, timeout or unrecognized response leaves the result uncertain. For writes, reconcile explicitly using the original key and unchanged payload, never a replacement key or automatic retry.

`terminalDenial: true` closes an AlluraClient session after a current authorization denial; later calls on that closed session return `invalid`. PersistentDevice connections enable this behavior. Do not interpret a closed-session error as another server search result. None of these distinctions adds an approval capability, full evidence reader, automatic capture or live-agent tool refresh.

## Persistent Linux device SDK

Import `PersistentDevice` from `@allura/memory-consumer/device`. This is a Node/Bun SDK, not a browser credential store, a desktop shell or an installed agent configuration. Supported/tested platform: Linux Secret Service with libsecret `secret-tool`, GNOME Keyring, local Unix D-Bus and util-linux `flock`; binaries are `/usr/bin/secret-tool`, `/usr/bin/flock`, `/usr/bin/cat`. Pairing, resuming, rotating or revoking also require GLib's `/usr/bin/gdbus` to check the default collection and the exact profile slot. The broker refuses a missing or locked collection and ambiguous item matches. Ordinary MCP and worker reads keep their existing runtime requirements. A logged-in local session must supply its own `DBUS_SESSION_BUS_ADDRESS` and owner-only `XDG_RUNTIME_DIR`. Missing/locked stores fail closed. No macOS/Windows support, no vault discovery and no plaintext fallback. A host running only the core server does not need these client dependencies. CI creates a private bus/keyring with synthetic keys, not a user's existing vault.

Construct with `{endpoint,groupId,workspaceId,profileId}`. The endpoint is a canonical HTTPS URL ending `/mcp`; profileId is an explicit stable local UUID, not a server role. Endpoint/tenant/workspace/profile form distinct secure-store namespaces. Keep different human accounts in different local profiles. Local fixtures alone may opt into `allowLoopback:true` for127.0.0.1/[::1] and a separately configured HTTPS `humanOrigin`; production humanOrigin must match the endpoint origin. Never use a device token as a human assertion.

1. `await device.begin(label,['memory:read','memory:capture'],humanAssertion)` persists random verifier/token and the operation key securely BEFORE requesting enrollment. Returns only public enrollment metadata. Acquire the current signed Cloudflare human session through the authorized host login flow; this package does not acquire/store it or modify grants.
2. A currently authorized human workspace administrator approves that exact enrollment through POST `/api/devices/command`, kind approve, enrollmentId, expectedRevision1 and the explicit requested action subset. An administrator can approve that enrollment in the dashboard under Devices & agents. Enrollment approval does not authorize semantic promotion.
3. `await device.resume(humanAssertion)` completes the approved proof exchange and stores active metadata/token. Resume also reconciles any pending begin/rotate/revoke using the identical pre-stored request after unknown outcomes; never generate a replacement request/key blindly. There is no automatic retry loop.
4. `const client=await device.connect()` returns the existing governed AlluraClient; use add/search/get/list, then close(). A new process with the same local profile reads the actual secure store. Current401/403 or authorization-denied tool results terminate this session; restoration requires a new explicit connect, not a retry inside the denied session. Every request obtains current stored state and the server rechecks authority. Pending rotation cannot use the old cached token.
5. `await device.rotate(humanAssertion)` pre-stores a replacement, then atomically rotates server authority. `await device.revoke(humanAssertion)` first stops local use, then revokes remotely and removes the local record only after a matching receipt. Unknown results retain pending state. `secure_store_busy` means another local mutation owns this exact profile; do not clear its record or launch an automatic retry.

Expired/abandoned enrollment needs a new explicit profile/enrollment and current human authentication; it is not refreshed through a device bearer. Ask an authorized administrator to revoke any abandoned outstanding device first. There is deliberately no automatic credential-reset or local-forget operation that could be mistaken for remote revocation. The kernel mutation lock survives arbitrary callback duration and releases on process death; its owner-only zero-content file is coordination metadata, not a credential. Concurrent MCP reads remain lock-free against atomic Secret Service item replacement; server generation checks reject a racing obsolete token.

Credentials/proofs travel through bounded child stdin or HTTPS bodies, never argv, URLs, result JSON or local plaintext files. Human assertions stay ephemeral. OS-user compromise or an unlocked keyring accessible to another process of the same OS user is outside this storage boundary; profile namespaces are not OS-user isolation. Test witnesses include encrypted keyring bytes, separate installed Node processes, lost responses after actual server commits, real foreign-scope/current-authority denials and client-process death. Local platform evidence is not a deployed or real-human onboarding witness.

## Before changing clients

Stop the previous consumers and check the original secure profile for pending enrollment, completion, rotation or revocation. Resolve any uncertain operation through the **original SDK**, authenticated owner, unchanged request and original operation key. Verify the current server receipt and effective generation independently before switching. Preserve the local slot and stop on any mismatch. A legacy pending revocation without its generation returns `conflict` in this SDK and stays pending. Do not invent a generation, rewrite stored data, copy credentials or submit a replacement request. A successful fresh enrollment supplies no evidence of a safe transition.

## Pair from a trusted Linux login host

Start from your organization's approved login host for the intended private workspace. Ask the identity administrator for its exact entry point and your account-specific profile. Stop if the trusted host is missing. The SDK supplies calls for a host application. It provides no stand-alone human sign-in page. Keep your Linux session unlocked and verify your account, workspace name and scope against the private card from the operator.

The private export `@allura/memory-consumer/device-broker` runs on Node 24.19.0. It requires the Linux session and Secret Service above, a mounted `/proc`, a verified HTTPS endpoint and an operator-controlled login adapter for the configured issuer and audience. Only the host obtains the fresh signed assertion after sign-in. This package neither signs users in nor issues assertions. Never copy browser cookies or sign-in proofs into a shell, environment, config, file, chat or dashboard form.

Configure an account-specific profile with the approved `endpoint`, `groupId`, `workspaceId`, `profileId` and `human`. The broker alone accepts the extra `human` object. Use the exact Core `issuer`, `audience` and `keys` (an array of `{kid,pem}` public verification keys), plus the expected `subject` from the approved identity binding. Protect this account mapping. Never take it from the assertion or reassign the same profile to another person. Keep the profile UUID stable and private.

On every operation, including resume, the trusted login host receives immutable `scope` and `expected` arguments. Match the scope to the approved profile and verify the expected issuer, audience and subject before returning one fresh, short-lived Cloudflare Access assertion for the configured origin. The broker verifies the signature, issuer, audience, lifetime and subject before starting the CLI. Never obtain this scope from an untrusted message or page. The broker starts only the installed sibling CLI with an isolated environment. It passes the one assertion on inherited anonymous descriptor 3, sends only public request fields on stdin and returns only enrollment or device metadata. The server validates the human signature, audience, issuer, expiry, current grants and same-origin request.

```js
import {runDeviceCommand} from '@allura/memory-consumer/device-broker'

// Both approvedProfile and obtainFreshAssertion belong to the trusted host.
const pending = await runDeviceCommand(approvedProfile, {
  operation: 'device-begin', label: 'Private capture agent',
  actions: ['memory:read', 'memory:capture']
}, obtainFreshAssertion)
```

1. After the host's start action returns `pending`, privately hand off your confirmed identity, workspace name and IDs, enrollment ID, revision and requested actions to the designated administrator. The administrator confirms the requester independently. In **Devices & agents**, enter the enrollment UUID and choose **Read enrollment**. Check the expiry, revision, status and requested actions before approving the minimum necessary subset. Enrollment expires after ten minutes. The broker has no approval operation.
2. After approval, use the same host's resume action. The host calls `runDeviceCommand(approvedProfile, {operation:'device-resume'}, obtainFreshAssertion)`. Record the returned nonsecret device ID, generation and expiry. Do not copy the keyring entry.
3. Launch `allura-memory` or `allura-memory-mcp` with the six profile settings listed below. Both pin the device and generation and re-read the same keyring slot on each request. They share the original five MCP tools. A legacy token-only client must omit all profile settings. Mixed configuration fails closed.
4. Stop dependent clients before `device-rotate` or `device-revoke`. Include `pin: {deviceId, generation}` in that operation. After rotation verify the new generation before restarting. Following an unknown mutation, reconcile through `device-resume` with the original pin for rotation or revocation. Enrollment reconciliation omits the pin. A pending request retains its original proof and operation key. Never begin a replacement to retry an uncertain operation.

### If a device operation stops

| Broker outcome | Next action |
| --- | --- |
| `unavailable` | This invocation stopped locally before sending the device command. The enrolled Linux account holder checks the private session, required binaries and default collection, then unlocks Secret Service through the OS. Check the original profile for pending work. Resume a saved operation with a fresh login. Only start anew if no operation is pending and no prior request is uncertain. |
| `unknown` | The server may already have committed. A keyring failure after submission also returns this outcome. Stop and reconcile the original request against authorized server state. Preserve the same profile, generation, operation key and payload. Never start a replacement operation to test the outcome. |
| `conflict`, `forbidden` or `unauthenticated` | Stop. Confirm the bound account, scope, current generation and approval with the administrator. A legacy pending revoke requires the original SDK as explained above. |

A device read can return `unauthenticated` when Secret Service is locked. This alone cannot confirm revocation. The enrolled Linux account holder checks and unlocks their own collection through the OS before verifying the same device and generation. A locked collection before dispatch of enrollment, rotation or revocation returns `unavailable`. A local failure says nothing about earlier attempts. Never delete a slot to force a retry. Re-pair only after the previous enrollment and any device credentials have been accounted for and the new enrollment has explicit approval.

## Opt-in local index supervisor

Use a dedicated Linux account with its own unlocked Secret Service. Pair a profile for `memory:read` and `proposal:write`. Request `memory:capture` only for a device that must capture and index its own events. It can index eligible semantic versions. Other actors' evidence, correction events and restoration events remain outside its authority.

Run the private packed `allura-memory supervise-index --once` with an isolated environment. Provide the canonical HTTPS `ALLURA_ENDPOINT` ending in `/mcp`, `ALLURA_GROUP_ID`, `ALLURA_WORKSPACE_ID`, `ALLURA_PROFILE_ID`, `ALLURA_DEVICE_ID` and the issued positive integer `ALLURA_DEVICE_GENERATION`. Use only these six Allura settings and the session variables required for Linux Secret Service. Supply no token, human assertion, database credential or owner key. Each iteration reads that exact active profile from the keyring. A rotation requires a fresh start with the new approved generation. Only owned HTTP fixtures on literal loopback addresses can set both `ALLURA_ALLOW_LOOPBACK=1` and `ALLURA_FIXTURE_HUMAN_ORIGIN` to the fixture's HTTPS origin.

Remove `--once` to keep running in the foreground under an operator-managed process supervisor. Disable automatic restart. The process sends one request at a time to the device-only supervised drain route. It reports outcome changes without identifiers. `succeeded` allows a new discovery. `idle` means no work was eligible in this scope at that instant. After idle or a confirmed `claimed:false` response for `local_model_unavailable`, `index_capacity_busy` or `lease_busy`, the loop waits 1 second, doubling up to 30 seconds. These indicate a failed readiness probe, full local capacity or a competing lease respectively. In single-step mode each of those three conditions exits unsuccessfully. SIGINT or SIGTERM stops further discovery while awaiting any dispatched request.

Other failures stop the worker with a nonzero exit, including a denied device, locked keyring, ambiguous response or unsuccessful job state. Preserve the outcome and investigate with an authorized operator before restarting. An uncertain result can follow a committed job. Check its receipt and index state independently. The worker never resets a job, resends a selected source or approves knowledge.

### Recover after an interruption

If configuration or keyring validation fails before dispatch, verify the exact profile, current device generation and unlocked store before starting another single step. A network interruption can occur after the server committed work. Keep automatic restarts disabled. For any uncertain dispatch, have the authorized operator correlate the affected capture receipt or semantic version with scoped job state, attempts and retrieval evidence. Recheck the current device and grants. A live lease must finish or expire through normal server rules. Escalate terminal failure or an unresolved outcome for review. Never clear a lease or change a failed row. After reconciling, start one new discovery with `--once` and check its result before resuming supervision. An idle result alone cannot prove the earlier outcome.

## General error and migration contract

Never automatically retry writes or generate a new key after an ambiguous response. Timeout/disconnect may mean unknown, not rollback: repeat explicitly with the original key and unchanged payload to reconcile. Soft deletion requires exact expectedHeadRevision, reason, operationKey and current memory:delete; it does not erase history. The accepted database contract restricts workspace_admin (and therefore memory:delete) to humans: SDK/CLI/stdio machine deletion is denied, even if the credential ceiling includes that action. The same five-tool implementation is also exposed at /mcp/human for signed, current human identities with mandatory same-origin mutation protection; only a currently authorized human administrator may delete there. This is not bearer-token impersonation or a grant-policy change. Capture remains machine-only and cannot be performed with a human assertion. Human approval remains a separate review route, never a five-tool capability. Current credentials and grants are reread by the server. Initialize/read require memory:read; capture additionally memory:capture, deletion additionally memory:delete.

Request65,536 bytes/response131,072 bytes; client fetch admission16 shared in-process slots retained through actual settlement, default6s deadline (20ms–10s configurable), no redirect following or automatic reconnect/retry. CLI input60,000 bytes/6s; stdio line65,536 bytes/16 calls. This is cooperative cancellation, not forced native preemption. Server budgets remain independently enforced. Network/transport arbitrary errors are redacted, never echoed as credential-bearing text.

Legacy user_id/include_global/offset/sort contracts are NOT silently supported. This fresh package has explicit workspace binding, mandatory capture keys, signed cursors/max20 list pages and exact deletion revisions. Do not point a legacy consumer at this interface or reconfigure the live public tunnel without a separate compatibility migration. No Neo4j dependency. Packed local tests are not clean hosted initialization, independent human usefulness, production load, browser/interactive graph, backup/recovery or release acceptance.
