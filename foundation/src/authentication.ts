import { createHash } from 'node:crypto';
import { verifyHumanProof, type HumanConfig, type HumanIdentity } from './human-proof.ts';
export type { HumanConfig } from './human-proof.ts';
import { AuthorityError, type PrincipalKind } from './authority.ts';

export type MachineCredential = Readonly<{
  kind: Exclude<PrincipalKind, 'human'>; principalId: string; groupId: string;
  workspaceId: string; actions: readonly string[]; expiresAt: number; revoked: boolean;
  selected?: true; oauthClientId?: string; oauthResource?: string;
}>;
type MachineIdentity = MachineCredential & Readonly<{ credentialDigest: string }>;
export type Identity = HumanIdentity | MachineIdentity;
const verified = new WeakSet<object>();
export function isAuthenticated(value: object): value is Identity { return verified.has(value); }
function issue<T extends Identity>(value: T): T { Object.freeze(value); verified.add(value); return value; }
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
export function authenticateHuman(tokens: { assertion?: string; cookie?: string }, config: HumanConfig, now = Math.floor(Date.now() / 1000)): HumanIdentity {
  try { return issue(verifyHumanProof(tokens,config,now)); }
  catch { throw new AuthorityError('unauthenticated'); }
}
export async function authenticateMachine(token: string, lookup: (digest: string) => Promise<MachineCredential | null>, now = Math.floor(Date.now() / 1000)): Promise<Identity> {
  try {
    // 256-bit or stronger opaque random tokens, never JWT/browser credentials.
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(token) || !integer(now)) { throw new Error(); }
    const credentialDigest = createHash('sha256').update(token).digest('hex');
    const credential = await lookup(credentialDigest);
    if (!credential || !['service', 'device', 'worker'].includes(credential.kind) || credential.revoked !== false || !integer(credential.expiresAt) || credential.expiresAt <= now || !Array.isArray(credential.actions) || !credential.actions.every(text)) { throw new Error(); }
    return issue({ ...credential, credentialDigest, actions: Object.freeze([...credential.actions]) });
  } catch { throw new AuthorityError('unauthenticated'); }
}
export function requireSameOrigin(expected: string, origin: string | null, fetchSite: string | null): void {
  try {
    const url = new URL(expected);
    if (url.origin !== expected || url.protocol !== 'https:' || origin !== expected || fetchSite !== 'same-origin') { throw new Error(); }
  } catch { throw new AuthorityError('forbidden'); }
}
export function safeReturnTarget(target: string): string {
  try {
    const decoded = decodeURIComponent(target);
    if (!decoded.startsWith('/') || decoded.startsWith('//') || /[\\\x00-\x20]/.test(decoded)) { return '/memory'; }
    const url = new URL(decoded, 'https://local.invalid');
    if (url.origin !== 'https://local.invalid' || /^\/auth(?:\/|$)/i.test(url.pathname)) { return '/memory'; }
    return target;
  } catch { return '/memory'; }
}
