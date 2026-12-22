import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { acquireRun, atomicWrite, RecoveryError } from './durability.js';
import { sha256 } from './patch.js';
import { morningReport, summarizeShift } from './shift-report.js';
import { checkDirectories, existing, type ShiftStore } from './shift-store.js';
import type { Cycle, Shift } from './shift-state.js';
import type { Observation } from './traffic.js';
import { inspectShift } from './verify-shift.js';

const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const lines = (rows: object[]) => rows.map(row => JSON.stringify(row) + '\n').join('');
const summaryFile = 'shift-summary.json';
const reportFile = 'morning-report.md';
const verdictFile = 'run-verification.json';

function documents(state: Shift) {
  const { incidents, repairs, checks, usage, metrics } = summarizeShift(state);
  const { runId, gitSha, config, startedAt, finishedAt, interruptions, lastCompletedCycle } = state;
  const files: Record<string, string> = {
    'events.jsonl': lines(state.cycles.flatMap(c => c.events.map(e => ({ runId, cycleId: c.cycleId, ...e })))),
    'cycles.jsonl': lines(state.cycles.map(({ events, ...cycle }) => ({ ...cycle, eventCount: events.length, eventsDigest: sha256(lines(events)) }))),
    'incidents.json': json(incidents), 'repairs.json': json(repairs), 'verification.json': json(checks), 'usage.json': json(usage),
    [reportFile]: morningReport(state),
  };
  const digests = Object.fromEntries(Object.entries(files).map(([name, data]) => [name, sha256(data)]));
  const summary = json({ runId, gitSha, config, startedAt, finishedAt, lastCompletedCycle, interruptions, metrics, digests });
  return { files, summary };
}

async function read(path: string) {
  const stat = await existing(path);
  if (!stat?.isFile() || stat.nlink !== 1) throw new RecoveryError('Missing or unsafe evidence.');
  return readFile(path, 'utf8');
}

function parseLines<T>(text: string): T[] {
  return text ? text.trimEnd().split('\n').map(line => JSON.parse(line)) : [];
}

// Use only public deliveries + receipts to recalculate the run. A small
// private commitment detects wholesale rewrites of the public manifest too.
async function load(runtime: string, output: string, runId: string, regenerate: boolean): Promise<Shift> {
  const summary = await read(join(output, summaryFile));
  if (sha256(summary) !== await read(join(runtime, 'manifest.sha256'))) throw new RecoveryError('Untrusted manifest.');
  const metadata = JSON.parse(summary);
  if (metadata.runId !== runId || !/^[a-f0-9]{40}$/.test(metadata.gitSha)) throw new RecoveryError('Wrong run identity.');
  const events = parseLines<Observation & { runId: string; cycleId: string }>(await read(join(output, 'events.jsonl')));
  const rows = parseLines<Omit<Cycle, 'events'> & { eventCount: number; eventsDigest: string }>(await read(join(output, 'cycles.jsonl')));
  const cycles = rows.map(({ eventCount, eventsDigest, ...row }) => {
    const batch = events.filter(e => e.cycleId === row.cycleId).map(({ runId, cycleId, ...event }) => event);
    if (batch.length !== eventCount || sha256(lines(batch)) !== eventsDigest) throw new RecoveryError('Bad event correlation.');
    return { ...row, events: batch };
  });
  const state: Shift = { ...metadata, cycles };
  const expected = documents(state);
  // A report is a view, not proof. Allow re-rendering after presentation
  // changes without relaxing checks on any underlying evidence or metrics.
  const calculated = JSON.parse(expected.summary);
  calculated.digests[reportFile] = metadata.digests[reportFile];
  if (json(calculated) !== summary) throw new RecoveryError('Invalid shift summary.');
  for (const [name, contents] of Object.entries(expected.files)) {
    if (regenerate && name === reportFile) continue;
    const data = await read(join(output, name));
    if (data !== contents && !(name === reportFile && sha256(data) === metadata.digests[name])) {
      throw new RecoveryError('Inconsistent evidence.');
    }
  }
  for (const repair of summarizeShift(state).repairs) {
    if (repair.digest && sha256(await read(join(output, `${repair.incident}.patch`))) !== repair.digest) {
      throw new RecoveryError('Archived patch mismatch.');
    }
  }
  return state;
}

async function verify(runtime: string, output: string, runId: string) {
  let result;
  try {
    result = { ...inspectShift(await load(runtime, output, runId, false)), integrity: true };
  } catch {
    result = { runId, integrity: false, complete: false, qualified: false, error: 'Missing, inconsistent or modified shift evidence.' };
  }
  await atomicWrite(join(output, verdictFile), json(result));
  return result;
}

export async function publish({ runtime, output, state }: ShiftStore) {
  const { files, summary } = documents(state);
  for (const [name, contents] of Object.entries(files)) await atomicWrite(join(output, name), contents);
  await atomicWrite(join(output, summaryFile), summary);
  await atomicWrite(join(runtime, 'manifest.sha256'), sha256(summary));
  return verify(runtime, output, state.runId);
}

export async function evidenceCommand(root: string, runId: string, command: 'verify-run' | 'report') {
  const lock = await acquireRun(root, runId);
  try {
    const { runtime, output } = await checkDirectories(root, runId);
    if (!await existing(join(runtime, 'shift.json'))) throw new RecoveryError('Not a shift ID.');
    if (command === 'verify-run') return await verify(runtime, output, runId);
    const report = morningReport(await load(runtime, output, runId, true));
    await atomicWrite(join(output, reportFile), report);
    return report;
  } finally { await lock[Symbol.asyncDispose](); }
}
