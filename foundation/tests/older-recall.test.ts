import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Identity } from '../src/authentication.ts';
import type { Scope } from '../src/authority.ts';
import { capture, readCaptureReceipt } from '../src/capture.ts';
import { decideProposal } from '../src/decisions.ts';
import { loadLocalEmbedder, type Embedder } from '../src/embedding.ts';
import { captureIndex } from '../src/indexing.ts';
import { scopedHealth } from '../src/operations.ts';
import { appendEvent } from '../src/persistence.ts';
import { submitProposal } from '../src/proposals.ts';
import { AlluraClient } from '../src/consumer-client.ts';
import { createCoreGateway } from '../src/core-api.ts';
import { searchFederated } from '../src/retrieval-federation.ts';
import { searchIndex } from '../src/retrieval-index.ts';
import { fixture } from './lifecycle-fixture.ts';

const semanticQuery = 'What animal is a feline household pet?';
const semanticText = 'Domestic cats are small feline mammals often kept as household pets.';
const eventQuery = 'Which badge colour is required at the Iris release gate?';
const eventText = 'Iris release gates require green badges.';
const filler = 'Ceramic bowls dry beside the pottery kiln.';
const foreignText = semanticQuery + ' Private.';
const privateEventText = eventQuery + ' Private.';

let f: Awaited<ReturnType<typeof fixture>>;
let provider: Embedder;
let gateway: ReturnType<typeof createCoreGateway>;
let server: ReturnType<typeof Bun.serve>;
let client: AlluraClient;
beforeAll(async () => {
  f = await fixture('allura-older-recall');
  provider = await loadLocalEmbedder();
  gateway = createCoreGateway(f.app, f.humanConfig, 'https://allura.example', randomBytes(32), provider);
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: gateway });
  client = new AlluraClient({ endpoint: `http://127.0.0.1:${server.port}/mcp`, ...f.scope,
    allowLoopback: true, token: async () => f.machineToken });
  await client.connect();
});
afterAll(async () => {
  try { await client?.close(); }
  finally { try { await server?.stop(true); } finally { await f?.close(); } }
});

test('older approved versions and owned evidence remain visible past the recency cutoff', async () => {
  const { app, scope, identities } = f;
  const reader = identities.machine;
  const foreignScope = { ...scope, workspaceId: f.foreignWorkspace };
  // Bootstrap the synthetic control workspace with the same two roles as the
  // home fixture. The enrolled machine receives no grant in the control.
  for (const who of ['author', 'reviewer'] as const) {
    await f.owner`INSERT INTO allura.workspace_grants(group_id,workspace_id,principal_id,role,review_approve,issuer)
      VALUES(${scope.groupId},${foreignScope.workspaceId},${f.ids[who]},
        ${who === 'author' ? 'workspace_admin' : 'curator'},${who === 'reviewer'},${f.ids.author})`;
  }

  // There are only five possible document texts in the indexed corpus. Use
  // the installed model once per distinct text. Every source still gets its
  // own claim, digest, model-matched vector and completion receipt.
  const embeddings = new Map<string, number[]>();
  for (const text of [semanticText, eventText, filler, foreignText, privateEventText]) {
    embeddings.set(text, await provider.embed(text));
  }
  const indexingProvider: Embedder = {
    identity: provider.identity,
    embed: async (text, signal) => {
      signal?.throwIfAborted();
      const vector = embeddings.get(text);
      if (!vector) { throw new Error('Unexpected F2 source text'); }
      return vector;
    },
  };
  // The model normalizes all vectors. Dot product is an independent cosine
  // oracle and does not call the application's nearest-neighbor implementation.
  async function similarity(query: string) {
    const vector = await provider.embed(query);
    return (text: string) => embeddings.get(text)!.reduce((sum, v, i) => sum + v * vector[i]!, 0);
  }
  const semanticScore = await similarity(semanticQuery);
  const eventScore = await similarity(eventQuery);
  expect(semanticScore(semanticText)).toBeGreaterThan(Math.max(0.5, semanticScore(filler)));
  expect(semanticScore(foreignText)).toBeGreaterThan(semanticScore(semanticText));
  expect(eventScore(eventText)).toBeGreaterThan(Math.max(0.5, eventScore(filler), eventScore(semanticText)));
  expect(eventScore(privateEventText)).toBeGreaterThan(eventScore(eventText));

  async function approve(actor: Identity, workspace: Scope, source: string, summary: string) {
    const proposal = await submitProposal(app, actor, workspace, { summary, assertionKind: 'observation', evidenceIds: [source] });
    const receipt = JSON.parse(await decideProposal(app, identities.reviewer, workspace, {
      proposalId: proposal.id, reviewedProposalVersion: proposal.version, decision: 'approve',
      rationale: 'Independent synthetic F2 review', evidenceIds: [source], operationKey: randomUUID(),
    }));
    expect(receipt.reviewer_id === f.ids.reviewer && receipt.requester_id !== f.ids.reviewer &&
      receipt.proposal_id === proposal.id && receipt.outcome === 'approved').toBe(true);
    return { id: receipt.semantic_version_id as string, relatedIds: [
      receipt.knowledge_id as string, receipt.receipt_id as string, receipt.event_id as string, proposal.id,
    ] };
  }
  async function index(actor: Identity, workspace: Scope, kind: 'semantic' | 'event', id: string) {
    expect((await captureIndex(app, actor, workspace, kind, id, indexingProvider)).state).toBe('succeeded');
  }
  async function ownEvent(content: string) {
    const receipt = JSON.parse(await capture(app, reader, scope, { idempotency_key: randomUUID(), content }));
    expect(receipt.principal_id === f.ids.machine && receipt.workspace_id === scope.workspaceId).toBe(true);
    await index(reader, scope, 'event', receipt.event_id);
    return { id: receipt.event_id as string, receipt: receipt.receipt_id as string };
  }

  const captureReceipt = await ownEvent(eventText);
  const targetEvent = captureReceipt.id;
  const saved = JSON.parse(await readCaptureReceipt(app, reader, scope, captureReceipt.receipt));
  expect(saved.event_id === targetEvent && saved.principal_id === f.ids.machine).toBe(true);
  const target = await approve(reader, scope, targetEvent, semanticText);
  await index(reader, scope, 'semantic', target.id);
  const privateEvent = await appendEvent(app, identities.author, scope, { content: privateEventText });
  await index(identities.author, scope, 'event', privateEvent);
  const foreignSource = await appendEvent(app, identities.author, foreignScope, { content: foreignText });
  const forbiddenIds: string[] = [];
  const foreignReferences = [foreignSource];
  for (let i = 0; i < 10; i++) {
    const version = await approve(identities.author, foreignScope, foreignSource, foreignText);
    forbiddenIds.push(version.id);
    foreignReferences.push(...version.relatedIds);
    await index(identities.author, foreignScope, 'semantic', version.id);
  }
  const control = await searchIndex(app, identities.author, foreignScope, { query: semanticQuery, mode: 'vector', limit: 10 }, provider);
  const foreignMatches = new Set(control.results.filter(hit => hit.scoreKind === 'cosine_similarity' &&
    hit.score > semanticScore(semanticText)).map(hit => hit.id));
  expect(foreignMatches.size).toBe(10);
  expect(forbiddenIds.every(id => foreignMatches.has(id))).toBe(true);
  const ownerResult = await searchFederated(app, identities.author, scope, { query: eventQuery, status: 'all' }, provider);
  expect(ownerResult.results.some(hit => hit.id === privateEvent && hit.scoreKind === 'cosine_similarity')).toBe(true);

  const forbiddenValues = [...forbiddenIds, ...foreignReferences, foreignText, privateEvent, privateEventText];
  async function request(path: string, body: Record<string, unknown>, workspace = scope.workspaceId) {
    const url = new URL('/api/agent/memory/' + path, 'https://allura.example');
    url.searchParams.set('group_id', scope.groupId);
    url.searchParams.set('workspace_id', workspace);
    const response = await gateway(new Request(url.toString(), { method: 'POST', headers: {
      Authorization: 'Bearer ' + f.machineToken, 'Content-Type': 'application/json',
    }, body: JSON.stringify(body) }));
    const wire = await response.text();
    // Never print private identifiers, citations or content on a test failure.
    expect(forbiddenValues.some(value => wire.includes(value))).toBe(false);
    return { status: response.status, body: JSON.parse(wire) };
  }
  expect((await request('search', { query: semanticQuery, mode: 'vector', limit: 10 }, f.foreignWorkspace)).status).toBe(403);
  const eligibleSemantics = new Set([target.id]);
  const eligibleEvents = new Set([targetEvent]);
  const measurements: { newer: number; path: string; rank: number | null; method: string | null;
    kind?: string | undefined; score?: number }[] = [];
  let seeded = 0;
  for (const newer of [255, 256, 257]) {
    while (seeded < newer) {
      const source = await ownEvent(filler);
      const version = await approve(reader, scope, source.id, filler);
      await index(reader, scope, 'semantic', version.id);
      eligibleEvents.add(source.id);
      eligibleSemantics.add(version.id);
      seeded++;
    }
    const { durable } = await scopedHealth(app, identities.author, scope, provider);
    expect(durable).toMatchObject({ currentSemantic: newer + 1, missingSemanticVectors: 0,
      capturedEvents: newer + 2, missingEventVectors: 0 });
    const exact = await request('get', { id: target.id });
    expect(exact.status).toBe(200);
    expect(exact.body.id === target.id && exact.body.lifecycle === 'current').toBe(true);
    for (const [path, query, selector, expected] of [
      ['text', semanticText, { mode: 'text' }, target.id],
      ['vector', semanticQuery, { mode: 'vector' }, target.id],
      ['hybrid', semanticQuery, { mode: 'hybrid' }, target.id],
      ['profile-approved', semanticQuery, { status: 'approved' }, target.id],
      ['profile-all', semanticQuery, { status: 'all' }, target.id],
      ['profile-event', eventQuery, { status: 'all' }, targetEvent],
    ] as const) {
      const federated = 'status' in selector;
      let data: Record<string, unknown>;
      if (federated) {
        const result = await client.invoke('memory_search', { query, ...selector, limit: 4 });
        const wire = JSON.stringify(result);
        expect(forbiddenValues.some(value => wire.includes(value))).toBe(false);
        data = result.structuredContent!.data as Record<string, unknown>;
      } else {
        const result = await request('search', { query, ...selector, limit: 10 });
        expect(result.status, JSON.stringify({newer,path})).toBe(200);
        data = result.body;
      }
      expect(data.degraded,JSON.stringify({newer,path,paths:data.paths,reason:data.reason})).toBe(false);
      const hits = data.results as { id: string; scoreKind: string; kind?: string; score: number }[];
      expect(hits.every(hit => eligibleSemantics.has(hit.id) ?
        (!federated || hit.kind === 'semantic') :
        (federated && selector.status === 'all' && hit.kind === 'evidence' && eligibleEvents.has(hit.id)))).toBe(true);
      const index = hits.findIndex(hit => hit.id === expected);
      const hit = hits[index];
      measurements.push({ newer, path, rank: hit ? index + 1 : null, method: hit?.scoreKind ?? null,
        ...(hit && federated ? { kind: hit.kind, score: hit.score } : {}) });
    }
    console.log(JSON.stringify({ fixture: 'older-recall', newer, targetVersionId: target.id, targetEventId: targetEvent, model: provider.identity,
      eligibleSemantic: durable.currentSemantic,
      eligibleOwnEvents: durable.capturedEvents - 1, missingSemantic: durable.missingSemanticVectors,
      missingEvents: durable.missingEventVectors, foreignControlMatches: foreignMatches.size,
      exactRank: 1, paths: measurements.filter(measurement => measurement.newer === newer) }));
  }
  async function profileCoverage(status:'approved'|'all',partial:boolean){
    const response=await client.invoke('memory_search',{query:semanticQuery,status,limit:4});
    expect(forbiddenValues.some(value=>JSON.stringify(response).includes(value))).toBe(false);
    expect(response.structuredContent!.data).toMatchObject({degraded:partial,outcome:partial?'partial':'succeeded'});
  }
  // Coverage is private too. Only the event's owner or an evidence reader can
  // observe its missing embedding, and approved-only queries ignore events.
  const hidden=await appendEvent(app,identities.author,scope,{content:privateEventText});
  forbiddenValues.push(hidden);
  await profileCoverage('all',false);
  await capture(app,reader,scope,{idempotency_key:randomUUID(),content:filler});
  await profileCoverage('approved',false);
  await profileCoverage('all',true);
  // Leave the next approved version unindexed. It must count as missing under
  // the same provider even when the target itself already has a valid vector.
  await approve(reader, scope, targetEvent, filler);
  const { durable } = await scopedHealth(app, identities.author, scope, provider);
  expect(durable).toMatchObject({ currentSemantic: 259, missingSemanticVectors: 1 });
  const incomplete = await request('search', { query: semanticQuery, mode: 'vector', limit: 10 });
  expect(incomplete.status).toBe(200);
  expect(incomplete.body.degraded && incomplete.body.reason === 'index_incomplete').toBe(true);

  await profileCoverage('approved',true);

  // Assert after recording every boundary so a miss at 256 cannot hide 257.
  for (const row of measurements) {
    const expectedMethod = row.path === 'hybrid' ? 'reciprocal_rank_fusion' :
      row.path === 'text' ? 'lexical_rank' : 'cosine_similarity';
    expect(row, JSON.stringify(row)).toMatchObject({ rank: 1, method: expectedMethod });
    if (row.path.startsWith('profile-')) {
      const event = row.path === 'profile-event';
      expect(row.kind).toBe(event ? 'evidence' : 'semantic');
      expect(row.score!).toBeCloseTo(event ? eventScore(eventText) : semanticScore(semanticText), 3);
    }
  }
}, 90000);
