# Private Allura 1.3 on Linux

Use these files from the reviewed revision with verified Linux/amd64 images and Compose v2 on a new, isolated host. Keep writes fenced. This kit has no default service, published port, host network, client account, login provider or automatic initializer. A synthetic laboratory run cannot establish actual sign-in, consent or independent first-time human acceptance. Those checks require a separately authorized identity environment and consenting people. Keep the existing installation separate. Keep the two Compose files separate. Never use an all-profiles launch or start an initializer with `up`.

## Prepare the inputs

Have the deployment owner provide a dedicated Compose project name, an absolute path to a **nonsecret** pins file and the independently checked image and volume records. Use a clean session without inherited Compose profiles, overrides or competing pin variables. Below, `project` and `pins` are shell variables supplied by the operator. Run commands from this directory.

| Public pins file field | Required value |
| --- | --- |
| `ALLURA_CORE_REPOSITORY`, `ALLURA_PG_REPOSITORY` | Reviewed local repository names without tags or digests |
| `ALLURA_CORE_SHA256`, `ALLURA_PG_SHA256` | Exact OCI manifest digests, each 64 lowercase hex characters without a prefix |
| `ALLURA_PG_VOLUME` | Dedicated external volume name from the allocation record |
| `ALLURA_DATABASE_NAME` | New lowercase database identifier matching the approved plan and both URLs |
| `ALLURA_PRIVATE_DIR` | Absolute canonical path of the private operator directory |

Provision each input separately. Keep secrets outside the repository, pins file, Compose environment, command arguments and logs. Read-only file binds must already exist when their service starts. Use ordinary nonsymlink files, mode `0400`, owned by UID and GID 1000 except where noted.

* **New volume only.** `dbpass` belongs to 70:70 and contains 32 random bytes encoded as exactly 64 lowercase hexadecimal characters with no newline. Use PostgreSQL 16.15 Alpine with the approved manifest and postgres UID 70.
* **Private initialization only.** Draft the intended workspace, people and roles now. Leave `first.json` unfinished until step 3 below, when the new cluster and database can be identified. `init.env` contains only the three initialization entries in the [Core guide](../core-package/README.md#one-time-private-workspace-creation). Use the same owner password and two new independent role passwords.
* **Serving.** `app.env` contains the restricted application URL, startup password and stable cursor key. To show the [optional private workspace name](../core-package/README.md#optional-private-workspace-name), include `ALLURA_WORKSPACE_LABEL_B64URL` in that file and pin `workspaceLabelSha256` in `core.json` before hashing the plans or collecting consent. Otherwise omit both fields. The two role files are mounted separately. Bun loads each inside its own process. The serving containers never mount `dbpass`, `first.json` or `init.env`. Use `127.0.0.1:5432` for both database URLs.
* **TLS and transport.** Use the approved human `core.json` with Core port `18443`, client origin `https://127.0.0.1:19443`, certificate `/run/allura/leaf.pem` and private key `/run/allura/leaf.key`. Supply `leaf.pem`, `leaf.key` and `ca.pem` with a trusted chain and IP SAN for 127.0.0.1. Use an empty, dedicated `transport/` directory owned by 1000:1000 with mode `0700`. In `server.json` set only `configSha256` to the exact Core configuration hash and `socketPath` to `/run/allura-private/relay.sock`.

Before enabling browser access, verify the [browser proposal precondition](../core-package/README.md#browser-proposal-precondition) at the approved private sign-in adapter. Use fresh HTTP/1.1 connections on both legs with retries disabled. Require the original principal, Fetch Metadata and proposal revision headers, preserve the revision response header and verify that a dropped response cannot create a second pending proposal.

## Validate without starting anything

```sh
docker compose -p "$project" --env-file "$pins" -f compose.fresh-volume.yaml --profile fresh-volume config --format json
docker compose -p "$project" --env-file "$pins" -f compose.private.yaml --profile fresh-init config --format json
docker compose -p "$project" --env-file "$pins" -f compose.private.yaml --profile serve config --format json
```

Check each resolved image, project label, mount, UID, command, network and profile against the approved record. Verify the actual local manifests and image IDs independently. Stop on any mismatch or unavailable digest. The images must already be installed. Never substitute a tag or enable pulls.

## One-time allocation and private initialization

1. Before any volume command, obtain the authorized new allocation record. Check the host and Docker context. The allocator verifies the name was unused, creates a dedicated local volume with no driver options and records its owner, project, creation time and provenance. Confirm its identity, exclusive access and empty contents including hidden entries. Reused, restored, occupied, uncertain or missing volumes are ineligible. Preserve them and stop.
2. Only for this verified allocation run the command below **once**. The first mount can inherit the pinned image's empty data directory ownership. Nonempty contents, unexpected ownership or an invalid password file stop preparation. PostgreSQL initializes with a private peer-authenticated Unix socket and SCRAM on loopback TCP. The transient server accepts socket connections only. Verify success and clean shutdown. On any failure or lost acknowledgement, preserve the volume and reconcile it. Do not run preparation again.

```sh
docker compose -p "$project" --env-file "$pins" -f compose.fresh-volume.yaml --profile fresh-volume run --rm --no-deps -T prepare
```

Confirm the one-shot exit code is zero and the operator still has the exact volume. Start only the database.

```sh
docker compose -p "$project" --env-file "$pins" -f compose.private.yaml --profile fresh-init up -d --no-build --wait db
```

3. Recheck the exact volume mount, cluster system identifier, PostgreSQL version number `160015`, database name and OID, schema, roles, grants and absence of an application ledger. The operator can use `psql` as UID 70 over the database container's private socket at `/var/run/postgresql`. Verify both socket directory and socket are mode `0700` and owned by UID 70, with peer access only as postgres. Never mount this directory in another service. Compare the target with the approved allocation. Only after a match, finalize `first.json` with the observed `systemIdentifier` and `databaseOid` as decimal strings, the verified database name and the remaining fields in the Core guide.
4. The identity administrator verifies the sign-in flow and obtains each participant's independent acceptance of the exact final plan bytes. Recheck the observed target immediately before initialization. A changed plan requires fresh acceptance. Follow the [private workspace procedure](../core-package/README.md#one-time-private-workspace-creation). Only the approved host adapter feeds the proof bundle to this exact command via anonymous stdin. Never type, save or log it.

```sh
docker compose -p "$project" --env-file "$pins" -f compose.private.yaml --profile fresh-init run --rm --no-deps -T initialize
```

5. Check the initialization receipt against the plan. Independently verify the cluster and database identity, schema, all 35 migration digests in order, current roles and grants before connecting Core. On any discrepancy or unknown outcome stop. Preserve the target for separate review.

## Serve and verify

```sh
docker compose -p "$project" --env-file "$pins" -f compose.private.yaml --profile serve up -d --no-build --wait db core relay
```

On every start verify the mounted volume and images. Confirm the dedicated directory is `0700`, the socket is `0600`, both belong to UID 1000 and neither path has symlinks. Compare the relay receipt with the socket device and inode. A separate approved client namespace can mount the socket directory read-only and run the [pinned inverse adapter](../core-package/README.md#optional-private-tls-transport). Keep enrollment and login outside this kit. Recheck pins after any relay restart. Stop on changed ownership.

Container health checks cover availability only. Follow the [authenticated checks](../core-package/README.md#lost-access-and-restart-checks), including backlog, receipt, role and denial checks. Keep writes closed until the authorized cutover owner verifies the protected checkpoint, recovery proof and observation plan. Stop the client and inverse before the relay, Core and database. Preserve data volumes and evidence. Never use an initializer for restart, recovery or upgrade.
