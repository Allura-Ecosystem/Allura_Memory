#!/bin/sh
# Run with the pinned Node/Bun and the prepared model. No signed-in service required.
set -eu
umask 077
root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd -P)
cd "$root"
test "$#" -eq 0
test "$(bun --version)" = "1.3.14"
test "$(node --version)" = "v24.19.0"
test -z "${ALLURA_DISPOSABLE_DB_URL:-}${ALLURA_DISPOSABLE_DB:-}"
unset HF_TOKEN HF_ACCESS_TOKEN
ux=tools/homelab/enterprise-dashboard
python3 -IB tools/homelab/allura-actions/test_allura_actions.py
python3 -IB "$ux/package_profiles.test.py"
python3 -IBS "$ux/permanent-host.test.py"
set -- "$root/$ux/resume.test.ts" "$root/$ux/resume-assessment.test.ts" "$root/$ux/resume-evidence.test.ts" "$root/$ux/resume-selection.test.ts" "$root/$ux/buzz.test.ts"
(
  cd foundation
  node node_modules/typescript/bin/tsc --noEmit --allowImportingTsExtensions \
    --module preserve --moduleResolution bundler --types bun --target es2022 \
    --lib es2022 --skipLibCheck --strict --noUncheckedIndexedAccess \
    --exactOptionalPropertyTypes "$@" "$root/$ux/permanent-host.ts"
  bun test "$@"
)
node foundation/node_modules/eslint/bin/eslint.js --config foundation/eslint.config.mjs \
  --max-warnings 0 "$ux"/*.ts "$ux"/*.mjs
# These fragments are composed with the pinned UI in private integration.
# Parse every fragment here, including any newly added components.
(
  cd foundation
  node --input-type=module <<'JS'
import fs from 'node:fs';
import ts from 'typescript';
const folder='../tools/homelab/enterprise-dashboard/';
const files=fs.readdirSync(folder).filter(name=>name.endsWith('.tsx'));
for(const name of ['account','navigation','connections','inventory-recovery','buzz-app','resume-home','resume-cards']){
  if(!files.includes(name+'.tsx'))throw new Error('Missing UI input '+name);
}
for(const name of files){
  const file=ts.createSourceFile(name,fs.readFileSync(folder+name,'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  for(const problem of file.parseDiagnostics){
    console.error(name,problem.start,ts.flattenDiagnosticMessageText(problem.messageText,' '));
    process.exitCode=1;
  }
}
console.log('Parsed',files.length,'dashboard inputs');
JS
)
