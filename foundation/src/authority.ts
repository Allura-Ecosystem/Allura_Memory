import { isAuthenticated, type Identity } from './authentication.ts';

export class AuthorityError extends Error {
  constructor(public readonly code: 'unauthenticated' | 'forbidden' | 'invalid') {
    super(code);
    this.name = 'AuthorityError';
  }
}
export type PrincipalKind = 'human' | 'service' | 'device' | 'worker';
export type Scope = Readonly<{ groupId: string; workspaceId: string }>;
export const actions = ['memory:read', 'evidence:read', 'memory:capture', 'proposal:write', 'review:read', 'review:approve', 'memory:delete', 'audit:read', 'health:read', 'workspace:grants:manage', 'tenant:member', 'mcp:connect'] as const;
export type Action = typeof actions[number];
const roleActions: Readonly<Record<string, readonly Action[]>> = Object.freeze({
  viewer: ['memory:read'],
  curator: ['memory:read', 'memory:capture', 'proposal:write', 'review:read'],
  workspace_admin: ['memory:read', 'memory:capture', 'proposal:write', 'review:read', 'evidence:read', 'memory:delete', 'audit:read', 'health:read', 'workspace:grants:manage'],
});
export type AuthorityRecord = Scope & {
  principalId: string; kind: PrincipalKind; principalActive: boolean;
  membershipActive: boolean; tenantActive: boolean; workspaceLocked: boolean;
  grantActive: boolean; role: string; reviewApprove: boolean;
  credentialActions?: readonly string[];
};
export interface AuthorityStore {
  // Implementations read CURRENT server-owned binding/membership/grant state.
  resolve(identity: Identity, scope: Scope): Promise<AuthorityRecord | null>;
  selectedConnect?(identity: Identity, scope: Scope): Promise<boolean>;
  resolveMember?(identity: Identity, groupId: string): Promise<{ principalId: string; groupId: string; active: boolean } | null>;
}
export type Authority = Scope & Readonly<{ principalId: string; kind: PrincipalKind; action: Action }>;
const issued = new WeakSet<object>();
export const isAuthority = (value: object): value is Authority => issued.has(value);
function sameActor(admitted:Authority,current:Authority):boolean {
  return isAuthority(admitted) && isAuthority(current) && admitted.principalId===current.principalId &&
    admitted.kind===current.kind && admitted.groupId===current.groupId && admitted.workspaceId===current.workspaceId;
}
// An earlier admission only narrows a fresh resolution. It confers no rights.
export function requireAdmission(admitted:Authority,current:Authority):void {
  if (!sameActor(admitted,current) || admitted.action!==current.action) { throw new AuthorityError('forbidden'); }
}
// A device approval or embedded app can require another action in addition
// to memory:read. Resolve it independently, still for the same admitted reader.
export async function resolveForReader(identity:Identity,scope:Scope,
  action:'workspace:grants:manage'|'review:read'|'evidence:read'|'health:read',
  store:AuthorityStore,admitted:Authority):Promise<Authority>{
  const current=await resolveAuthority(identity,scope,action,store);
  if (!sameActor(admitted,current) || admitted.action!=='memory:read') { throw new AuthorityError('forbidden'); }
  return current;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function validScope(scope: Scope): boolean {
  return !!scope && /^allura-[a-z0-9][a-z0-9-]{0,79}$/.test(scope.groupId) && uuid.test(scope.workspaceId);
}
export function allowedRoleAction(role: string, reviewApprove: boolean, kind: PrincipalKind, action: string): action is Action {
  if (!Object.hasOwn(roleActions, role) || !(actions as readonly string[]).includes(action)) { return false; }
  if (kind !== 'human' && (action === 'review:approve' || action === 'workspace:grants:manage')) { return false; }
  if (action === 'review:approve') { return kind === 'human' && reviewApprove === true; }
  return roleActions[role]!.includes(action as Action);
}
export async function resolveAuthority(identity: Identity, scope: Scope, action: string, store: AuthorityStore): Promise<Authority> {
  if (!isAuthenticated(identity) || identity.expiresAt <= Math.floor(Date.now() / 1000)) { throw new AuthorityError('unauthenticated'); }
  if (!validScope(scope)) { throw new AuthorityError('invalid'); }
  if (identity.kind !== 'human' && identity.selected === true) {
    if(action !== 'mcp:connect' || identity.groupId !== scope.groupId || identity.workspaceId !== scope.workspaceId || identity.actions.length !== 1 || identity.actions[0] !== 'memory:selected:read' || !store.selectedConnect){throw new AuthorityError('forbidden');}
    try{if(!await store.selectedConnect(identity,scope)){throw new Error();}}catch{throw new AuthorityError('forbidden');}
    const authority:Authority=Object.freeze({...scope,principalId:identity.principalId,kind:identity.kind,action});issued.add(authority);return authority;
  }
  if(action === 'mcp:connect'){return resolveAuthority(identity,scope,'memory:read',store);}
  // Admission to access-control commands only. Not a workspace/content grant.
  // Each command independently locks and validates its required authority.
  if (action === 'tenant:member') {
    if (identity.kind !== 'human' || !store.resolveMember) { throw new AuthorityError('forbidden'); }
    let member;
    try { member = await store.resolveMember(identity, scope.groupId); } catch { throw new AuthorityError('forbidden'); }
    if (!member || !uuid.test(member.principalId) || member.groupId !== scope.groupId || member.active !== true) { throw new AuthorityError('forbidden'); }
    if (identity.expiresAt <= Math.floor(Date.now()/1000)) { throw new AuthorityError('unauthenticated'); }
    const authority: Authority = Object.freeze({ ...scope, principalId: member.principalId, kind: 'human', action });
    issued.add(authority); return authority;
  }
  if (identity.kind !== 'human' && (identity.groupId !== scope.groupId || identity.workspaceId !== scope.workspaceId || !identity.actions.includes(action))) {
    throw new AuthorityError('forbidden');
  }
  let row: AuthorityRecord | null;
  try { row = await store.resolve(identity, scope); } catch { throw new AuthorityError('forbidden'); }
  if (identity.expiresAt <= Math.floor(Date.now() / 1000)) { throw new AuthorityError('unauthenticated'); }
  if (!row || !uuid.test(row.principalId) || row.kind !== identity.kind ||
      (identity.kind !== 'human' && row.principalId !== identity.principalId) ||
      (identity.kind !== 'human' && !row.credentialActions?.includes(action)) ||
      row.groupId !== scope.groupId || row.workspaceId !== scope.workspaceId ||
      row.principalActive !== true || row.membershipActive !== true || row.tenantActive !== true || row.grantActive !== true || row.workspaceLocked !== false ||
      !allowedRoleAction(row.role, row.reviewApprove, row.kind, action)) {
    throw new AuthorityError('forbidden');
  }
  const authority: Authority = Object.freeze({ ...scope, principalId: row.principalId, kind: row.kind, action });
  issued.add(authority);
  return authority;
}
