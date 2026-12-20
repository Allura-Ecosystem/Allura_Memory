# Develop and maintain Allura Memory

`main` is the source baseline for this guide. The source setup, isolated runtime, and release checks below describe what is in this checkout.

## Install and check the source

Use Git, Bun **1.3.14**, and Node.js **24.19.0**. Linux is the tested platform for the packaged service and the persistent device client. The [client guide](foundation/consumer-package/README.md#persistent-linux-device-sdk) lists Linux Secret Service dependencies.

```sh
git clone --branch main https://github.com/Allura-Ecosystem/Allura_Memory.git
cd Allura_Memory/foundation
bun run check:toolchain
bun run install:frozen
bun run check
```

`install:frozen` uses the committed lockfile and disables package lifecycle scripts. `check` runs unit tests, TypeScript checks for the service and UI, and lint. Run the commands from `foundation/` in an existing checkout.

## Follow a change through the code

| Concern | Start here |
| --- | --- |
| Service startup and configuration | [Server](foundation/src/core-server.ts) and [configuration](foundation/src/core-config.ts) |
| PostgreSQL schema and permissions | [Migration inventory](foundation/src/migrations.ts), [SQL migrations](foundation/migrations/), and [transaction boundary](foundation/src/persistence.ts) |
| Evidence, review, and retrieval | [Capture](foundation/src/capture.ts), [decisions](foundation/src/decisions.ts), and [retrieval](foundation/src/retrieval.ts) |
| Dashboard and clients | [Dashboard UI](foundation/ui/), [core runtime guide](foundation/core-package/README.md), and [consumer guide](foundation/consumer-package/README.md) |
| Tests and review evidence | [Tests](foundation/tests/), [CI runner](foundation/scripts/ci.ts), and [GitHub workflow](.github/workflows/allura-ci.yml) |

PostgreSQL owns evidence, permissions, review decisions, and version history. Retrieval indexes help find records within the caller’s allowed scope.

## PostgreSQL

The isolated runtime guide uses PostgreSQL **16.15** and documents provisioning an empty database, initializing it as the database owner, and starting the service with the restricted `allura_app` login. The initializer refuses an occupied database. Use the [core runtime guide](foundation/core-package/README.md#install-and-initialize-a-new-empty-isolated-instance) for the exact variables and commands. Keep database credentials out of shell arguments, Git, and review evidence.

Apply schema changes as new numbered SQL files. Register each file in [migrations.ts](foundation/src/migrations.ts) and leave previously applied files byte-for-byte intact. The same inventory supplies initialization, package contents, and recovery digests. The migrator takes a PostgreSQL advisory lock, applies changes in a transaction, and records each version and digest in `allura.schema_migrations`. A checksum mismatch requires investigation before proceeding.

Use [scopedTransaction](foundation/src/persistence.ts) for authorized workspace operations. It verifies authority, locks the relevant authority row, sets transaction-local context for PostgreSQL row-level security, and rechecks authority before commit. Keep this boundary in place when adding database queries.

Run the automated PostgreSQL lane from `foundation/`. It creates a pinned disposable Docker container on loopback and removes it afterward. It runs database and browser integration tests, including restricted-role access, migration replay, atomic writes, and backup and restore. A separate [recovery guide](foundation/core-package/README.md#backup-and-recovery-harness) describes the isolated recovery harness.

```sh
bun run test:db
```

The database lane needs a reachable Docker daemon, the pinned PostgreSQL image, the prepared offline model, Playwright Chromium, and the Linux Secret Service dependencies used by the client tests. The [GitHub workflow](.github/workflows/allura-ci.yml) lists the setup used in CI. Keep the application and test database separate from any running installation.

## Prepare a pull request

1. Branch from current `main` and keep the change scoped. Include the affected runtime or database entry points and the docs a developer would use.
2. Run `bun run check` and the affected integration checks. `bun run check:all` adds the database and browser lane to the local checks.
3. For a clean committed checkout, run the full revision check below. It also prepares the pinned model. It writes six lane logs and `attempt.json` outside the repository.
4. Include the exact commit, commands and results, any migration or recovery implications, and any checks still needed. Review the pull request’s tested merge revision before approving it.

```sh
bun run ci "$(git rev-parse HEAD)"
```

The historical baseline and older artifacts remain available in the repository. Use the current source and guides above for development, and qualify a deployment separately against its own data, operations, and recovery requirements.
