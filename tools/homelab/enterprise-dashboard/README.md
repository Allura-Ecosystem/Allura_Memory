# Beta 3 signed-in workspace candidate

## Public review

Run the contract checks from the repository root with the pinned tools.
They use synthetic identities and the local embedding model. Follow the
[development setup](../../../DEVELOPMENT.md) for the frozen dependencies
and public model preparation. No live account is required.

```sh
sh foundation/scripts/with-toolchain.sh sh ../tools/homelab/enterprise-dashboard/check-candidate.sh
```

This checks the three client actions, memory eligibility, paraphrase
recall, independent review, access changes and optional Buzz. The exact
revision workflow also retains the existing foundation job. A passing
contract job alone cannot approve an installation.

## Private integration

The signed-in application below depends on two historical exports that
are absent from a public clone. These sources require separate review
and authorized local access. Do not point these tools at an installation.
The lifetime SQL, patch and two worker templates contain a marker for
the system workspace. The private builder renders it only from the
digest-checked donor and checks the resulting migration against its
original pin. No caller may provide a workspace override. Never apply
the templates directly. Keep the generated tree out of Git.

## Signed-in workspace navigation

UX1 extends an isolated export of pilot `81f339ed98309b9dbed24c97c271aadb5ea7202a`.
The signed-in shell opens only for an identity-only account with workspace search
and a ready session. The pilot still owns authentication, recovery, enrollment,
server authorization and invitation confirmation. No production service is needed.

## Prepare and verify

Run these Bash commands from the development checkout. They require the local
pilot commit, the pinned toolchain and the existing Playwright Chromium install.
Set `ALLURA_FOUNDATION_CACHE` to the path of a local foundation directory
containing the matching `bun.lock` and pinned `node_modules`. Keep the export
and screenshots in the private temporary directory.

```bash
set -euo pipefail
umask 077
ux="$PWD/tools/homelab/enterprise-dashboard"
pilot=81f339ed98309b9dbed24c97c271aadb5ea7202a
cache="${ALLURA_FOUNDATION_CACHE:?Set ALLURA_FOUNDATION_CACHE to the foundation dependency cache}"
out=$(mktemp -d /tmp/allura-ux1.XXXXXXXX)
export TMPDIR="$out"
printf 'Private results in %s\n' "$out"
git archive "$pilot" foundation public/brand | tar -x -C "$out"
cmp "$out/foundation/bun.lock" "$cache/bun.lock"
python3 -B "$ux/prepare.test.py" "$out/foundation" | tee "$out/prepare-test.log"
python3 "$ux/prepare.py" "$out/foundation"
cp -a "$cache/node_modules" "$out/foundation/"
cd "$out/foundation"
sh scripts/with-toolchain.sh bun run typecheck 2>&1 | tee "$out/typecheck.log"
# Allow the history test to create its 0644 rejection fixture inside the private directory.
(
  umask 022
  sh scripts/with-toolchain.sh bun test tests/local-account-{view,transport}.test.ts \
    tests/local-{workspace-search,history,review-cohort}.test.ts
) 2>&1 | tee "$out/tests.log"
sh scripts/with-toolchain.sh bun run lint 2>&1 | tee "$out/lint.log"
sh scripts/with-toolchain.sh bun scripts/build-dashboard.ts "$out/bundle" 2>&1 | tee "$out/build.log"
sh scripts/with-toolchain.sh node "$ux/browser.test.mjs" "$out/bundle" "$out" 2>&1 | tee "$out/browser.log"
```

Preparation checks the combined SHA-256 of the exported foundation and brand
files, including each relative name and content digest. It excludes the separate
dependency install. It refuses unexpected inputs, links and Git checkouts before
editing. Only `ui/main.tsx` and `ui/local-account.tsx` change. The account
module registers the static navigation CSS as a constructed stylesheet for the
workspace profile. Preparation adapts the verified saved-note explorer inside
that module so Back can recover a selection within the same scope. The
embedded workspace graph uses the same guarded reader and identifies empty
saved notes and history separately. The original explorer, workspace graph,
stylesheets and protection manifests stay intact.
The development checkout contains only the overlay and tests.

Browser checks intercept all requests with synthetic sessions. They cover the
seven destinations, keyboard focus, workspace choice, delayed responses,
review and management permissions, existing settings and sign-out at 1440,
820 and 390 CSS pixels. The tests do not grant access, contact a pilot server
or qualify installed or independent human acceptance.

## Roll back

Discard the disposable prepared copy and bundle. For the original navigation,
create a new private directory, export the same revision there and copy the
matching dependencies as above. Omit the preparation step and build the
dashboard into a new output directory. No account, grant, database, dependency
or deployment changes need to be undone.

## Beta 3 · Isolated Home proof

Run from the checkout root with the pinned tools, Chromium, the existing
`foundation/node_modules` install and its local MiniLM cache. The domain test
calls `loadLocalEmbedder()` with remote model access disabled. Missing files fail
the test. No installer, remote server, real source or account is required.

```bash
set -euo pipefail
umask 077
ux="$PWD/tools/homelab/enterprise-dashboard"
out=$(python3 -B "$ux/prepare-resume.test.py")
export TMPDIR="$out"
printf 'Private synthetic results in %s\n' "$out"
sh foundation/scripts/with-toolchain.sh bun test "$ux/resume.test.ts" "$ux/resume-assessment.test.ts" "$ux/buzz.test.ts"
sh foundation/scripts/with-toolchain.sh node node_modules/typescript/bin/tsc \
  --noEmit --allowImportingTsExtensions --module preserve --moduleResolution bundler \
  --types bun --target es2022 --lib es2022 --skipLibCheck --strict \
  --noUncheckedIndexedAccess --exactOptionalPropertyTypes "$ux/resume.test.ts" "$ux/resume-assessment.test.ts" "$ux/buzz.test.ts"
sh foundation/scripts/with-toolchain.sh sh -c 'cd .. && node foundation/node_modules/eslint/bin/eslint.js --config foundation/eslint.config.mjs --max-warnings 0 tools/homelab/enterprise-dashboard/resume*.ts tools/homelab/enterprise-dashboard/client-consent.ts tools/homelab/enterprise-dashboard/resume-*.mjs tools/homelab/enterprise-dashboard/buzz*.ts tools/homelab/enterprise-dashboard/buzz-browser.mjs tools/homelab/enterprise-dashboard/connections-browser.mjs tools/homelab/enterprise-dashboard/browser.test.mjs'
cd "$out/foundation"
sh scripts/with-toolchain.sh bun run typecheck
sh scripts/with-toolchain.sh bun run lint
sh scripts/with-toolchain.sh bun scripts/build-dashboard.ts "$out/bundle"
sh scripts/with-toolchain.sh node "$ux/browser.test.mjs" "$out/bundle" "$out" --resume
```

The harness creates a new private directory under ignored `_bmad/render/`,
checks the archive digest and dependency lock, and verifies that normal
preparation refuses the checkout without changing files. It composes only the
two UI modules and adds private test helpers to the generated tree.
The synthetic Playwright route checks
a test cookie, origin and CSRF proof. It exercises the actual LocalAccount
shell and decision store with synthetic sessions, including Auto and SOC 2,
three widths, keyboard access, partial results, denial and late responses.

The in-memory store serializes fixture operations in one process. Its trusted
provider owns the source, account, current scope, assessment and policy.
A request selects an exact source version. Operation replay is scoped to the
authenticated principal. Home orders approvals by time then serialized order
and stable ID. The test question ranks allowed current decisions and reasons
by cosine similarity using normalized offline 384-dimensional MiniLM vectors
with a 0.5 floor. It rechecks rights before embedding and before disclosure.
This full scan demonstrates a small retrieval case only.

The synthetic assessment test binds each first-party record and its audience
to a registered version. The candidate score uses the lower endpoint of a 95%
Wilson interval on independent synthetic outcomes. Nine of nine passes the
strict 0.70 threshold for the three test scopes. Eight of eight falls short.

The trusted host supplies `businessWorkspaces()` through the repository or
the live selection provider. Return exactly three owner-approved entries
with only `installationId`, `groupId` and `workspaceId`. They must be distinct
and belong to one installation. The reserved `december-business` rule
requires an exact match. Workspace names and browser input cannot select it.
An installation without this provider can use an explicit policy for
other scopes. If a configured provider fails or returns an invalid list,
automatic decisions are withheld. Review by an authorized independent
person remains available. The host must verify the mapping again on restart.
The development examples use synthetic identities and decisions.
The test includes grouped exceptions, independent review, consent withdrawal
and pinned graph links. The separate browser journeys use fixture assessments.

Production storage, model quality, scorer qualification, real project policies, installed clients,
human accessibility review and release acceptance remain open. Discard the
private output directory to remove the generated copy.

## Pilot session and recovery test

The development client posts scope and a request nonce with an optional exact
citation or overview selection to the same-origin `/auth/local/workspace/decision` adapter. The provider must
verify a live local session, account, installation and read grant. A missing
adapter leaves the other destinations usable and shows that decisions are
unavailable. The pinned server has no installed decision route.

After the preparation above, run this command in `"$out/foundation"` with
`TMPDIR="$out"`. It requires Linux procfs, OpenSSL, a local Docker daemon and the pinned
PostgreSQL image already available to that daemon.

```bash
sh scripts/with-toolchain.sh bun test tests/resume-session.test.ts
```

This proof starts the pilot's own temporary PostgreSQL target with a random
loopback port, tmpfs and throwaway credentials. It shuts down the signed 039
fixture, checks all 52 migration digests, advances through the paired 050/051
transition and 052, then starts the native identity and machine services. It
requires the actual workspace search and grants profile, plus semantic readiness.
The earlier 039 experiment needed a profile override. This test has none.

A private Chromium worker connects only to a loopback proxy. The proxy accepts
the canonical pilot origin and forwards TLS to the random local test port.
Chromium blocks other DNS resolution and pins the temporary test key. No
machine DNS, trust store or running service is changed. The test verifies
setup, two sign-ins, recovery acknowledgment, workspace selection, CSRF,
off-scope denial, management-only denial, source withdrawal and stale summary
and evidence requests after logout. The 60-second browser clock check tests
decision freshness. Native saved-note search returns an empty result. An initial Home
and Connections visit leaves the journal empty. A different session signs
in as the synthetic owner. A read-only copy of this grant can read the
empty journal but cannot save. The owner then explicitly saves one
server-owned record.
The test verifies the trusted assessment and ends the writer session.
A simulated agent opens a fresh read-only connection and asks a paraphrased
question using the local model. Home and the agent must agree on all fields,
the exact source, decision time and receipt. Check the final container
removal message. Each run exclusively creates a cropped
`shared-home-<UUID>.png` in the private export with mode 0600, without
account controls or expanded identifiers.

The native fixture uses one normal HTTP admission for each Home request.
It rechecks the authenticated context through the same identity service
after the final journal lock and read. The lock serializes publication
during that recheck and the synchronous source check. Reads have a three-
second statement limit, a four-second idle transaction limit and a two-
second deadline for the in-process identity recheck. No transaction spans
model inference. A delayed read requires its original authenticated journal
prefix, grant, policy, rights and authorized result to match, ignoring the
verification time. A held append can leave this view unchanged. A different
approved result requires a retry. The test signs out in the browser while
the final transaction waits for authorization. The handler also checks
expiry and cancellation before returning a response.

The separate identity and journal checks cannot guarantee atomic revocation
across services or freshness after the final check. The identity service,
its request limits and the pinned migrations remain unchanged.
The synthetic owner, source, agent and review labels confer no live rights.

These checks cover the pinned development pilot only. They do not qualify
installed TLS, production login, a semantic index or a deployment.

## Approved decisions in Cards and Graph

The browser command with `--resume` checks the original saved-note tools
alongside approved decisions at three widths. The screenshots end in
`-decision-cards.png` and `-decision-graph.png`. The separate sign-in test
checks the same dated receipt on Home, in Cards, in Graph and in the
opened source. The single decision in the native proof is unlinked.
The synthetic browser journey also checks a linked pair and a separate
unlinked decision, keyboard navigation, Back and hidden neighbors.

Each visit requests one scoped overview through the decision adapter.
It lists up to 20 current approved decisions and 40 recorded relationships.
A limit or incomplete coverage shows a partial result. Both endpoints must
match a visible source, version and receipt. Opening a source makes a
separate exact request. The browser holds the selected citation only in the
authenticated workspace view. Retry rechecks the selected receipt and
reports a missing selection. Back restores focus after revalidation unless
the reader has moved to another control. If labels collide, Graph uses the
same decision numbers in the selector and relationship buttons for this
result.

The original saved notes and imported history keep their own search and
graph. Their empty result describes those notes only. A pilot that lacks
the decision route retains these tools and reports decision lookup as
unavailable. This overlay does not install a route or change access limits.

## Cross-process development journal

Run this test from the same private export with the same offline model and
Docker prerequisites. It provisions a separate disposable target. It leaves
the 052 migrations, native session and dashboard unchanged.

```bash
sh scripts/with-toolchain.sh bun test tests/resume-journal.test.ts
```

The parent checks the exact container and private directory after teardown.
Each child starts with fresh simulated authentication. On restart an authorized
agent asks a paraphrased question with local MiniLM and opens the same receipt.
The source repository, identities, reader lists, audit and consent remain
synthetic. Concurrent processes exercise retry, rollback and lost replies.
The test also checks SOC 2 review, corrections, graph visibility and denial
when authorization changes during inference or before response delivery.

A PostgreSQL role per workspace has only row-scoped select and insert grants
on the journal. Each append binds its installation, group, workspace,
sequence, previous tag and serialized event with HMAC-SHA256. A missing
interior event or invalid tag blocks replay. Privileged rollback to an earlier
valid prefix needs an independent trusted anchor to detect. This experiment
has no such anchor or persistent key management. The supervisor supplies
throwaway keys to the test servers over private pipes. The journal stores
receipt and assessment metadata and digests. It excludes source text, proof
tokens, database credentials, cached grants and model vectors.


## Independent application consent

From the same private export, run the isolated consent proof with the local
PostgreSQL image and supervisor used above.

```bash
sh scripts/with-toolchain.sh bun test tests/resume-consent.test.ts
```

The supervisor provisions a separate disposable database. Each account has
a restricted append-only role and an authenticated log. Changes serialize
by installation and account. The test preserves eleven synthetic timed
registrations with no known device mapping. It checks a provisioned owner
limit of 25, an ordinary limit of eight, simultaneous last-slot requests,
fresh verification after 31 simulated days and service reconstruction.
Expired entries still occupy a place until revoked. Each action requires
an exact grant. System entitlements are separate from project assignments.

The server supplies the clock, current account, authenticated owner, exact
approval and verified issuer evidence through synthetic callbacks. The
issuer callback stands in for fresh verification of the physical device,
application instance, issuer and current generation. No machine credentials
are created. The read-only lookup callback can check eligibility for a save
but must never perform the save. It can lose authority before delivery.
Rotations and removals invalidate earlier evidence. The inventory reports
grant status with client health unknown. Each inventory uses one observation
time for expiry and actions. The authenticated owner can use a separate list
to recover an occupied place after all workspace grants are gone. The recovery
list includes unrevoked registrations, even expired and legacy ones, with
only the registration ID, generation, lifetime and known device and app
identity. It omits workspace names and permissions. Revoking a registration
requires fresh approval and its current generation.

This test leaves the 052 service and both 053 candidates untouched. It does
not qualify a migration, durable key custody, real issuer, transport, client,
hardware identity or dashboard integration. The same trusted-anchor limitation
as the decision journal applies to rollback of a valid log prefix.

## Connections inventory

The 052 session test includes the native authenticated empty inventory. The
three-width browser command above uses controlled responses for populated
lists, mismatched grants, revocation, expiry, service failures and recovery.
It writes the private screenshots `1440-connections.png`,
`820-connections.png` and `390-connections.png` beside the bundle.

Connections reads `/auth/local/machines` through the existing account
transport, checking the signed-in session before and after. The native
response covers all registrations for the account and a limited recent
revocation history. The screen keeps only the selected workspace's rows.
Additional grants are limited by the credential and current account rights.
Approved search appears only when the selected grant explicitly says so.
The check expires within a minute or sooner if an authorization ends.
The pilot cannot attest to a specific app or agent, recent client activity,
a successful lookup or remaining registration capacity. Manage credentials
and recovery through the existing account settings.


## Optional Buzz simulation

The browser test above supplies a same-origin test handler only for the
synthetic Apps journey. The pilot has no installed Buzz endpoint. The handler
starts each workspace with Buzz off and requires a separate management
permission to change it. Settings and the configuration audit survive a
page reload in this fixture and disappear when the process ends.

Opening requires an explicit action. A local test client independently
reports its verified viewer, membership and selected community. The server
checks these against its own mapping and consumes a short-lived handoff
once. The synthetic open receives no arguments and only increments a test
counter. No link, app, invitation, relay or real community is used. Live
client support, operator acceptance and durable audit storage remain open.
The browser suite also checks that memory use makes no Buzz request and
saves the private Buzz screenshots alongside the Connections images.

## Enrolled device capture and Auto

Run this separate journey inside the prepared private export with
`TMPDIR="$out"` and the same offline model and Docker prerequisites.
The earlier session journey still checks an empty native saved-note search.

```bash
sh scripts/with-toolchain.sh bun test tests/resume-native.test.ts
```

The supervisor creates its own disposable PostgreSQL target. Check the worker
exit and assertion count, the removal message for the exact container named
at startup and the private worker directory removal message. This test uses
the same signed 039 through 052 upgrade as the session journey. It signs in
two synthetic accounts and enrolls four devices through the pilot. One has
read access without approved search consent. It cannot open the policy
citation or ask the semantic question.

The operator fixture registers an exact operation, device, account, project,
source version, normalized capture digest and assessment inputs before the
native save. The service reads that registration. It rejects missing and late
admissions, including a capture dated in the same millisecond as admission.
The trusted source and audit outcomes simulate an eligible Auto policy.
The service checks the source ID and decision fields before the first
native write. The native machine service saves the full evidence. A separate
single-save case uses the actions client's existing payload with only
`metadata.source` and verifies its unchanged normalized digest. A supplied
source ID must match the registered version. An independent signed-in
owner request and the writing device must both recover the same pending
proposal, event and receipt. The account, account revision and installation
must match the admission and the current grant. The service checks the
entire input against the native digest even though the summary ends at
1,490 characters.

The journal binds the original capture time, event, digest, proposal and
receipt IDs to a separate policy receipt. A lost readback leaves the native
proposal pending. An explicit retry uses the original operation and device.
A changed source, policy or payload cannot reuse that admission. The test
rotates the writer's proof during publication and revokes a reader during
inference. Native authority is checked before each embedding, outside the
database transaction. Only the question reaches the model when access is
revoked during question inference. A fresh restricted reader uses offline
MiniLM to ask in different words and opens the full evidence by its policy
citation. The development journal supplies that answer. Native approved
search stays empty, and the proposal remains pending for independent review.

The identity and decision databases commit separately. A change after the
last authority check can race delivery. Operator provisioning, synchronized
clocks, source integration, production scoring, installed clients and live
policy enforcement still need separate qualification. This test installs
no endpoint and changes no pilot migration.

## Auto with the owner signed out

Run from the checkout root. Use the same pinned tools, local MiniLM cache,
Docker image and Linux supervisor prerequisites as the native journey.
The parent checks cleanup even when the test fails.

```bash
set -euo pipefail
umask 077
out=$(python3 -B tools/homelab/enterprise-dashboard/prepare-resume.test.py)
export TMPDIR="$out"
cd "$out/foundation"
sh scripts/with-toolchain.sh bun run typecheck
sh scripts/with-toolchain.sh bun run lint
python3 -B - <<'PY'
from pathlib import Path
import os, re, subprocess, sys
def inventory():
    args = ['docker','ps','-a','--no-trunc','--format','{{.ID}} {{.Names}}']
    return sorted(subprocess.check_output(args, text=True).splitlines())
before = inventory()
result = subprocess.run(['sh','scripts/with-toolchain.sh','bun','test','tests/resume-auto.test.ts'],
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
after = inventory()
print(result.stdout)
names = re.findall(r'"container":"(allura-direct-test-[a-f0-9-]+)"', result.stdout)
removed = re.findall(r'Verified removed owned container (allura-direct-test-[a-f0-9-]+)', result.stdout)
if (len(names) != 1 or names != removed or before != after or any(names[0] in row for row in after)
        or 'Verified private worker directory removed' not in result.stdout
        or list(Path(os.environ['TMPDIR']).glob('owned-auto-*'))):
    raise SystemExit('Check owned target, worker directory and installed identities')
print('Parent verified removal and unchanged installed identities')
sys.exit(result.returncode)
PY
```

This separate enrollment path requires explicit consent. It checks the
signed-in native account and its own device inventory, the original machine
proof, installation, workspace and account revision. A setup-only role records
the device generation, owner ID, policy, folder, source provider, readership
and verification revisions. Only after observing that committed enrollment
can the setup role sign its activation time. Reads and saves require both
records. Sources created while enrollment was blocked, or at or before the
activation cutoff, are ineligible. No reusable human session enters the journal.
The paired test above continues to require its independent owner read.

The worker logs out through the 052 handler. It checks cookie removal, session
denial and an inaccessible device list before creating either source or save
key. The two saves use only the original content, idempotency key and
`metadata.source`. The service resolves an exact first-party version and
commits a signed admission before contacting the native writer. A lock
serializes operations per installation, project and device. Both stores use
the same PostgreSQL clock. Capture must occur in a later millisecond. An
older or ambiguous replay stays on hold. A saved confirmation lets an
explicit retry repeat just the device read and reconcile the same decision.
The service waits up to two seconds for the native recheck and capture
response. A timeout leaves the outcome unknown. Late responses are ignored.
SQL may still commit. Only an explicit retry of the same operation can
reconcile it, using the original admission and first-attempt cutoff.

When calibration changes, the service verifies the signed journal before
distinguishing a completed save from an interrupted one. An authorized
retry after a valid refresh returns the same receipt. Only a verified
missing decision can receive a calibration hold. A denied read cannot
establish absence. There is no pending-history import.

A new restricted connection and a freshly constructed service ask a
paraphrased question using local MiniLM and open the full source by its
dated policy receipt. The two original native proposals remain pending.
A separate later owner login verifies both receipts. The worker also tests
conflicting and concurrent saves, failed confirmation, source withdrawal,
consent loss before publication, scoped authority and device revocation.

This proof covers one synthetic account and one enabled folder. The source
repository, account-to-device grant mapping, consent and policy feed, and
calibration labels are fixtures. The native account, enrollment, logout,
capture, device readback and local embeddings run in the private export.
Policy recall uses the development journal. No dashboard control, installed
client transport, package, migration or deployment is provided. Clock
alignment, atomicity across native and journal commits, revocation races
after the final check, durable key storage, service integration and real
policy qualification remain open. A changed writer generation needs fresh
consent. This fixture does not implement replacement enrollment.

### Three actions in separate client processes

The same Auto command above includes the checkout dispatcher. Run the
[offline Python tests](../allura-actions/README.md#beta-3-checkout-proof)
separately. Linux must provide Python 3.11 or newer, Unix sockets and
`/proc/self/fd`. The preparation script copies the checkout selector into
the private export. Each action receives a new empty home under the owned
worker directory, with an isolated route and a test-only launcher. A
private Unix socket forwards the client's JSON-RPC packets to the real
052 machine handler in memory. Only the worker holds the synthetic proof.
No TCP listener, installed launcher or human session is needed for these
actions.

`resume-client.ts` composes the decision service with a separate native
machine. The service reconstructs the scoped signed journal, checks the
current head and readership, and recomputes the original 052 digest from
the full trusted source with the original trace and metadata. A scoped
fixture callback reads the exact capture association and current review state
from the disposable native store. It returns only digest inputs and state.
The service receives no native database grants. The writer's Check also
compares the live native
receipt and bounded excerpt. The reader's Ask uses the approved projection
without permission to inspect the writer's pending proposal. Search keeps
the native approved results alongside the dated policy decision.

For the explicit question “Where did we leave off?” the approved
decision uses Home’s date and tie-breaking rules. Only currently visible
receipts that pass the same client and source checks can participate.
Ordinary questions use the local model to rank relevant decisions.
The [three-action client](../allura-actions/README.md#beta-3-checkout-proof)
recognizes a matching project name after verifying the selected route.

The worker saves a new source after logout and asks why the vegetables
should stay refrigerated. It checks the same policy receipt from a new
writer process and a separately enrolled reader, checks the pending ID from
another empty home, and reconciles identical and changed payloads. It also
opens a native-only proposal, rejects unauthorized inspection and disabled
consent, and checks withdrawal and revocation. A second capture uses an
explicit run trace and tags. After the original signed-out checks, the
owner submits this second proposal through the native review handler. The
owner cannot approve it. An independently authenticated synthetic reviewer
accepts a scoped invitation and approves that exact version. Check separates
its historical policy receipt from the new native state. Writer and reader
both recover the independently approved native hit alongside the first
decision. The first native proposal is still pending. The same read-only
proof succeeds immediately before revocation and fails afterward.

This is a checkout proof. Real launcher negotiation, production enrollment,
a supported native lifecycle provider, policy qualification, release packaging,
deployment and a release decision remain open. The provisional journal has no independent external integrity anchor.

## Private packaged Home and client proof

Run from the checkout root with the prerequisites for the Auto worker,
OpenSSL and the pinned Playwright browser. The builder accepts no paths.
It creates a private directory under `_bmad/render` from a fresh, verified
052 export. The test uses only the existing disposable supervisor.

```bash
set -euo pipefail
umask 077
out=$(python3 -IB tools/homelab/enterprise-dashboard/pack-resume.test.py)
echo "$out"
cat "$out/checks" "$out/validate.log"
export TMPDIR="$out/run"
cd "$TMPDIR/foundation"
python3 -IB - <<'PY'
from pathlib import Path
import hashlib, json, os, re, subprocess, sys
def inventory():
    return sorted(subprocess.check_output(
        ['docker', 'ps', '-a', '--no-trunc', '--format', '{{.ID}} {{.Names}}'], text=True
    ).splitlines())
before = inventory()
inputs = json.loads(Path('release.json').read_bytes())['inputs']
result = subprocess.run(['sh', 'scripts/with-toolchain.sh', 'bun', 'test', 'tests/resume-auto.test.ts'],
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
after = inventory()
work = Path(os.environ['TMPDIR'])
(work / 'test.log').write_text(result.stdout)
(work / 'exit').write_text(str(result.returncode))
started = re.findall(r'"container":"(allura-direct-test-[a-f0-9-]+)"', result.stdout)
removed = re.findall(r'Verified removed owned container (allura-direct-test-[a-f0-9-]+)', result.stdout)
if (len(started) != 1 or started != removed or before != after or any(started[0] in row for row in after)
        or 'Verified private worker directory removed' not in result.stdout or any(work.glob('owned-auto-*'))):
    raise SystemExit('Check the owned target, worker directory and installed identities')
if any(hashlib.sha256(Path(f).read_bytes()).hexdigest() != h for f, h in inputs.items()):
    raise SystemExit('Changed runtime inputs')
print('Verified cleanup and unchanged runtime inputs')
for line in result.stdout.splitlines():
    if line.startswith('{"worker"') or 'Owned test failed at' in line:
        print(line)
sys.exit(result.returncode)
PY
```

The builder compares the archive to a native package built in the same
export. A separate private copy of the pack script omits eleven unused source
modules and includes eleven service modules. The private archive replaces
the unreferenced transform-text example with client-consent. The example
and its scaffold tests remain in the checkout and comparison export. The native verifier enforces
the 160 counted input limit. This build targets 160 counted inputs and the
five separately checked late migrations. It compares all retained bytes,
including the 52 migrations and the compiled dashboard, and checks relative
imports in every shipped TypeScript file. See `verified.json` for the delta
and archive receipt. `unpacked` stays pristine. The test copy in
`run/foundation` adds test-only supervision and synthetic providers outside
the archive. Its imports point at the extracted service modules.

The opt-in entry point is `createResumeApplication` in `src/resume-app.ts`.
It returns a request handler for the supplied dashboard directory, a verified
052 identity installation, its local origin and peer resolver, and optional
laptop and Codex admission settings. The caller supplies separate journal
reader and writer connections, the enrolled project and device, a journal
key, source repository and locator, current human grants and a scoped native
review lookup. The caller owns TLS, resource cleanup and provisioning.
The normal core startup command remains unchanged.

The owner consents once, signs out and saves from the checkout Python client.
Fresh client calls verify the dated reason and both receipt identities.
Chromium signs in through the same handler, checks the decision on Home,
opens full evidence and follows the receipt through Cards and Graph.
A later native review retires the associated automatic decision while a
different authorized decision remains visible. Withdrawal is tested
separately. Session and source checks narrow the delivery race. The journal
and native store do not share an atomic transaction.

## Independent review in a disposable scope

SOC 2 names the independent review workflow. It conveys no compliance
attestation. Auto remains the existing default path. For a separate test
workspace, set `options.mode` and the policy's `requested` to `SOC 2`, set
`rule` to `null`, and call `enableIndependentReview` with explicit owner
consent and the authenticated native device. The signed activation sets the
earliest admissible source time. Reusing an Auto enrollment, changing a
scope or policy, and changing the consent revision invalidate this path.
The human workflow skips scoring.

Supply `reviews` alongside the existing lifecycle provider when constructing
`createResumeApplication`. Its trusted `read` returns scoped capture,
submission, decision and current eligibility evidence. Its `hits` resolves
the exact native search IDs to eligible versions, proposals and original
devices. The supervisor's synthetic authority reads 039, 042 and 051
directly. Application roles retain their existing restrictions. The 042
human decision event and immutable receipt establish authorization at the
time of approval. The current reader must still have access at delivery.

The enrolled writer can save after logout. A new note stays held until the
owner submits that version through native review and another authorized
human approves it. Home and Ask verify the complete event, operation key,
source, readership and current approved head on fresh reads. The decision
is projected from the native receipt without appending another approval.
Check retains the original hold and capture separately. Unverifiable
governed hits are omitted with partial coverage. Independent native results
remain available. The original owner history and review routes retain
native permissions.

If a Save reply is lost, retain the original payload, operation key and
enrollment for explicit reconciliation. A native approval may arrive before
the journal records the initial hold. An identical retry then records
`native approval preceded journal hold` in the signed admission ledger and
stops. The existing native receipt remains intact. No journal decision is
backdated and the item stays out of governed recall. Stop retrying and
have the authorized operator compare the original capture, submission,
decision and admission records. Keep the original key reserved pending
resolution. A separate failed save using a different payload cannot hide
a verified ordinary receipt that predates its admission.

To run the isolated journey, follow the private package instructions above
using `tests/resume-soc.test.ts` and `owned-soc-*` in place of the Auto test
and directory pattern. Use one supervised target at a time. The same test
also runs under the prepared export before packaging.

This demonstration binds one explicitly enrolled writer and its scoped
readers to a small synthetic collection. It scans the signed holds in
bounded groups and uses the existing delivery deadline. A production
authority, scaling tests, atomic coordination across stores and production
installation remain open. The default launcher has no
new route or authority.

## Multiple projects on one installation

The host can pass `additionalProjects` alongside the first
`ProjectProvision`. Supply only projects with verified enrollment.
For each one, supply a unique installation, group and workspace tuple,
a restricted writer and reader, its signed journal key, current grants,
source and audit providers and a lifecycle reader. For changeable policies
also supply the separate Settings role and review evidence provider.
Keep every database role separate from app consent and from other
workspaces. The host owns these connections through service shutdown.

One registered device can serve multiple projects. Before enabling Auto,
verify all intended native grants and the final generation. Each project
needs its own owner authorization and the device's current read and capture
rights. A read-only grant stays read-only. A summarized inventory cannot
prove an additional workspace grant. The signed-in account and machine
share the existing API and quotas. The host pins the workspace identities
at startup and checks live permissions on requests. Switching projects
never copies a setting, receipt or access right. An unconfigured project
keeps its ordinary native behavior. A denied configured project cannot
switch journals.

## Changing memory policy in the private 052 application

Use **Settings → Memory policy** with an explicitly enrolled Auto source
and the original signed folder, audience and rule. The fixture supplies
a separate restricted `settings` SQL connection, a human owner grant with
read and capture rights, native lifecycle and 042/051 review providers.
The Settings connection can inspect enrollment and append signed policy
records. It cannot capture, submit or approve evidence. The journal reader
can inspect the resulting policy. The device writer cannot change policy.
Without the extra connection the existing fixed-mode path stays in place.

Review the impact and confirm the change. Cancel and Escape discard the
preview. The native account, live device inventory, permissions, enrollment
and folder consent are checked again before commit. Each confirmation is
bound to the session, scope and revision. A change takes the admission
lock before the project lock. It appends one signed decision and samples
the prospective cutoff only after observing that committed decision.
A gap before activation leaves the policy held. Check the current policy
and explicitly confirm activation to finish. A lost response triggers a
read only. The browser never resends the change.

A later Auto revision uses the original approved calibration rule. Earlier
automated decisions stay historical. Existing holds and interrupted
reservations are never replayed. Independent approvals keep their native
decision receipt and original policy revision. The checkout client checks
the additional human review binding before accepting a human decision
under Auto. Bahari groups verified exceptions by reason for this owner
and device only. A missing score at capture leaves the original hold intact.
If an automatic approval no longer has a verifiable score or falls below
the threshold in the same revision, Bahari explains why it is missing
from recall. Restoring eligibility preserves its original receipt.
Partial or unavailable review evidence hides counts and leaves verified
policy controls available. A held policy requires explicit activation
before the summary can be checked. Bahari sends no reminders.
The original private saved-note
and native review surfaces remain subject to their existing native grants.

For a fresh export, run the supervised Auto instructions above with
`tests/resume-policy.test.ts` and `owned-policy-*` in the test and cleanup
checks. For the private archive, use those same substitutions in the
package test from `run/foundation`. Run one supervisor at a time and
verify the reported target, process group, directory removal and unchanged
container inventory. Keep the existing timeout. The test uses three fresh
TLS browser sessions with a single journal across handler restarts.
The first switches from Auto to SOC 2 and the second restores Auto.
The third completes an interrupted SOC 2 activation using the same signed
decision and a fresh source cutoff. The checkout Python client and
synthetic accounts exercise disposable native review.
The test includes a paused save, concurrent confirmations, a lost response,
delayed delivery after switching workspaces and a withdrawn source.
The same owner also uses a second enrolled project. The device has
separate grants there. One project uses SOC 2 while the other uses Auto.
Both save under the same source ID and operation key with different
content. The test checks both journals, restarts the application, withdraws
one source and confirms that only the selected policy can change.

The extra connection and its row policies exist only in the disposable
fixture. Production still needs approved provisioning, authority and source
providers, per-scope calibration, concurrency and recovery qualification,
and independent acceptance. No installation or existing selection changes.

## Connected apps in the private 052 application

Supply the optional `clients` provision to `createResumeApplication` on the
isolated test installation. The signed-in owner can open **Connections**,
choose a verified request, select permissions and duration, then review
and confirm. Escape cancels the preview. Removing workspace permissions
retains the app slot. Rotation invalidates the old consent generation
across workspaces. **Settings → Account → Recover app slots** can revoke
a single app after its final workspace assignment disappears. Recovery
shows no workspace history. Legacy rows have no inferred app identity.
A legacy slot can be retired only after the owner confirms an exact
inactive native match. Current, missing, ambiguous and mismatched records
remain occupied. This action leaves native credentials alone. The existing
native device controls still manage timed credentials.

The workspace list distinguishes stored consent from usable permissions.
Search in an additional workspace requires the explicit native search
grant. The primary registration list omits its search flag, so the screen
explains the separate native requirement and checks it at use. An expired
or revoked native registration cannot make its stored permissions usable.

The synthetic server supplies the exact installation and account, current
authority and clock, managed native machine IDs, verified pending candidates
and a fresh issuer observation for each request. The candidate and machine
observation must each match the native identity. The signed ledger has a
separate key and restricted SQL connection. Its capacity covers active and
expired unrevoked registrations, including imported legacy records. It
allows 25 for the provisioned owner and eight for others. Native 052 still
has its own 11 or eight limit and 30-day maximum lifetime. The fixture
advances only the consent clock by 31 days, rebuilds the handler and uses
independently valid native authority. A timed native proof really expires
during the test. No native renewal or hardware attestation is implemented.

The owner endpoint checks the real session and CSRF token. A short-lived
preview binds the selected instance, workspace, operation, generation and
ledger revision. If the full native inventory changes during an unconfirmed
preview, the private handler can start that read over once. It keeps the
original selection, session, cancellation signal and eight-second deadline.
It reads both inventories again, checks authority and requires the original
handle to match. An unrelated device can expire or a temporarily missing
row can return unchanged without closing the preview. A conflict follows
if the handle no longer matches the refreshed snapshot or the inventory
changes again during that read. The preview reflects a verified snapshot.
Before returning a preview the handler checks the account ledger again.
A revocation committed between the original snapshot and this last read
returns a conflict. A later change is still possible. Confirmation checks
the current ledger under lock. Confirmation, ordinary lists and operation
checks never restart.

Confirmation rechecks the owner and current authority under the account
lock. A dropped response triggers one read of the
original operation. An incomplete check keeps that operation key, the
approval cutoff and conflict status in memory for this session and scope.
Returning to the page rechecks it without resending the change. Current
permissions stay visible and read-only while delivery is uncertain. Use
**Check original change** after a minute. An absent operation returns the
owner to a fresh review only after a definitive conflict or a serialized
ledger check strictly past the original approval cutoff. Reloading the page
or ending the session discards the in-memory key. If the outcome is still
unknown, verify the current registration with the owner before trying again.

Machine authorization precedes ordinary and negotiated dispatch. A read
checks consent again before delivery. Capture takes the client account
lock before any admission or project lock and holds it until the native
operation settles. The negotiated two-second response timeout still
returns an unknown result while any unfinished native write retains the
account lock until settlement. Other requests keep their existing lock
timeouts. The stores have separate transactions, so a lost response or cancellation can leave a committed native capture. Keep the
original operation and payload for reconciliation.

Follow the supervised Auto instructions for a fresh prepared export, or
the private package instructions in `run/foundation`. Use
`tests/resume-bind.test.ts` and `owned-bind-*` in the test and cleanup
checks. Run one supervisor at a time. Require nonzero worker, browser
and supervisor checks, exact target and directory removal and unchanged
container inventory. Keep the existing deadline. The synthetic TLS journey
uses the checkout Python connector, both response contracts, an independent
legacy registration, a delayed read, competing changes and account recovery.
The short native registration expires before the browser steps. After a
lost reply the owner checks the original operation while an unrelated device
changes. The page must keep the outcome unconfirmed and withhold confirmation
controls. Returning to Connections verifies the saved operation without
resubmitting it.
The bind worker also uses a separate signed-in application instance with
the same limits to inject inventory changes at specific reads. It checks
the returned preview, exact read counts, denial and cancellation, and
unchanged ledger events. These deterministic checks exercise the private
052 handlers. They cannot establish reliability under live device churn.
Real issuer verification, native renewal, production provisioning and
migration, human accessibility review and release acceptance remain open.

## Native lifetime proof in a disposable export

Run this separately from the 052 dashboard and package. Use the `release/1.3` or `beta-v3`
checkout, existing frozen dependencies, the pinned toolchain, GNU patch and
the already installed PostgreSQL test image. Run one supervisor at a time.
The composer has no destination argument. It creates a new private tree
under `_bmad/render`. Run the following Bash block from the checkout root.

```bash
set -euo pipefail
umask 077
out=$(python3 -B tools/homelab/enterprise-dashboard/prepare-lifetime.test.py)
cd "$out/foundation"
export TMPDIR="$out"
files=(src/{local-identity-{init,persistence,contract,api},local-machine{,-contract,-api},local-account-view,native-lifetime,persistence}.ts
       tests/resume-{lifetime,lifetime-worker}.test.ts tests/resume-owned.ts)
sh scripts/with-toolchain.sh node node_modules/typescript/bin/tsc --strict --target es2022 \
  --module preserve --moduleResolution bundler --types bun --lib es2022 \
  --allowImportingTsExtensions --noEmit --skipLibCheck --noUncheckedIndexedAccess \
  --exactOptionalPropertyTypes "${files[@]}"
sh scripts/with-toolchain.sh node node_modules/eslint/bin/eslint.js --max-warnings 0 "${files[@]}"
docker ps -a --no-trunc --format '{{.ID}} {{.Names}}' | sort > "$out/installed.before"
if grep -q 'allura-direct-test-' "$out/installed.before"; then exit 1; fi
result=0
sh scripts/with-toolchain.sh bun test tests/resume-lifetime.test.ts > "$out/native.log" 2>&1 || result=$?
docker ps -a --no-trunc --format '{{.ID}} {{.Names}}' | sort > "$out/installed.after"
cmp "$out/installed.before" "$out/installed.after"
name=$(grep -Eo '"container":"allura-direct-test-[0-9a-f-]+"' "$out/native.log" | cut -d'"' -f4)
grep -Fx "Verified removed owned container $name" "$out/native.log"
docker ps -a --filter "name=^/$name$" --format '{{.Names}}' > "$out/remaining"
test ! -s "$out/remaining"
grep -Fx 'Verified private worker directory removed' "$out/native.log"
test -z "$(find "$out" -maxdepth 1 -name 'owned-lifetime-*' -print -quit)"
test "$result" -eq 0
grep -E '"worker":"lifetime","childAssertions":[1-9][0-9]*,.*"exit":0' "$out/native.log"
grep -F '2 expect() calls' "$out/native.log"
```

The composer verifies the pilot export at
`81f339ed98309b9dbed24c97c271aadb5ea7202a` against `pilot.sha256` and
compares the lock byte for byte. Its five named inputs from
`5e6647dc8d862247c945bd8065f51e4a49f18c07` have individual SHA-256 pins.
The patch adapts that revision's transition, contract, account readback
and direct listener checks to the pilot. The pilot identity service, desktop
controls, release checks, 52 earlier migrations, tests, UI and lock stay in
place. The supervisor gains the worker name only in the generated tree.
The worker adapts the donor's `tests/system-lifetime.test.ts` setup and
exercises the native account and machine handlers.

The private SQL derives from the donor's 053 capacity, lifetime, grant,
readback and receipt functions. Slot 53 is local to this experiment.
The transition verifies every predecessor in order before reconciliation,
using the SHA-256 of the compact JSON digest array
`b4fb8596efba1e41a4c9728f451261f5ec514461d606a4513c745bf9ae60cfda`.
The independent successor SHA-256 is
`31e4ce65c41c873f0f6ea0688ab2af8ce6e73e837cc6b0674279545104b37042`.
The worker refuses the historical 053 digests from both the donor and
`ef20a0c363c517bd13118523861456aaf58a36b8`. It checks the exact repeat,
original eleven timed registrations, prior grant, receipts and anchor.
The composer records the generated source digest in `prepared.sha256`
before linking dependencies.

A synthetic issuer associates an observation with one request. Confirmation
binds the owner session, installation, account, physical device, app,
instance and exact reviewed fields. The service records an opaque digest
on the original enrollment receipt. Rotation keeps the identity and
invalidates the previous generation. Revoked instances remain in history.
A new enrollment needs a new instance. The project channel also requires its
own matching native pin. Additional project grants need explicit owner
authorization, and approved search needs a separate native decision.
The readback checks quota totals even when the response omits grant details.

In the private 053 profile, an ordinary project app or agent keeps its normal
request allowance across restarts. The trusted host supplies its registered
machine ID and credential fingerprint in `observations.projectPins` after
verifying the enrollment. The ordinary and dedicated lists must have distinct
IDs and fingerprints. Both require a matching live device and instance.
The managed app also requires the registration in its managed inventory,
current application consent and workspace permission. Keep the dedicated
Codex list limited to the existing dedicated devices. A change to either
list requires a fresh service start. No browser or client sets these lists.

The worker checks stored PostgreSQL infinity beyond a 32-day horizon,
observes a timed control expire and performs fresh machine MCP calls after
logout and service reconstruction. No month elapsed during the test.
The proof covers isolated native handlers with synthetic observations.
Live issuer and device verification, automatic proof delivery and rotation,
profile and dashboard integration, the deployed transport, migration adoption,
recovery qualification and release acceptance remain separate work.

## Signed-in connection inventory on the private native successor

Use the same local prerequisites as the native lifetime proof. From the
`release/1.3` or `beta-v3` checkout root, run one supervisor at a time. The test creates a new
ignored export with synthetic accounts and an isolated PostgreSQL target.
Keep its output private. The checkout and the deployed service are never
the test target.

```bash
set -euo pipefail
umask 077
ux="$PWD/tools/homelab/enterprise-dashboard"
out=$(python3 -B "$ux/prepare-inventory.test.py")
echo "$out"
cd "$out/foundation"
export TMPDIR="$out"
sh scripts/with-toolchain.sh bun run typecheck
sh scripts/with-toolchain.sh bun run lint
docker ps -a --no-trunc --format '{{.ID}} {{.Names}}' | sort > "$out/installed.before"
if grep -q 'allura-direct-test-' "$out/installed.before"; then exit 1; fi
result=0
sh scripts/with-toolchain.sh bun test tests/resume-inventory.test.ts > "$out/native.log" 2>&1 || result=$?
echo "Supervisor exit $result"
docker ps -a --no-trunc --format '{{.ID}} {{.Names}}' | sort > "$out/installed.after"
cmp "$out/installed.before" "$out/installed.after"
name=$(grep -Eo '"container":"allura-direct-test-[0-9a-f-]+"' "$out/native.log" | cut -d'"' -f4)
grep -Fx "Verified removed owned container $name" "$out/native.log"
docker ps -a --filter "name=^/$name$" --format '{{.Names}}' > "$out/remaining"
test ! -s "$out/remaining"
grep -Fx 'Verified private worker directory removed' "$out/native.log"
test -z "$(find "$out" -maxdepth 1 -name 'owned-inventory-*' -print -quit)"
test "$result" -eq 0
grep -E '"worker":"inventory","childAssertions":[1-9][0-9]*,"browserAssertions":[1-9][0-9]*,"browserVisits":\[[1-9][0-9]*,[1-9][0-9]*\],"exit":0' "$out/native.log"
grep -F '2 expect() calls' "$out/native.log"
sha256sum "$out"/inventory-{owner,member,partial}-{1440,820,390}.png
```

The new composer checks the original native source digest
`cc82379878bd40a25d0f263d53aa96613cc516d6311d942bf925f7fca8944d74`
before adding the dashboard and records the combined digest in
`inventory.sha256`. A separate copy of the native worker adds two Chromium
visits using fresh loopback TLS listeners. The first runs before the
quota checks and the second after the service abbreviates its response.
The original worker, migration, release verifiers, deadlines and Desktop
Access stay in place. The browser exercises the native sign-in and machine
handlers. Deliberately malformed replies are injected at the browser after
the genuine reads. The Home decision service is outside this fixture.

The generated successor requires the capacity contract in both Connections
and Settings. Check **Connections** for the selected workspace and **Open
account settings → Refresh device list** for account recovery. Match the
six-digit reference within this sign-in when names repeat. It is a display
aid only. Changes still target the original device and generation according
to the native operation. Revoking the whole device affects all workspaces.
An expired credential can occupy a slot. Only a released binding frees one.
A partial response shows direct registrations and per-device grant counts.
Workspace changes are unavailable without verified details. Permanent
rotation and new permanent enrollment require a separate issuer path.

For 052 use the earlier private browser and supervised bind procedures
with a fresh `prepare-resume.test.py` export. The source-tree bind test
also saves private `requests-{1440,820,390}.png` views. It retains consent,
replay, focus recovery and exact retirement checks. Pending requests
are separate from occupied slots and start collapsed on phones. Native
and app limits remain independent. The successor omits that separate
consent view until a managed bridge exists. Neither proof establishes
live activity, real issuer verification, deployment, production migration,
human accessibility review or release acceptance.

### Private 053 signed-in application and recovery

For the combined development profile, run the following at the root of
the `release/1.3` or `beta-v3` checkout with the pinned toolchain, Chromium, Docker and the
local test prerequisites available. Leave database overrides unset.
The script requires an idle disposable test lane and creates its own
private directory under `_bmad/render`. It runs permanent access, timed
access, inventory, Auto, SOC 2 and policy checks on one package. Inspect
`origins.json` for the source and transformation of each packaged file.
Review `journeys.json`, `verified.json`, the supervisor logs and
`run/permanent.json` in the printed directory. A failed run may have
partial evidence only.

```sh
python3 -IB tools/homelab/enterprise-dashboard/verify-permanent.test.py
```

The default source is local Git history. To prepare a private copy of the
two pinned inputs on a machine with both source revisions and exercise
the same tests through that copy, use the following commands.

```sh
dashboard=tools/homelab/enterprise-dashboard
bundle=$(python3 -IB "$dashboard/fixture_sources.py") &&
  ALLURA_BETA3_ARCHIVES="$bundle" python3 -IB "$dashboard/verify-permanent.test.py"
```

The selector accepts only a generated directory name inside the ignored
render directory. To compare both inputs and exercise invalid-source cases,
run `python3 -IB "$dashboard/fixture_sources.test.py"` on the machine
with both revisions. A reviewer with only the approved archives can use
`ALLURA_BETA3_ARCHIVES="$bundle" python3 -IB "$dashboard/fixture_sources.test.py"`.
The private origins report checks the prepared modules and patched source
against the actual package hashes. It records the donor and template
used to render the migration without disclosing the workspace value. Keep these inputs private. A missing or changed input
stops the build. Compare every file named in `unpacked/release.json`
and the manifest itself across builds. Archive timestamps can vary.

The signed-in combined profile uses a synthetic issuer. It exercises
permanent app consent and a cancelled device revocation. A second browser
accepts a read-only invitation, waits for owner confirmation and sets up
account recovery. The test matches displayed times to server observations,
checks the private and shared workspace grants separately and verifies
that the reader's shared workspace cannot enable capture. The reader
sees an empty device list only after the server verifies it.

The same test restores a stopped pair of databases on one disposable
server. After unattended recall, a fresh browser signs in with a separate
human grant and checks that Home, Cards and Graph show the same decision,
source and receipt. Home omits the routine review shortcut in Auto.
Authorized reviewers can still open Review from navigation. The shortcut
remains on Home for SOC 2 and for older servers without a decision endpoint.
A new browser checks Home again after withdrawal. Compare the two
`homeChecks` counts in `run/permanent.json` with the browser visits
in `journeys.json`. The screenshots in `run/restored-home-*.png` show
the synthetic owner before withdrawal.

The separate inventory profile still omits app consent. Keep
live enrollment, backup, recovery and cutover acceptance separate from
these development results.

#### Starting the combined private package

The combined 053 development archive exports `startPermanentApplication(host)` from
`src/core-server.ts`. Its ordinary `bun src/core-server.ts` command exits with
`permanent_provisioning_required` before opening a listener. The 052 build
and the installed service keep their own entry points.

A trusted in-process host supplies the verified local identity configuration,
the real peer and native observations, independent app consent observations,
project and lifecycle providers, client negotiation and separate restricted
journal connections. Supply a credential pin for every enrolled writer.
See `PermanentHost` in `src/core-server.ts`. The host must verify the approved
release digest before loading code. The entry checks release contents,
service and dashboard digests and all 53 migrations, then opens the
identity store under its serving lease and loads the packaged dashboard.
Dispatch through `service.fetch(request)`. Stop accepting traffic and await
`service.close()` before closing host-owned connections or taking a copy.
Shutdown waits for admitted requests and any capture transaction still holding
consent after an early error reply. A timeout leaves the save outcome unknown.
Startup failure releases the native pool and any acquired lease.

The packer tests direct and unprovisioned startup, hosted settings, missing
files and changed files with recomputed manifest hashes. The supervised
permanent journey uses this export in four processes with synthetic providers.
For a local HTTPS service, the trusted host calls
`startPermanentListener(host, 'profile')`. It checks the configured leaf
digest, validity interval and hostname, then uses the private address and
port from the installation profile. The browser peer comes from the
accepted socket. The application still needs its independent providers
for app and device observations. The host must await `service.close()`
before releasing the supplied connections. Only the supervised test
uses the explicit `'loopback'` endpoint, which binds a random port on
127.0.0.1 and uses a temporary profile certificate.

For a stopped local installation, `offlineIdentityWitness(config, version)`
checks the signed identity head and the exact migration chain in a read-only
transaction. Use 52 for the predecessor or 53 for this successor. Retain
the returned digest independently with the protected backup. Supply it
as the third argument on a restored copy before starting any service.
A live lease, pending anchor, mismatched profile or differing digest
stops the comparison. This does not freeze writes during a backup. Keep
all writers stopped throughout the operation. Independently verify the
database, decision journal, source versions, grants, later changes and
key availability before reopening. The operator must verify the release
itself before importing this module.

#### Durable source evidence

The combined server module in `src/resume.ts` provides a private evidence
store and a separate SQLite database that records the selected revision.
Use two independent directories outside the release and web root.
`directory` holds source text, versions and audit records. `authority`
holds the enrollment identifier, scope digest and ordered snapshot digests.
Use private, encrypted storage and a dedicated service account. Give both
directories mode 0700. The storage code does not encrypt the files.

1. After the host has verified folder consent, the trusted importer calls
   `initializeSelection({directory, authority}, folder)` once. Protect
   the returned checkpoint separately. An existing selection, even an
   unreadable one, requires reconciliation. Never create a replacement
   selection to recover a missing database.
2. Open the importer with `openSelection(paths, folder, checkpoint)`.
   Call `publish(expected, changes)` with the exact earlier selection
   and a batch of verified first-party versions, withdrawals and audits.
   The importer stages the immutable records, then compares the selected
   revision and digest under a write transaction. A retry of the same
   publication can recover the result. A competing change requires a
   fresh review of the source. Never rebase a withdrawal onto a later
   version automatically.
3. The service uses `openSelectedEvidence(paths, folder, checkpoint, live)`.
   Pass its repository and locator to the application. Supply the current
   folder consent, verified caller and grant checks, the independent
   source binding and the current audit decision through `live`. For a
   business policy, supply the independent `live.businessWorkspaces`
   callback when opening the reader. Keep it outside restored source data.
   The reader checks the retained history before serving a restored copy.
   A grant or binding that cannot be confirmed blocks disclosure.
   A missing audit prevents automatic scoring. Close each handle after use.
4. Preserve the latest checkpoint outside the restore set. Back up
   the source directory, the selector and the matching installation
   and journal while writes are paused. Verify all later changes against
   independent receipts before reopening. A checkpoint can detect a
   rollback only through the revision it covers.

`stageEvidence`, `openEvidence` and `verifyEvidenceHistory` remain available
to hosts that supply their own independently protected selection and
to offline recovery tools. Never select a snapshot by its file name
or modification time. Enforce the same retention and access policy for
every version.

Individual objects and manifests are limited to 32 MiB. The reader loads
the current folder on a head change. Measure real folder sizes before
rollout. A real issuer, approved source and grant feeds, a representative
audit population, protected storage and witnessed paired recovery remain
deployment requirements. No pending records are imported or released.
The internal and loopback entries reject hosted settings. The profile
listener accepts an optional third argument with the verified public
browser `origin`, Access `issuer` and `audience`. This requires an explicit
operator choice matching `ALLURA_DASHBOARD_ORIGIN`, `ALLURA_ACCESS_ISSUER`
and `ALLURA_DASHBOARD_AUDIENCE` together. Keep the public Host and Origin
intact through the tunnel and verify TLS to the original local profile.
The same listener and lease serve both browsers. Access assertion checks
precede native session, CSRF and workspace checks. The public route has
no machine API or trusted laptop login. The entry never selects a
provider itself.
<!-- end combined package guidance -->

#### Checking shutdown during an uncertain save

With the same private prerequisites, run
`python3 -IB tools/homelab/enterprise-dashboard/verify-shutdown.test.py`
from the checkout root. The separate shutdown lane builds a fresh package
and uses the ordinary disposable supervisor and its 120-second limit.
It pauses one synthetic save after native persistence and holds the original
consent transaction during rollback. The caller must receive an unknown
outcome within three seconds of reaching the first pause. Closing the
service must wait for both pauses, then release the lease. The fixture
issues no retry. Review `shutdown-evidence.json` and `shutdown.supervisor.log`
in the printed directory. This single visit supplies no recovery evidence.

#### Comparing browser versions

The managed supervisor defaults to Playwright's bundled Chromium. On
Chromium 156, reading a complete no-store response through a stream can
produce a failed request event. Keep those results. For a separate Linux
x64 comparison, obtain the official Chrome for Testing headless shell
159.0.8154.107 Linux archive. Store it in the existing ignored render
directory as `chrome-headless-shell-159.0.8154.107-linux64.zip`. Set
`ALLURA_BETA3_TEST_BROWSER=chrome-159` only for the managed supervisor
and shutdown runs. The packer verifies the pinned archive before extracting
it into the disposable test tree. It never downloads or installs a browser.
`test-browser.json` records the selected profile. The test manifest covers
the whole extracted tree and launcher. Compare the same response bodies,
timestamps, scopes, permissions, deadlines and cleanup for each run.
This optional executable uses the existing Playwright driver and needs
separate qualification. It changes no application payload or dependency pin.

#### Checking the two startup profiles

The private verifier also runs the historical SDK test from the configured
core source tree. It verifies all files and the manifest from the archive
that the SDK test actually used. The managed application requires the
trusted in-process host even when given a configuration path. Its six
tests exercise the application separately. Inspect `profiles.json`,
`configured-core.log`, `direct-config.log` and `journeys.json` in the
printed directory. A pass for one profile cannot qualify the other.

Keep the two original build trees. Use the configured core's original
`scripts/pack-core.ts` for the SDK and core release tests. Use the
managed application's `scripts/pack-resume.ts` for the combined package.
Never copy one builder over the other. There is no runtime fallback
between them. These are isolated development artifacts. No additional
installed listener is required.

The SDK test performs a frozen installation and model preparation in a
temporary directory. With a verified dependency cache and the pinned model
available, the historical test also supports `ALLURA_TEST_OFFLINE_PACKAGE_CACHE`
on Linux hosts with network namespace isolation. The test copies that cache
privately. Offline results do not exercise the public download path.

#### Versioned host candidate

The separate `allura-permanent-host-v1` command starts one managed 053
profile and passes enrolled requests to that same application. The
original profile continues to serve the browser and legacy clients.
The application still has 165 inputs and refuses unprovisioned direct
startup. The command needs a separately reviewed provider.
This repository supplies no real issuer, operator plan or credentials.

Build and verify the command from the checkout with the pinned toolchain.
The destination must be an existing private directory. The packer creates
a deterministic tar containing only `permanent-host.ts` and `release.json`.
It refuses to replace an existing archive.

```sh
ux=tools/homelab/enterprise-dashboard
python3 -IBS "$ux/pack-host.py" "$PRIVATE_OUTPUT"
sh foundation/scripts/with-toolchain.sh python3 -IBS "../$ux/permanent-host.test.py"
```

The test runs the exact archive command with temporary providers, a
synthetic app and two clients on one project. It checks byte changes,
missing authority, refusal during startup, one-use admission, independent
permissions, withdrawal during delivery and shutdown. The managed package,
network listeners and production authority need separate verification.

After independently verifying the archive, its extracted command and
the runtime dependencies, a **disposable local rehearsal** with a
reviewed provider can use the following invocation. Use Bun 1.3.14 from
the verified toolchain in an isolated directory. Keep the approved plan
digest in the operator's protected launch definition. Computing it from
the current plan at startup would let a replaced plan authorize itself.

```sh
bun --no-install --no-env-file "$VERIFIED_HOST/permanent-host.ts" \
  "$ABSOLUTE_OPERATOR_PLAN" "$APPROVED_PLAN_SHA256"
```

The plan is compact UTF-8 JSON in `JSON.stringify` form, without a trailing
newline. All paths are absolute and canonical. The serving user owns the
plan and provider files and their private directories. Use 0600 for those
files and 0700 for the directories. Serve the verified application and its
frozen dependencies from protected read-only storage. Keep credentials
and signing keys outside the plan and release.

| Field | Required value |
| --- | --- |
| `contract` | `allura-permanent-host-v1` |
| `application` | `directory` and the approved `sha256` of its managed `release.json`. Every listed file is checked before import. |
| `provider` | `module` and its approved `sha256`. Supply a self-contained UTF-8 JavaScript module for the trusted serving process. |
| `identity` | The enrolled `installationId`, `accountId` and `profileDigest` from the operator's verified local configuration. |
| `scopes` | One entry per provisioned project, in host order. Each has `groupId`, `workspaceId` and the policy `device`. Each calling client retains its own registration, native grants and app consent. |
| `enrolled` | The approved loopback `port` (1024–65535 excluding 8443), `clientCaSha256`, directory `issuer`, `issuerKeySha256`, existing `limit` of 8 or 25, independent `holder` public key in base64 DER SPKI and an approved `floor` with `scope`, `revision` and `digest`. |
| `hosted` (optional) | An approved public HTTPS `origin`, Cloudflare Access `issuer` and 64-character hex `audience` for the browser. Omit the entire field for local-only operation. |

The provider exports `openManagedHost(plan, signal)` and returns the
`Provider` contract in [permanent-host.ts](permanent-host.ts). The local
`Host` type describes the minimum view used by the command and its
standalone synthetic tests. A provider for the managed application must
supply the full [PermanentHost](permanent-startup.ts#L13-L14) and pass
[requireProvision](permanent-startup.ts#L43-L60). Verify full provisioning
separately against the managed package. The command pins the selected
project routes before opening the channel. The provider owns the live
account, source evidence, audit, role-restricted connections, review and
enrollment providers. Its channel authenticates each client
through mutual TLS, verifies any negotiation and binds a fresh native
observation to the exact request. It must keep a separate current
registration ticket through delivery, stop admissions on shutdown and
drain accepted work. The host never infers permissions from the plan.
Use bounded acquisition and cleanup, honor cancellation during startup,
and close any partial acquisition before rejecting.

The provider reads the verified local directory head and obtains each
fresh nonce signature from a separate Ed25519 holder outside the restored
state. The host verifies the installation, owner, issuer key and quota
binding, freshness and monotonic head. Both startup checks must succeed
before profile admission. A missing or stale observation stops dispatch
or withholds the ready response. A failed Save reply can leave an unknown
outcome. Retain its original operation key and check the receipt before
taking any further action. A normal SIGTERM or SIGINT stops admissions,
drains both listeners and closes the providers.

**Browser entry through Cloudflare Access.** A local-only plan requires
all three hosted variables to be absent. For the public browser also
supply `ALLURA_DASHBOARD_ORIGIN`, `ALLURA_ACCESS_ISSUER` and
`ALLURA_DASHBOARD_AUDIENCE` from the operator's approved settings.
The host checks exact agreement with the plan and the application's
`hostedDashboardAccess` contract before acquiring providers and again
when it opens the profile. A partial or mismatched selection stops startup.

Keep TLS verification enabled from the tunnel to the local profile on
port 8443. Send the public hostname as Host and preserve the browser's
Origin. The separate public browser handler runs `authorizeHostedDashboard`
before rendering. Only the verified issuer and subject supply the abuse
attribution hash. The handler discards supplied attribution and Access
assertions, rejects bearer and machine requests and excludes trusted laptop
login. Both browsers share one native account limiter and serving lease.
Login forms are separate. Allura still verifies its session, CSRF and
workspace rights. The package startup probes use an ephemeral Access key
and synthetic key discovery in a separate test process.

**Installed transition remains separate.** Preserve the
[operator session-policy gate](../pilot-serving/pilot_serving_mounts.py)
and the private state mounts. Switching the installed command to the
verified host still requires approved provider provenance, recovery and
rollback verification, and cutover approval.
