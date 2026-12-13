# Signed-in workspace navigation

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
that module so Back can recover a selection within the same scope. The original
explorer, workspace graph, stylesheets and protection manifests stay intact.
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
