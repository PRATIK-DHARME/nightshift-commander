import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireRun } from '../src/durability.js';
import { evidenceCommand } from '../src/shift-evidence.js';
import { summarizeShift } from '../src/shift-report.js';
import { chooseReview, metered } from '../src/shift-review.js';
import { cycleId, seedFor, shiftConfig, workload, type Cycle, type ProviderCall, type Shift } from '../src/shift-state.js';
import { compareBatch, nextSlot, queueCycle, runShift } from '../src/shift.js';
import { ShiftStore } from '../src/shift-store.js';
import { collectTraffic } from '../src/traffic.js';
import { inspectShift } from '../src/verify-shift.js';

const id = 'test-rehearsal';
const config = shiftConfig('rehearse', undefined, undefined, {});
async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'nightshift-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = (name: string) => join(root, 'runs', id, name);
  const run = () => runShift(root, id, config, () => {});
  const verify = () => evidenceCommand(root, id, 'verify-run');
  return { root, file, run, verify };
}

test('offline rehearsal uses real HTTP, Omega handoffs, durable identity and sanitized evidence', async t => {
  const { root, run, file, verify } = await setup(t);
  const state = await run();
  const { metrics, usage } = summarizeShift(state);
  assert.equal(metrics.incidents, 1);
  assert.equal(metrics.duplicates, 8);
  assert.equal(usage.handoffs, 3);
  assert.equal(usage.omegaCalls + usage.workerAttempts, 0);
  assert.equal(new Set(state.cycles.map(c => c.seed)).size, 3);
  assert.equal(state.cycles.flatMap(c => c.events).length, metrics.events);
  assert.equal(new Set(state.cycles.flatMap(c => c.events.map(e => e.requestId))).size, metrics.events);
  const result = await verify();
  assert.ok(typeof result !== 'string' && result.complete, JSON.stringify(result));
  assert.equal(result.qualified, false);
  assert.deepEqual(await run(), state);
  await assert.rejects(runShift(root, id, shiftConfig('shift'), () => {}), /mismatch/);
  const report = await readFile(file('morning-report.md'), 'utf8');
  assert.match(report, /Good Morning, Pratik/);
  assert.match(report, /NON-QUALIFYING/);
  assert.match(report, /IST/);
  assert.match(report, /Investigator → Repair Lead/);
  await rm(file('morning-report.md'));
  assert.equal(await evidenceCommand(root, id, 'report'), report);
  for (const name of ['events.jsonl', 'cycles.jsonl', 'repairs.json', 'incidents.json', 'verification.json', 'usage.json']) {
    const text = await readFile(file(name), 'utf8');
    assert.doesNotMatch(text, /order-|private-token|TIRION_HOME|handoffPending|9007199254740991/);
  }
  await writeFile(file('cycles.jsonl'), '{}\n');
  assert.match(JSON.stringify(await verify()), /"integrity":false/);
  await rm(file('events.jsonl'));
  await assert.rejects(evidenceCommand(root, id, 'report'));
});

test('SIGKILL between cycles resumes the cursor and never repeats completed actions', async t => {
  const { root, run, file, verify } = await setup(t);
  const worker = fileURLToPath(new URL('./shift-worker.js', import.meta.url));
  const child = spawn(process.execPath, [worker, root, id], { timeout: 20000, killSignal: 'SIGKILL' });
  const exit = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve(signal ?? code));
  });
  assert.equal(exit, 'SIGKILL');
  const before = await readFile(file('cycles.jsonl'), 'utf8');
  assert.equal(before.trim().split('\n').length, 1);
  const state = await run();
  assert.equal(state.lastCompletedCycle, 3);
  assert.equal(state.interruptions[0]?.action, 'restart');
  assert.ok((await readFile(file('cycles.jsonl'), 'utf8')).startsWith(before));
  assert.match(JSON.stringify(await verify()), /"uninterrupted":false/);
});

test('ownership excludes a second runner, invalid schedules and excess budgets fail closed', async t => {
  const { root, run } = await setup(t);
  const lock = await acquireRun(root, id);
  try { await assert.rejects(run(), /already owned/); } finally { await lock[Symbol.asyncDispose](); }
  assert.throws(() => shiftConfig('shift', '0'));
  assert.throws(() => shiftConfig('shift', '7', '0'));
  assert.throws(() => shiftConfig('rehearse', '7'));
  for (const name of ['NIGHTSHIFT_MAX_REPAIRS', 'NIGHTSHIFT_MAX_ATTEMPTS']) {
    assert.throws(() => shiftConfig('shift', '7', '10', { [name]: '3' }));
  }
});

test('fake clock only: Omega interval queue rejects early or overlapping work and restores its epoch', async t => {
  const { root } = await setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const options = shiftConfig('shift', '1', '10', { NIGHTSHIFT_MAX_REVIEWS: '0' });
  const store = await ShiftStore.open(root, id, options);
  await queueCycle(store, 1);
  const first = store.state.active!;
  assert.equal(first.slot, 1);
  await queueCycle(store, 1);
  assert.equal(store.state.active, first);
  store.state.cycles.push(first);
  store.state.lastCompletedCycle = 1;
  delete store.state.active;
  t.mock.timers.tick(599999);
  await queueCycle(store, 2);
  assert.equal(store.state.active, undefined);
  t.mock.timers.tick(1);
  await queueCycle(store, 2);
  const restored = await ShiftStore.open(root, id, options);
  assert.equal(restored.state.active?.slot, 2);
  assert.notEqual(restored.state.active?.epoch, first.epoch);
  assert.equal(restored.state.lastCompletedCycle, 1);
});

test('test-only scheduling arithmetic: late wakeups skip windows; reviews span the shift with one repair reservation', async t => {
  const { root } = await setup(t);
  const events = await collectTraffic(join(root, 'capture'), workload(seedFor(id, 1)));
  const config = shiftConfig('shift', '7', '10', {});
  const state: Shift = { runId: id, gitSha: 'a'.repeat(40), config, cycles: [], startedAt: new Date().toISOString(),
    lastCompletedCycle: 0, interruptions: [] };
  assert.equal(nextSlot(state, Date.parse(state.startedAt) + 1_800_000), 4);
  for (let slot = 1; slot <= config.scheduled; slot++) {
    const cycle: Cycle = { runId: id, slot, cycleId: cycleId(slot), startedAt: state.startedAt, dueAt: state.startedAt,
      epoch: '', seed: seedFor(id, slot), events, checks: [] };
    const review = chooseReview(state, cycle);
    if (review) cycle.review = review;
    state.cycles.push(cycle);
  }
  const selected = state.cycles.filter(c => c.review);
  assert.equal(config.scheduled, 42);
  assert.equal(selected.length, 8);
  assert.ok(selected.at(-1)!.slot > 35);
  assert.equal(selected.filter(c => c.review?.repairRequested).length, 1);
  assert.equal(inspectShift(state).qualified, false);
});

test('provider failures and retries are metered separately without persisting private diagnostics', async () => {
  const calls: ProviderCall[] = [];
  const dispatch = metered('cycle-001', calls, async () => {});
  const fail = async () => { throw Object.assign(new Error('private-token'), { stderr: 'unavailable private-token' }); };
  await assert.rejects(dispatch('investigator', fail));
  assert.equal(calls[0]?.result, 'unavailable');
  assert.doesNotMatch(JSON.stringify(calls), /private-token/);
  let count = 0;
  await dispatch('repair-lead', async () => {
    if (++count === 1) throw Object.assign(new Error(), { stderr: '429' });
    return 'ok';
  });
  assert.deepEqual(calls.map(c => c.result), ['unavailable', 'rate-limit', 'ok']);
  assert.equal(calls[2]?.retry, 'rate-limit');
});

test('fresh regression comparison rejects replayed, incomplete and newly accepted invalid inputs', async t => {
  const { root } = await setup(t);
  const batch = workload(seedFor(id, 1)).filter(f => f.expected.status === 400);
  const original = await collectTraffic(join(root, 'original'), batch);
  const fresh = await collectTraffic(join(root, 'fresh'), batch);
  assert.deepEqual(compareBatch(original, fresh), { after: 0, invalidPreserved: true, outcome: 'pass' });
  assert.throws(() => compareBatch(original, original));
  assert.throws(() => compareBatch(original, fresh.slice(1)));
  fresh[0]!.outcome = 'unexpected';
  assert.deepEqual(compareBatch(original, fresh), { after: 1, invalidPreserved: false, outcome: 'regression' });
});

test('test-only fabricated duration and reordered or missing evidence never qualify', async t => {
  const { run, file, verify } = await setup(t);
  const state = await run();
  state.config = shiftConfig('shift', '7', '10', {});
  state.startedAt = new Date(Date.now() - 7 * 3600_000 - 1).toISOString();
  state.cycles.reverse();
  const verdict = inspectShift(state);
  assert.ok(verdict.exceedsSixHours);
  assert.ok(verdict.missingCycles.length > 0);
  assert.equal(verdict.timestampOrder, false);
  assert.equal(verdict.qualified, false);
  const summary = JSON.parse(await readFile(file('shift-summary.json'), 'utf8'));
  await writeFile(file('shift-summary.json'), JSON.stringify({ ...summary, startedAt: state.startedAt }));
  assert.match(JSON.stringify(await verify()), /"integrity":false/);
});
