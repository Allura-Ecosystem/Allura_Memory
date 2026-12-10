# Serve a prepared pilot with protected keys

The pilot image expects its TLS material under `/state` and atomically replaces `/state/security/anchor.json`. Use `serving_state_mounts(state)` in the dashboard launcher's Docker create arguments. Run it while the candidate state is quiescent, after the operator finishes preparing the state. The function validates mount inputs using directory metadata and never reads key contents.

This layout preserves the host journal path across restarts, replacement and recovery. The serving UID can read both keys. A read-only state mount protects the TLS key. A read-only file mount protects the HMAC key within the writable journal directory. Operator proof files there are masked. Keep the serving root filesystem read-only, remove all Linux capabilities, and use no-new-privileges. The operator continues to use its separately authorized writable state mount.

## Create a candidate from a qualified image

Use a Linux Docker engine on the same host as the launcher and candidate state. The launcher’s metadata checks and Docker’s bind sources must resolve to the same files. Use the serving process's environment. Provide the current database URL through the existing credential mechanism. The launcher passes its variable name directly to Docker. It also forwards the configured dashboard origin, Access issuer and audience, trusted-laptop login, and local meaning provider when present. The database container supplies the network namespace and the loopback port publication.

```sh
python3 pilot_serving_mounts.py --state "$candidate_state" --name "$candidate_name" \
  --image "$qualified_image_digest" --database-container "$database_container_id" \
  --search-mode semantic
```

This command creates a stopped container and prints its ID. The deployment operator owns startup and readiness checks on the candidate, rollback, and ingress. Select `--search-mode literal` when rehearsing fallback. For an approved persistent server, `--restart-unless-stopped` preserves the pilot's restart policy. Changes to keys or operator proof files require stopping and recreating the dashboard with the new protected mounts.

## Existing pilot launcher

`release.patch` adapts the versioned F2 operator layout. In a fresh operator working copy with the launcher's usual dependencies and checked release inputs, place `pilot_serving_mounts.py` next to `release.py`, then apply the patch with `patch --batch --forward --fuzz=0 -p1 < /path/to/release.patch`. Check the complete diff before rehearsal. The patched `serve()` consumes the protected options for initial candidate startup, public activation and literal fallback. The original release's prerequisites, backup, promotion and recovery checks still apply.

For other candidate launchers, use the same helper on every serving path. With a new synthetic installation, verify authenticated TLS before and after a real identity transition, confirm that key writes, replacement and unlink fail as the serving process, then recreate the dashboard using the persisted journal.
