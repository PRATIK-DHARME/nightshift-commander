import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import type { AgentWorkflowCheckpoint, HandoffPendingApproval } from '@future-agi/omega-core';
import type { CaseState } from './investigate.js';
import type { RepairState } from './repair.js';
import type { Incident, Observation } from './traffic.js';

export class RecoveryError extends Error {}
export const now = () => new Date().toISOString();
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
// New side effects (e.g. future repairs) must opt into retry only once they
// have an explicit reconciliation strategy. These actions are local/idempotent.
const retryable = new Set(['traffic', 'detection', 'replay', 'handoff', 'report']);
export const repairActions = ['repairIntent', 'baseline', 'repairWorker', 'verification'] as const;
export const caseActions = ['replay', 'investigation', 'diagnosis', 'handoff', 'recommendation'] as const;
export type CaseAction = typeof caseActions[number];
type Receipt = { startedAt: string; completedAt?: string; failedAt?: string; executions: number };
export type RunState = {
  version: 1 | 2 | 3;
  repair?: RepairState;
  revision: number;
  runId: string;
  gitSha: string;
  model: string;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  report?: string;
  stage: string;
  checkpoint?: AgentWorkflowCheckpoint;
  receipts: Record<string, Receipt>;
  completed: string[];
  pending: string[];
  events: Observation[];
  incidents: Incident[];
  cases: CaseState[];
  handoffs: Record<string, HandoffPendingApproval>;
  history: object[];
  recovery: object[];
};

export function checkRunId(id: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)) throw new RecoveryError('Invalid run ID.');
  return id;
}

// Linux/WSL abstract Unix sockets are kernel-owned: exclusive bind, no stale
// PID files or unsafe check-then-unlink takeover, even after SIGKILL.
export async function acquireRun(root: string, runId: string) {
  const path = join(await realpath(root), '.nightshift', 'runs', checkRunId(runId));
  const lock = createServer(socket => socket.destroy());
  try {
    lock.listen(`\0nightshift-${digest(path)}`);
    await once(lock, 'listening');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new RecoveryError('Run already owned by another worker.');
    throw error;
  }
  return lock;
}

async function syncDirectory(path: string) {
  const directory = await open(path, 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

// Never truncate a committed snapshot. Sync data before publishing and the
// containing directory afterwards. Only the current owner accesses .next.
export async function atomicWrite(path: string, contents: string) {
  const temp = `${path}.next`;
  await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, path);
  await syncDirectory(dirname(path));
}

function decode(text: string, runId: string): RunState {
  const { checksum, ...state } = JSON.parse(text);
  if (checksum !== digest(JSON.stringify(state)) || ![1, 2, 3].includes(state.version) || state.runId !== runId
    || !Number.isSafeInteger(state.revision) || !/^[a-f0-9]{40,64}$/.test(state.gitSha)
    || !Array.isArray(state.events) || !Array.isArray(state.cases) || !Array.isArray(state.incidents)
    || state.incidents.some((i: Incident) => !/^case-\d{3}$/.test(i.caseId))
    || (state.checkpoint && state.checkpoint.state.input.runId !== runId)) {
    throw new RecoveryError('Invalid checkpoint.');
  }
  return state;
}

async function restore(path: string, runId: string) {
  let state: RunState;
  try {
    state = decode(await readFile(path, 'utf8'), runId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new RecoveryError('Missing checkpoint.');
    throw new RecoveryError('Corrupt checkpoint; no work started.');
  }
  // A kill between file sync and rename can leave a complete newer receipt.
  // A torn write is never allowed to replace the last committed generation.
  const next = await readFile(`${path}.next`, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (next) {
    let candidate: RunState;
    try { candidate = decode(next, runId); } catch { return state; }
    if (candidate.revision === state.revision + 1 && candidate.startedAt === state.startedAt) {
      await rename(`${path}.next`, path);
      await syncDirectory(dirname(path));
      return candidate;
    }
  }
  return state;
}

function plan(state: RunState) {
  return ['traffic', 'detection', ...caseActions.flatMap(action =>
    state.incidents.map(i => `${i.caseId}:${action}`)), ...(state.version === 3 ? repairActions : []), 'report'];
}

export function executionCounts(state: RunState) {
  const entries = Object.entries(state.receipts);
  const count = (action: CaseAction) => entries.reduce((n, [id, r]) => n + (id.endsWith(`:${action}`) ? r.executions : 0), 0);
  return {
    investigation: count('investigation'), replay: count('replay'), repairLead: count('recommendation'),
    duplicates: entries.reduce((n, [, receipt]) => n + receipt.executions - 1, 0),
  };
}

export class RunStore {
  readonly path: string;
  private writeFailed = false;

  private constructor(readonly runtime: string, readonly state: RunState) {
    this.path = join(runtime, 'checkpoint.json');
  }

  static async open(runtime: string, runId: string, gitSha: string, model: string, resume: boolean, repair = false) {
    if (resume) {
      const state = await restore(join(runtime, 'checkpoint.json'), runId);
      if (!state.completedAt && (state.gitSha !== gitSha || state.model !== model)) {
        throw new RecoveryError('Resume requires the original Git revision and model.');
      }
      for (const [key, receipt] of Object.entries(state.receipts)) {
        const action = key.split(':').at(-1)!;
        // The repair controller reconciles its write-ahead worker intent;
        // it never dispatches an attempt left running by another process.
        if (state.version === 3 && repairActions.some(stage => stage === key)) continue;
        const localDiagnosis = state.version >= 2 && action === 'diagnosis';
        if (!receipt.completedAt && !receipt.failedAt && !localDiagnosis && !retryable.has(action)) {
          throw new RecoveryError(`Unconfirmed model action ${key}; reconcile with provider before retrying. No automatic retry.`);
        }
      }
      return new RunStore(runtime, state);
    }
    await mkdir(dirname(runtime), { recursive: true, mode: 0o700 });
    try {
      await mkdir(runtime, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new RecoveryError('Run already exists. Use resume or a new run ID.');
      throw error;
    }
    const store = new RunStore(runtime, {
      version: repair ? 3 : 2, revision: 0, runId, gitSha, model, startedAt: now(), updatedAt: now(), stage: 'created',
      receipts: {}, completed: [], pending: [], events: [], incidents: [], cases: [], handoffs: {}, history: [], recovery: [],
    });
    await store.save();
    return store;
  }

  async save() {
    const state = this.state;
    state.revision++;
    state.updatedAt = now();
    state.completed = Object.keys(state.receipts).filter(key => this.done(key));
    state.pending = plan(state).filter(key => !this.done(key) && !state.cases.some(c => c.status === 'failed' && key.startsWith(`${c.caseId}:`)));
    const checksum = digest(JSON.stringify(state));
    // A provider or tool error handler must never publish a later snapshot over
    // a failed commit. Only a fresh owner may reconcile it from disk.
    if (this.writeFailed) throw new RecoveryError('Checkpoint storage unavailable.');
    try {
      await atomicWrite(this.path, JSON.stringify({ ...state, checksum }, null, 2) + '\n');
    } catch {
      this.writeFailed = true;
      throw new RecoveryError('Checkpoint write failed.');
    }
  }

  done(key: string) { return !!this.state.receipts[key]?.completedAt; }

  async start(key: string) {
    const previous = this.state.receipts[key];
    if (previous?.completedAt) throw new RecoveryError('Refusing duplicate action.');
    this.state.receipts[key] = { startedAt: now(), executions: (previous?.executions ?? 0) + 1 };
    this.state.stage = `${key}:started`;
    await this.save();
  }

  async finish(key: string, failed = false) {
    const receipt = this.state.receipts[key];
    if (!receipt || receipt.completedAt || receipt.failedAt) throw new RecoveryError('Invalid action transition.');
    if (failed) receipt.failedAt = now();
    else receipt.completedAt = now();
    this.state.stage = failed ? `${key}:failed` : key;
    await this.save();
  }
}
