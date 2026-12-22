import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { runDueOmegaDurableTaskSchedules } from '@future-agi/omega-core';
import { acquireRun, atomicWrite, now, RecoveryError } from './durability.js';
import { sha256 } from './patch.js';
import { collectTraffic, type Observation } from './traffic.js';
import { recheckCandidate } from './verification.js';
import { reviewCycle } from './shift-review.js';
import { existing, ShiftStore } from './shift-store.js';
import { cycleId, dueTime, iso, seedFor, workload, type Config, type Cycle, type Regression, type Shift } from './shift-state.js';
import { publish } from './shift-evidence.js';
import { dashboard } from './shift-report.js';

export function compareBatch(original: Observation[], checked: Observation[]) {
  if (!original.length || original.length !== checked.length || original.some((e, i) => e.ref !== checked[i]?.ref
    || checked[i]?.requestId === e.requestId)) throw new Error('Uncorrelated regression results.');
  const after = checked.filter(e => e.outcome === 'unexpected').length;
  const invalidPreserved = checked.every((e, i) => original[i]?.expected.status !== 400 || e.outcome === 'rejected');
  return { after, invalidPreserved, outcome: after || !invalidPreserved ? 'regression' as const : 'pass' as const };
}

async function regress(store: ShiftStore, cycle: Cycle) {
  for (const [fingerprint, candidate] of Object.entries(store.state.candidates)) {
    if (cycle.checks.some(c => c.fingerprint === fingerprint)) continue;
    const { digest, patch } = candidate;
    const path = join(store.output, `${fingerprint}.patch`);
    const check: Regression = { fingerprint, digest, startedAt: now(), endedAt: '',
      before: cycle.events.filter(e => e.outcome === 'unexpected').length, after: null,
      invalidPreserved: false, outcome: 'digest-mismatch', observations: [] };
    try {
      if (cycle.review?.repair?.digest === digest && !await existing(path)) await atomicWrite(path, patch);
      const stat = await existing(path);
      if (stat?.isFile() && stat.nlink === 1 && sha256(patch) === digest && sha256(await readFile(path, 'utf8')) === digest) {
        check.outcome = 'unavailable';
        check.observations = await recheckCandidate(store.state.gitSha, candidate, workload(cycle.seed), store.runtime);
        Object.assign(check, compareBatch(cycle.events, check.observations));
      }
    } catch { /* Do not publish sandbox diagnostics or candidate output. */ }
    check.endedAt = now();
    cycle.checks.push(check);
    await store.save();
  }
}

export function nextSlot(state: Shift, at: number) {
  const next = (state.cycles.at(-1)?.slot ?? 0) + 1;
  const { intervalMs, scheduled } = state.config;
  if (!intervalMs) return next;
  // Never backfill an expired window. Its absence remains visible to verification.
  return Math.min(scheduled + 1, Math.max(next, Math.floor((at - Date.parse(state.startedAt)) / intervalMs) + 1));
}

export async function queueCycle(store: ShiftStore, slot: number) {
  const { state } = store;
  const { runId, config } = state;
  const id = cycleId(slot);
  const dueAt = iso(dueTime(state, slot));
  const schedule = { scheduleId: runId, taskId: runId, epochPrefix: id };
  const last = state.cycles.findLast(c => c.slot === state.lastCompletedCycle);
  // Advance from the last successful deadline, never claim a missed tick ran.
  const intervalMs = last ? (slot - last.slot) * config.intervalMs : config.intervalMs;
  await runDueOmegaDurableTaskSchedules({
    schedules: [config.intervalMs ? { ...schedule, cadence: 'interval', intervalMs,
      ...(last && { lastRunAt: last.dueAt }) } : { ...schedule, cadence: 'manual' }],
    force: config.mode !== 'shift',
    queue: { async queueDueTask(plan, { scheduleRunKey }) {
      if (state.active || state.cycles.some(c => c.slot === slot || c.epoch === scheduleRunKey)) return false;
      state.active = { runId, cycleId: id, slot, epoch: scheduleRunKey, dueAt: config.intervalMs ? dueAt : plan.generatedAt,
        startedAt: now(), seed: seedFor(runId, slot), events: [], checks: [] };
      await store.save();
      return true;
    } },
  });
}

async function monitor(store: ShiftStore, cycle: Cycle, log: (text: string) => void) {
  const { state } = store;
  log(`${now()}  ${cycle.cycleId} · ${cycle.events.length ? 'restoring' : 'capturing'} HTTP workload ${cycle.seed}`);
  if (!cycle.events.length) {
    try {
      cycle.events = await collectTraffic(join(store.runtime, 'traffic', randomUUID()), workload(cycle.seed));
    } catch { cycle.failure = 'Receiver capture failed'; }
    await store.save();
  }
  if (cycle.events.length) {
    log(`${now()}  ${cycle.events.length} deliveries · ${cycle.events.filter(e => e.fingerprint).length} unexpected`);
    await reviewCycle(store, cycle);
    if (cycle.review) log(`${now()}  Omega · ${cycle.review.failure ?? cycle.review.case?.status} · ${cycle.review.repair?.status ?? 'no repair'}`);
    await regress(store, cycle);
    for (const c of cycle.checks) log(`${c.endedAt}  Candidate · ${c.outcome} · ${c.before} → ${c.after ?? 'unknown'} mismatches`);
    state.lastCompletedCycle = cycle.slot;
  }
  cycle.endedAt = now();
  cycle.durationMs = Date.parse(cycle.endedAt) - Date.parse(cycle.startedAt);
  state.cycles.push(cycle);
  delete state.active;
  await flush(store);
}

async function flush(store: ShiftStore) {
  store.state.publicationPending = true;
  await store.save();
  await publish(store);
  delete store.state.publicationPending;
  await store.save();
}

export async function runShift(root: string, id: string, config: Config, log = console.log, signal?: AbortSignal) {
  const lock = await acquireRun(root, id);
  try {
    const store = await ShiftStore.open(root, id, config);
    const { state } = store;
    if (state.publicationPending) await flush(store);
    if (state.finishedAt) {
      log(dashboard(state));
      return state;
    }
    const deadline = Date.parse(state.startedAt) + config.durationMs;
    log(dashboard(state));
    while (!signal?.aborted) {
      if (state.active) {
        await monitor(store, state.active, log);
        log(dashboard(state));
        continue;
      }
      const at = Date.now();
      const slot = nextSlot(state, at);
      const done = slot > config.scheduled;
      const due = done ? deadline : dueTime(state, slot);
      if (at < due) {
        await wait(Math.min(60_000, due - at), undefined, { signal }).catch(error => {
          if (!signal?.aborted) throw error;
        });
        if (process.stdout.isTTY && Date.now() < due && !signal?.aborted) log(dashboard(state));
        continue;
      }
      if (done || (config.durationMs && at >= deadline)) break;
      await queueCycle(store, slot);
      if (!store.state.active) throw new RecoveryError('Omega did not enqueue the due slot. Check system time.');
    }
    if (signal?.aborted) {
      state.interruptions.push({ timestamp: now(), action: signal.reason === 'SIGINT' ? 'SIGINT' : 'SIGTERM',
        slot: state.active?.slot ?? nextSlot(state, Date.now()) });
    } else state.finishedAt = now();
    await flush(store);
    log(dashboard(state));
    return state;
  } finally {
    await lock[Symbol.asyncDispose]();
  }
}
