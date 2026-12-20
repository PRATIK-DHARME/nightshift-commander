import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { OMEGA_HANDOFF_TOOL_NAME } from '@future-agi/omega-core';
import { scriptedModel } from '@future-agi/omega-core/testing';
import { FileMemoryStore } from '@future-agi/omega-memory';
import { exampleIncident } from '../src/contracts.js';
import { runIncident } from '../src/run.js';

const investigation = {
  incidentId: exampleIncident.incidentId,
  likelyCause: 'Inventory call exceeds the gateway deadline',
  evidence: ['Both attempts timed out after 5s'],
};
const recommendation = {
  incidentId: exampleIncident.incidentId,
  correctiveAction: 'Queue the inventory lookup after durable receipt',
  rationale: 'Avoid waiting for inventory before acknowledging the event',
};

function handoff(payload = investigation) {
  return { toolCalls: [{
    id: 'call_1', name: OMEGA_HANDOFF_TOOL_NAME,
    arguments: { agent: 'repair-lead', reason: 'Review timeout', payload },
  }] };
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'nightshift-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function logs() {
    const lines = await readFile(join(dir, 'execution.jsonl'), 'utf8');
    return lines.trim().split('\n').map(line => JSON.parse(line));
  }
  return { dir, logs };
}

test('Omega routes the investigation, persists both checkpoints and timestamps the run', async t => {
  const { dir, logs } = await setup(t);
  const model = scriptedModel({ turns: [handoff(), JSON.stringify(recommendation)] });
  const result = await runIncident(exampleIncident, model, dir);
  assert.deepEqual(model.requests.map(r => r.agent.id), ['investigator', 'repair-lead']);
  const task = model.requests[1]?.messages.find(m => m.role === 'user')?.content;
  assert.equal(typeof task, 'string');
  assert.deepEqual(JSON.parse(String(task).split('Handoff payload: ')[1]!), investigation);
  assert.deepEqual(result.investigation, investigation);
  assert.deepEqual(result.recommendation, recommendation);

  const entries = await logs();
  assert.deepEqual(entries.map(e => e.event), ['investigator.started', 'handoff', 'completed']);
  for (const entry of entries) {
    assert.equal(entry.runId, result.runId);
    assert.equal(new Date(entry.timestamp).toISOString(), entry.timestamp);
  }
  const reopened = new FileMemoryStore(join(dir, 'state.json'));
  const identity = { sessionId: result.runId, ownerId: 'nightshift' };
  const pending = await reopened.get(entries[1].recordId, { identity });
  const final = await reopened.get(entries[2].recordId, { identity });
  assert.ok(pending && final);
  assert.deepEqual(JSON.parse(pending.content), { runId: result.runId, incident: exampleIncident, investigation });
  assert.deepEqual(JSON.parse(final.content), { ...result, incident: exampleIncident });
  assert.equal(await reopened.get(final.id, { identity: { ...identity, sessionId: 'different' } }), undefined);
});

test('invalid incidents fail before any model call', async t => {
  const { dir } = await setup(t);
  const model = scriptedModel({ turns: ['unused'] });
  for (const failures of [[], [{ ...exampleIncident.failures[0], status: 200 }], [{ timestamp: 'yesterday' }]]) {
    await assert.rejects(runIncident({ ...exampleIncident, failures }, model, dir), { name: 'ZodError' });
  }
  assert.equal(model.calls, 0);
});

test('a direct answer cannot bypass the handoff', async t => {
  const { dir } = await setup(t);
  const model = scriptedModel({ turns: [JSON.stringify(recommendation)] });
  await assert.rejects(runIncident(exampleIncident, model, dir), /did not hand off/);
});

test('Omega rejects an empty evidence list before routing', async t => {
  const { dir, logs } = await setup(t);
  const model = scriptedModel({ turns: [handoff({ ...investigation, evidence: [] }), 'Cannot continue'] });
  await assert.rejects(runIncident(exampleIncident, model, dir));
  assert.ok(model.requests.every(r => r.agent.id === 'investigator'));
  assert.deepEqual((await logs()).map(e => e.event), ['investigator.started', 'investigator.failed']);
});

test('a mismatched investigation never reaches Repair Lead', async t => {
  const { dir, logs } = await setup(t);
  const model = scriptedModel({ turns: [handoff({ ...investigation, incidentId: 'other' })] });
  await assert.rejects(runIncident(exampleIncident, model, dir), /Investigation incident ID mismatch/);
  assert.equal(model.calls, 1);
  assert.equal((await logs()).at(-1).event, 'investigator.failed');
});

test('bad Repair Lead output leaves the handoff but no completion', async t => {
  const { dir, logs } = await setup(t);
  for (const reply of ['not JSON', '{}', JSON.stringify({ ...recommendation, incidentId: 'other' })]) {
    const model = scriptedModel({ turns: [handoff(), reply] });
    await assert.rejects(runIncident(exampleIncident, model, dir));
    assert.equal(model.calls, 2);
  }
  const entries = await logs();
  assert.deepEqual(entries.map(e => e.event), Array(3).fill(['investigator.started', 'handoff', 'repair-lead.failed']).flat());
  assert.equal(new Set(entries.map(e => e.runId)).size, 3);
});

test('provider error text is not logged', async t => {
  const { dir, logs } = await setup(t);
  const model = scriptedModel({ turns: [new Error('private-provider-detail')] });
  await assert.rejects(runIncident(exampleIncident, model, dir));
  assert.doesNotMatch(JSON.stringify(await logs()), /private-provider-detail/);
});
