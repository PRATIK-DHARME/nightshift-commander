import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { demoOptions } from '../src/options.js';

const id = 'crash-01';
const worker = fileURLToPath(new URL('./recovery-worker.js', import.meta.url));
async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'nightshift-crash-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, '.nightshift', 'runs', id);
  const directory = join(root, 'runs', id);
  const checkpoint = join(runtime, 'checkpoint.json');
  const saved = async () => JSON.parse(await readFile(checkpoint, 'utf8'));
  async function lines(path: string) {
    return (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  }
  const calls = () => lines(join(root, 'calls.jsonl'));
  function launch(mode: 'demo' | 'pause' | 'resume', fault = 'none', marker = 'Waiting for external termination') {
    const args = [...(mode === 'resume' ? ['resume'] : []), '--run-id', id];
    if (mode === 'pause') args.push('--pause-after', 'diagnosis');
    const child = spawn(process.execPath, [worker, root, fault, ...args], { timeout: 20_000, killSignal: 'SIGKILL' });
    let markReady!: () => void;
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => {
        output += chunk;
        if (output.includes(marker)) markReady();
      });
    }
    const exit = new Promise<{ code: number | null; signal: string | null; output: string }>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal, output }));
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exit;
    });
    const wait = async () => {
      await Promise.race([ready, exit.then(result => { throw new Error(`Early exit: ${result.output}`); })]);
      return output;
    };
    const kill = async () => {
      assert.ok(child.kill('SIGKILL'));
      assert.equal((await exit).signal, 'SIGKILL');
    };
    return { pid: child.pid, wait, exit, kill };
  }
  return { launch, directory, checkpoint, calls, saved, lines };
}

test('kill after diagnosis, exclude competing owners, resume native handoff and never repeat completed work', async t => {
  const { launch, directory, checkpoint, calls, saved, lines } = await setup(t);
  const demo = launch('pause');
  const message = await demo.wait();
  assert.ok(message.includes(`Node worker PID: ${demo.pid}`));
  assert.ok(message.includes(checkpoint));
  assert.match(message, /Investigation: 1 \| Replay: 1 \| Repair Lead: 0/);
  const before = await saved();
  assert.equal(before.runId, id);
  assert.match(before.gitSha, /^[a-f0-9]{40,64}$/);
  assert.deepEqual(before.completed, ['traffic', 'detection', 'case-001:replay', 'case-001:investigation', 'case-001:diagnosis']);
  assert.deepEqual(before.checkpoint.nextNodeIds, ['handoff']);
  assert.ok(before.handoffs['case-001'].digest);
  assert.deepEqual(before.pending, ['case-001:handoff', 'case-001:recommendation', 'report']);
  assert.equal(before.cases[0].replay.length, 3);
  assert.equal(before.cases[0].recommendation, undefined);
  const busy = await launch('resume').exit;
  assert.equal(busy.code, 1);
  assert.match(busy.output, /already owned/);
  await demo.kill();
  const resumed = await launch('resume').exit;
  assert.equal(resumed.code, 0, resumed.output);
  assert.match(resumed.output, /Resumed stage: case-001:handoff/);
  assert.match(resumed.output, /Investigation: 1 \| Replay: 1 \| Repair Lead: 1 \| Duplicate actions: 0/);
  const after = await saved();
  assert.equal(after.checkpoint.phase, 'finished');
  assert.deepEqual(after.pending, []);
  assert.equal(after.gitSha, before.gitSha);
  assert.equal(after.receipts.report.executions, 1);
  assert.equal(after.receipts['case-001:handoff'].executions, 1);
  assert.equal(after.startedAt, before.startedAt);
  assert.deepEqual(after.cases[0].investigation, before.cases[0].investigation);
  assert.deepEqual(after.cases[0].replay, before.cases[0].replay);
  const file = join(directory, 'recommendation.json');
  const decision = await readFile(file, 'utf8');
  assert.equal(JSON.parse(decision).cases[0].status, 'recommended');
  const repeated = await launch('resume').exit;
  assert.equal(repeated.code, 0, repeated.output);
  assert.match(repeated.output, /already complete/);
  assert.equal(await readFile(file, 'utf8'), decision);
  assert.deepEqual((await saved()).receipts, after.receipts);
  assert.deepEqual((await calls()).map(c => c.action), ['omega_handoff', 'repair-lead']);
  const recovery = await lines(join(directory, 'recovery.jsonl'));
  assert.deepEqual(recovery.map(r => r.event), ['restored', 'finished', 'restored', 'finished']);
  assert.ok(recovery.every(r => r.runId === id && r.timestamp.endsWith('Z')));
  assert.match((await launch('demo').exit).output, /already exists/);
});

test('the durable replay graph boundary precedes all model calls and survives an interrupted next step', async t => {
  const { launch, checkpoint, saved, calls } = await setup(t);
  const demo = launch('demo', 'after-replay', 'INVESTIGATION NOT DISPATCHED');
  await demo.wait();
  await demo.kill();
  await assert.rejects(calls(), { code: 'ENOENT' });
  const before = await saved();
  assert.deepEqual(before.checkpoint.nextNodeIds, ['investigation']);
  assert.equal(before.receipts['case-001:replay'].executions, 1);
  assert.equal(before.cases[0].replay.length, 3);
  // Simulate a torn next generation rather than a confirmed in-flight call.
  await writeFile(`${checkpoint}.next`, '{');
  const resumed = await launch('resume').exit;
  assert.equal(resumed.code, 0, resumed.output);
  const after = await saved();
  assert.deepEqual(after.receipts['case-001:replay'], before.receipts['case-001:replay']);
  assert.deepEqual(after.cases[0].replay, before.cases[0].replay);
  assert.deepEqual((await calls()).map(c => c.action), ['omega_handoff', 'repair-lead']);
});

test('crash-03: duplicate action labels get one pre-dispatch correction without repeating replay on resume', async t => {
  const { launch, saved, calls } = await setup(t);
  const demo = launch('pause', 'multiple');
  await demo.wait();
  await demo.kill();
  const before = await saved();
  assert.equal(before.receipts['case-001:replay'].executions, 1);
  assert.deepEqual(before.checkpoint.nextNodeIds, ['handoff']);
  const resumed = await launch('resume').exit;
  assert.equal(resumed.code, 0, resumed.output);
  const after = await saved();
  assert.deepEqual(after.cases[0].replay, before.cases[0].replay);
  assert.equal(after.receipts['case-001:replay'].executions, 1);
  assert.deepEqual((await calls()).map(c => c.action), ['omega_handoff', 'omega_handoff', 'repair-lead']);
});

test('single-run recovery accepts the saved Omega handoff after six hours of simulated elapsed time', async t => {
  const { launch, saved, calls } = await setup(t);
  const demo = launch('pause');
  await demo.wait();
  await demo.kill();
  const before = await saved();
  const resumed = await launch('resume', 'six-hours-later').exit;
  assert.equal(resumed.code, 0, resumed.output);
  const after = await saved();
  assert.ok(Date.parse(after.completedAt) - Date.parse(before.updatedAt) >= 6 * 60 * 60 * 1000);
  assert.deepEqual(after.receipts['case-001:replay'], before.receipts['case-001:replay']);
  assert.equal(after.cases[0].status, 'recommended');
  assert.deepEqual((await calls()).map(c => c.action), ['omega_handoff', 'repair-lead']);
});

test('refuses missing or corrupt checkpoints and unsafe IDs without dispatching work', async t => {
  const { launch, checkpoint, calls } = await setup(t);
  assert.throws(() => demoOptions(['resume']));
  assert.throws(() => demoOptions(['--run-id', '../outside']));
  assert.throws(() => demoOptions(['resume', '--run-id', id, '--pause-after', 'diagnosis']));
  const missing = await launch('resume').exit;
  assert.equal(missing.code, 1);
  assert.match(missing.output, /Missing checkpoint/);
  const demo = launch('pause');
  await demo.wait();
  await demo.kill();
  await writeFile(checkpoint, '{"runId":"crash-01"}');
  const corrupt = await launch('resume').exit;
  assert.equal(corrupt.code, 1);
  assert.match(corrupt.output, /Corrupt checkpoint/);
  assert.equal((await calls()).length, 1);
});

for (const stage of ['investigation', 'replay', 'diagnosis', 'recommendation']) {
  test(`SIGKILL during ${stage} receipt rename reconciles the synced generation`, async t => {
    const { launch, saved, calls } = await setup(t);
    const writer = launch('demo', `write:case-001:${stage}`, 'WRITE INTERRUPT');
    await writer.wait();
    await writer.kill();
    assert.equal((await saved()).stage, `case-001:${stage}:started`);
    const resumed = await launch('resume').exit;
    assert.equal(resumed.code, 0, resumed.output);
    assert.match(resumed.output, /Final status: RECOMMENDED/);
    assert.deepEqual((await calls()).map(c => c.action), ['omega_handoff', 'repair-lead']);
    assert.equal((await saved()).receipts['case-001:replay'].executions, 1);
  });
}

test('torn scratch write is ignored; competing resumes are blocked; uncertain model calls are not retried', async t => {
  const { launch, checkpoint, calls } = await setup(t);
  const demo = launch('pause');
  await demo.wait();
  await demo.kill();
  await writeFile(`${checkpoint}.next`, '{"partial":');
  const first = launch('resume', 'inflight', 'MODEL IN FLIGHT');
  await first.wait();
  const competing = await launch('resume').exit;
  assert.equal(competing.code, 1);
  assert.match(competing.output, /already owned/);
  await first.kill();
  const ambiguous = await launch('resume').exit;
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.output, /Unconfirmed model action case-001:recommendation/);
  assert.equal((await calls()).length, 2);
});
