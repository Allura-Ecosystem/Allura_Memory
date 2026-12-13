// Run in an isolated copy of the patched legacy source with no production configuration.
import { test, expect, mock } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const group = "allura-fixture", name = "shared", bare = "00000000-0000-4000-8000-000000000001";
const original = "tok_" + bare;
const dedicated = { authorization: "Bearer fixture-dedicated" };
const spaced = { authorization: "  Bearer   fixture-dedicated  " };
const ordinary = { authorization: "Bearer fixture-other" };
const digest = createHash("sha256").update(dedicated.authorization).digest("hex");
const row = {
  id: original, group_id: group, workspace_id: "fixture", agent_name: name,
  scopes: ["memory:read", "memory:write"], expires_at: null as Date | null, revoked_at: null as Date | null,
};
const policy = { name: "memory_add", requiredScope: "memory:write", requiresElevatedRole: false };
mock.module("@allura/mcp-server", () => ({ TOOL_POLICIES: { memory_add: policy }, getToolPolicy: () => policy }));
mock.module("./src/lib/auth/scope-derivation", () => ({ deriveScopesForMembershipRole: () => [] }));
mock.module("@/lib/guard/validate-token", () => ({ isValidatedToken: () => false }));
mock.module("@/lib/mcp-token/hash", () => ({
  hashToken: (s: string) => s, prefixOf: (s: string) => s,
  verifyToken: (s: string, expected: string) => s === expected,
}));
mock.module("@/lib/mcp-token/repository", () => ({
  findByPrefix: async (token: string) => ({
    ...row, id: token === "fixture-other" ? "other" : row.id, token_hash: token,
  }),
}));
mock.module("@/lib/circuit-breaker/manager", () => ({ BreakerManager: class {} }));
const {createSessionState} = await import("./src/lib/budget/types");
mock.module("./src/lib/budget/monitor", () => ({
  createBudgetMonitor: ({budgetConfig}: any) => {
    const states = new Map();
    return {
      startSession(id: any) {
        const state = createSessionState(id, budgetConfig.defaults);
        states.set(id.sessionId, state);
        return state;
      },
      getSessionState: (id: any) => states.get(id.sessionId),
    };
  },
}));
const auth = await import("./src/lib/auth/mcp-authenticator");
const budget = await import("./src/mcp/canonical-tools/budget-circuit");
const {checkRateLimit} = await import("./src/lib/health/rate-limiter");
const config = { ALLURA_MCP_TOKEN_SECRET: "fixture-verifier-secret", ALLURA_CODEX_MCP_CREDENTIALS: original + ":" + digest };
const issuer = await auth.createHttpAuthenticator(config, () => "fixture-session");

test("dedicated MCP credentials require normalized bearer, row, workspace and narrow scopes", async () => {
  expect(issuer.isCodexCandidate(dedicated)).toBe(true);
  expect(issuer.isCodexCandidate(spaced)).toBe(true);
  expect(auth.isCodexMemoryPrincipal(await issuer.authenticate(spaced))).toBe(true);
  expect(issuer.isCodexCandidate({authorization: "Bearer"})).toBe(false);
  expect(issuer.isCodexCandidate({authorization: [dedicated.authorization]})).toBe(false);
  expect(issuer.isCodexCandidate(ordinary)).toBe(false);
  expect(issuer.isCodexCandidate({ authorization: "Bearer fixture-wrong" })).toBe(false);
  const principal = await issuer.authenticate(dedicated);
  expect(auth.isCodexMemoryPrincipal(principal)).toBe(true);
  expect(() => principal.prepareMemoryAdd({ group_id: "allura-other" })).toThrow();
  const other = await issuer.authenticate(ordinary);
  const spoof = other.prepareMemoryAdd({ codexBudget: "fake", scope: { codexBudget: "fake" } });
  expect(auth.requireTransportMemoryAddAuthority(spoof.request).codexBudget).toBeUndefined();
  expect(() => auth.requireTransportMemoryAddAuthority({ ...spoof.request })).toThrow();
  row.id = "other";
  expect(auth.isCodexMemoryPrincipal(await issuer.authenticate(dedicated))).toBe(false);
  row.id = original;
  row.scopes.push("admin:roles");
  expect(auth.isCodexMemoryPrincipal(await issuer.authenticate(dedicated))).toBe(false);
  row.scopes.pop();
  row.expires_at = new Date(0);
  await expect(issuer.authenticate(dedicated)).rejects.toThrow("expired");
  row.expires_at = null;
  row.revoked_at = new Date();
  await expect(issuer.authenticate(dedicated)).rejects.toThrow("revoked");
  row.revoked_at = null;
});

test("issued and UUID-only row identifiers must match exactly, including the token namespace", async () => {
  const build = (id: string) => auth.createHttpAuthenticator(
    { ...config, ALLURA_CODEX_MCP_CREDENTIALS: id + ":" + digest }, () => "fixture-session",
  );
  const unprefixed = await build(bare);
  expect(auth.isCodexMemoryPrincipal(await unprefixed.authenticate(dedicated))).toBe(false);
  try {
    row.id = bare;
    expect(auth.isCodexMemoryPrincipal(await unprefixed.authenticate(dedicated))).toBe(true);
    expect(auth.isCodexMemoryPrincipal(await issuer.authenticate(dedicated))).toBe(false);
  } finally {
    row.id = original;
  }
  for (const bad of ["TOK_" + bare, "tok_" + original, bare + "_", "tok_", original + ":x"]) {
    await expect(build(bad)).rejects.toThrow("Invalid dedicated MCP credential configuration");
  }
});

test("mixed callers retain independent counters, time tracking and token checks", async () => {
  const call = async (headers: typeof dedicated) => {
    const caller = await issuer.authenticate(headers);
    if (!issuer.isCodexCandidate(headers) || !auth.isCodexMemoryPrincipal(caller)) {
      if (!checkRateLimit("fixture").allowed) return 429;
    }
    const {request} = caller.prepareMemoryAdd({});
    const {codexBudget} = auth.requireTransportMemoryAddAuthority(request);
    const status = await budget.checkBudget(group, name, "memory_add", codexBudget);
    if (!status.allowed) return 403;
    budget.recordToolCall(group, name, "memory_add", 1, true, codexBudget);
    return 200;
  };
  const codes = await Promise.all(Array.from({ length: 160 }, () => call(dedicated)));
  expect(codes.every(code => code === 200)).toBe(true);
  for (let i=0; i<100; i++) expect(await call(ordinary)).toBe(200);
  expect(await call(ordinary)).toBe(429);
  expect(await call(dedicated)).toBe(200);
  expect(await call(spaced)).toBe(200);
  const enforcer = budget.getBudgetEnforcer()!;
  const principal = await issuer.authenticate(dedicated);
  const key = auth.requireTransportMemoryAddAuthority(principal.prepareMemoryAdd({}).request).codexBudget!;
  const isolated = budget.ensureSession(group, name, key)!;
  const shared = budget.ensureSession(group, name)!;
  expect(enforcer.getSessionState(isolated)?.budgetStatus.consumption).toMatchObject({ toolCalls: 0, timeMs: 162 });
  expect(enforcer.getSessionState(shared)?.budgetStatus.consumption.toolCalls).toBe(100);
  enforcer.updateBudget(isolated, { tokens: 100000 });
  expect(await call(dedicated)).toBe(403);
});

test("gateway keeps non-MCP requests and rejected candidates under the original limiter", () => {
  const source = readFileSync("./src/mcp/canonical-http-gateway.ts","utf8");
  expect(source).toContain('const deferredLimit = (url.pathname === "/mcp" || url.pathname === "/mcp/")');
  expect(source).toContain("if (!deferredLimit && !applyRateLimit(req, res))");
  expect(source).toContain("if (deferredLimit && !isCodexMemoryPrincipal(principal) && !applyRateLimit(req, res))");
  expect(source).toContain("if (deferredLimit && !applyRateLimit(req, res))");
});
