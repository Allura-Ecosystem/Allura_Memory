import {expect} from 'bun:test';
import {createHash} from 'node:crypto';
import type {localIdentityFixture} from './local-account-browser-fixture.ts';
import {identityProfilePreimage} from '../src/local-identity-contract.ts';
import {readMigrationManifest} from '../src/persistence.ts';
import {upgradeLocalWorkspace} from '../src/local-identity-init.ts';
import {LocalSecurityAnchor} from '../src/local-identity-anchor.ts';
import {LocalIdentityPersistence} from '../src/local-identity-persistence.ts';

// SHA-256 of the ordered [{version,digest}] manifest at pilot 81f339ed9.
// Check all 52 migration bytes before starting a transition.
export async function upgradeFixture(f:Awaited<ReturnType<typeof localIdentityFixture>>,ownerLogin?:string){
  await f.store.close();
  const migrations=(await readMigrationManifest(true,true,true,true,true,true,true,true,
    true,true,true,true,true,true,true,true)).map(({version,digest})=>({version,digest}));
  expect(migrations).toHaveLength(52);
  expect(createHash('sha256').update(JSON.stringify(migrations)).digest('hex')).toBe(
    '8d1120a1299b6dab9ecb1b4a356eb835236897745e16282e93cf52ff8d8679b6');
  const {config}=f;
  for(const version of [40,41,42,43,44,45,46,47,48,49,51,52]){
    // The approved semantic transition applies 050 and 051 together.
    await upgradeLocalWorkspace(f.owner,config,version>=41,version>=42,version>=43,undefined,
      version>=44,version>=45,version>=46,version>=47,version>=48,version>=49,
      version===49&&ownerLogin?{installationId:config.installationId,ownerLogin}:undefined,version>=49?migrations[48]!.digest:undefined,
      version>=51,version>=51?[migrations[49]!.digest,migrations[50]!.digest]:undefined,
      version===52,version===52?migrations[51]!.digest:undefined);
  }
  return LocalIdentityPersistence.start(f.app,await LocalSecurityAnchor.load(config.securityDirectory),{
    installationId:config.installationId,origin:config.origin,profileDigest:config.profileDigest,
    profilePreimage:identityProfilePreimage(config),migrations,
  });
}
