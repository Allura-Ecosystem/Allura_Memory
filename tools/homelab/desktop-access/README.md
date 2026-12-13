# Desktop access for pilot 052

This integration adds **Desktop access** to Account settings in the existing pilot. It has two independent service identities and a private issuer. It does not enroll a project device, change a human session lifetime or move a workspace. The dashboard has no access to the original database or the issuer's signing key.

## Review and qualification

The public branch and the deployed dashboard have different source trees. As with the pilot serving tools, the integration targets an exact pilot input. A merge alone deploys nothing. Build in a disposable export of the qualified 052 source named in `prepare.py`. Check the full release identity and manifest separately. The preparation tool accepts one complete set of eight file digests. For the combined release, apply the [Codex quota patch](../pilot-serving/README.md#codex-memory-traffic-on-pilot-052) first or use its qualified private source at `deac3861d2ece454913775004e8055ccea900a09`. The original `747e54d51` input is available for independent qualification. Mixing the two sets is refused. The desktop route and panel compile into the existing identity API and account UI modules. This preserves the admitted paths, mandatory release inputs and 160-input limit. Start from a fresh export on each run.

1. Set `D` to this directory and `P` to the exported foundation directory. Retain its sibling public brand assets. Run `python3 -IB "$D/prepare.py" "$P"`. Review the resulting source diff. Do not edit a serving container or reuse an existing state directory.
2. Use the project's pinned Bun 1.3.14 and Node 24.19.0, the unchanged frozen lock, and the matching Playwright browser in the export. Copy `dashboard.test.ts` into the pilot's tests directory and the issuer files into a separate test directory under the export. The PostgreSQL fixture requires the separately supplied test-only PGlite 0.3.14. No production install or lock change is required.
3. Run the account and route tests, issuer checks and browser exercise below in that export. Verify the original fixture populations and all pilot build, integrity, restore, load and release gates separately. The branch CI cannot verify a private pilot export.

```sh
cd "$P"
mkdir desktop-issuer
cp "$D"/dashboard.test.ts tests/desktop-access.test.ts
cp "$D"/issuer.ts "$D"/broker.ts "$D"/receipts.sql "$D"/issuer.test.mjs "$D"/broker.test.ts "$D"/browser.test.mjs desktop-issuer/
sh scripts/with-toolchain.sh bun run typecheck
sh scripts/with-toolchain.sh bun test tests/desktop-access.test.ts tests/local-account-transport.test.ts tests/local-account-view.test.ts tests/local-identity-contract.test.ts tests/local-identity.test.ts tests/core-release-integrity.test.ts
sh scripts/with-toolchain.sh bun test desktop-issuer/broker.test.ts
sh scripts/with-toolchain.sh node desktop-issuer/issuer.test.mjs
sh scripts/with-toolchain.sh bun scripts/build-dashboard.ts ../built-ui
sh scripts/with-toolchain.sh node desktop-issuer/browser.test.mjs ../built-ui
```

## Trust and deployment boundaries

Keep the feature disabled until the installation owner, security reviewer and deployment operator independently verify the following conditions.

- Match the dashboard installation, account and principal UUIDs to a verified human administrator in the original service. Never infer this mapping from a login name. The administrator must have an active admin membership on the original system tenant. Confirm both service records by ID and client, the same normal workspace, no paired device, and only memory read and write. Identify all consumers of each credential before replacing it. Refuse disabled or ambiguous records. Do not grant admin rights to a client.
- Confirm the original gateway and issuer have matching signing keys through an independently verified digest. Require a zero authentication cache lifetime. Review the additive receipt migration against the original schema, roles, composite workspace key, row policies and restore procedures. Test under the restricted application role against an isolated database first. The issuer uses a short nonwaiting share lock on the tenant table during changes to exclude concurrent deactivation. It also takes a nonwaiting `SHARE ROW EXCLUSIVE` lock on the token table for that transaction to exclude concurrent token inserts. The lock is table-wide. A busy writer prevents the change and a new writer may wait until this short transaction ends. Qualify writer contention before release.
- Run the issuer separately using the pinned Bun runtime and `broker.ts` with `issuer.ts`. Provide private read-only files under `/run/secrets`. The operator-owned `desktop-binding.json` follows the Binding type in `issuer.ts`. It contains the three verified dashboard IDs, administrator identifier, workspace, key digest, and separate agent names and original record references keyed by hermes and codex. Supply `desktop-mcp-key` as exact key bytes with no added newline and `desktop-database-url` as the restricted original application DSN. Keep those files out of builds, exports, logs and the dashboard. Use isolated local networking with no public issuer port.
- The dashboard is the trusted session verifier. Only its isolated serving process may reach the issuer's Unix socket. Use a dedicated non-root UID for the pair, a private 0700 issuer directory at `/run/allura-desktop`, and mount only that directory read-only in the dashboard. No unrelated workloads or users may share the UID or mount. Set `ALLURA_DESKTOP_OWNER_ACCOUNT` to the verified account UUID and `ALLURA_DESKTOP_ISSUER=enabled` only for the approved installation. Start the issuer first. Set `ALLURA_DESKTOP_SOCKET_DIR` to the absolute host path of the private directory outside dashboard state. The [protected launcher](../pilot-serving/README.md#create-a-candidate-from-a-qualified-image) checks the directory and socket against the serving key's host UID and mounts the directory read-only. The directory must contain only `issuer.sock`. The host path variable stays on the launcher. Omit all three settings when disabling the integration. Recreate the dashboard after changing settings. No external proxy or tunnel may expose the socket.
- Rehearse on a disconnected clone with synthetic identities before activating. Validate incorrect owner, changed grants, concurrent mutation, stale browser, lost response, failure before commit, recovery without reinstating revoked credentials, and a fresh read through the actual gateway. Verify the existing protected serving mounts, session policy, immutable inputs and deployment receipt again on the rebuilt image.

## Owner workflow

Select an app and check its current status. Review dependencies before replacement. Confirm with your passphrase. The existing credential is revoked when the replacement commits. Store the one-time value immediately in the corresponding private client store. Keep it out of messages and logs. Repeat separately for the second app. The replacement has no scheduled expiry. Human sessions, device grants and Cloudflare credentials keep their own limits.

If the result is uncertain, inspect the latest receipt before acting again. A lost secret cannot be retrieved. Explicit revocation is terminal for that binding. Do not confuse active status with a successful read. Verify initialization, an authorized read and a known receipt from each restarted client through Cloudflare. Verify that project connectors were preserved.

To withdraw the feature, disable the dashboard flag and stop the isolated issuer. Retain the audit data and all revocations. Disabling the panel alone does not invalidate issued credentials. Revoke exposed credentials through the verified owner path before shutdown. Do not roll back the database over later changes.
