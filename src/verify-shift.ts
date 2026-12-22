import { isDeepStrictEqual } from 'node:util';
import { sha256 } from './patch.js';
import { sameEvidenceRefs } from './repair.js';
import { cycleId, dueTime, iso, seedFor, workload, type Cycle, type Shift } from './shift-state.js';
import { summarizeShift } from './shift-report.js';
import type { Observation } from './traffic.js';
import { passed } from './verification.js';

function ordered(times: string[], start: string, end: string) {
  let previous = start;
  for (const time of times) {
    if (!time || !Number.isFinite(Date.parse(time)) || iso(Date.parse(time)) !== time || time < previous || time > end) return false;
    previous = time;
  }
  return true;
}

function validBatch(c: Cycle, events: Observation[], ids: Set<string>) {
  const batch = workload(c.seed);
  return batch.length === events.length && events.every((event, i) => {
    const expected = batch[i]!.expected;
    if (ids.has(event.requestId) || !/^[a-f0-9-]{36}$/.test(event.requestId) || event.ref !== batch[i]!.ref
      || !isDeepStrictEqual(event.expected, { status: expected.status, result: expected.result })) return false;
    ids.add(event.requestId);
    if (event.outcome === 'unexpected') return event.fingerprint === sha256(JSON.stringify(event.observed)).slice(0, 16);
    return event.fingerprint === null && event.observed.status === expected.status && event.observed.result === expected.result
      && event.outcome === (expected.status === 400 ? 'rejected' : 'successful');
  });
}

function reviewTimes(c: Cycle) {
  const review = c.review;
  if (!review) return true;
  const end = review.endedAt!;
  const inside = (times: string[]) => ordered(times, review.startedAt, end);
  return ordered([review.startedAt, end], c.events.at(-1)?.timestamp ?? c.startedAt, c.endedAt!)
    && inside(review.calls.flatMap(call => [call.startedAt, call.endedAt ?? end]))
    && inside(review.case?.stages.map(s => s.timestamp) ?? [])
    && inside(review.repair?.attempts.flatMap(a => [a.startedAt, a.dispatchedAt ?? a.startedAt, a.completedAt ?? end]) ?? []);
}

// Recompute from the individual public deliveries and action receipts. The
// scheduler's elapsed time, counters and claims of success are not inputs.
export function inspectShift(state: Shift) {
  const { config, cycles, startedAt, finishedAt } = state;
  const { usage, repairs, reviews, checks } = summarizeShift(state);
  const live = config.mode === 'shift';
  const expected = live ? Math.ceil(config.durationMs / config.intervalMs) : 3;
  if (!Number.isSafeInteger(expected) || expected < 1 || expected > 1440 || config.scheduled !== expected) throw new Error('Invalid schedule');
  const slots = new Set(cycles.filter(c => c.events.length).map(c => c.slot));
  const missing = Array.from({ length: expected }, (_, i) => i + 1).filter(slot => !slots.has(slot));
  const end = finishedAt ?? cycles.at(-1)?.endedAt ?? startedAt;
  const elapsedSeconds = (Date.parse(end) - Date.parse(startedAt)) / 1000;
  const activity = cycles.flatMap(c => c.events.map(e => e.timestamp));
  const first = activity[0];
  const last = activity.at(-1);
  const span = first && last ? (Date.parse(last) - Date.parse(first)) / 1000 : 0;
  const gaps: string[] = [];
  const idleGaps: { from: string; to: string }[] = [];
  let previousEnd = startedAt;
  const gapUntil = (to: string) => {
    if (live && Date.parse(to) - Date.parse(previousEnd) > 1.5 * config.intervalMs) idleGaps.push({ from: previousEnd, to });
  };
  const ids = new Set<string>();
  const verified = new Set<string>();
  let batches = true;
  let chronology = ordered([startedAt, ...cycles.flatMap(c => [c.startedAt, c.endedAt!]), end], startedAt, iso(Date.now()))
    && ordered(state.interruptions.map(i => i.timestamp), startedAt, iso(Date.now()));
  let prior = 0;
  for (const c of cycles) {
    gapUntil(c.startedAt);
    previousEnd = c.endedAt!;
    const due = dueTime(state, c.slot);
    const lag = Date.parse(c.startedAt) - due;
    if (live && (lag < 0 || lag >= config.intervalMs || c.dueAt !== iso(due))) gaps.push(c.cycleId);
    if (c.slot <= prior || c.slot > expected || c.runId !== state.runId || c.cycleId !== cycleId(c.slot)
      || c.seed !== seedFor(state.runId, c.slot) || !c.epoch.startsWith(`${state.runId}::${state.runId}::${c.cycleId}-`)
      || !validBatch(c, c.events, ids)) batches = false;
    if (c.durationMs !== Date.parse(c.endedAt!) - Date.parse(c.startedAt) || !reviewTimes(c)
      || !ordered(c.events.map(e => e.timestamp), c.startedAt, c.endedAt!)) chronology = false;
    prior = c.slot;
    const r = c.review;
    if (r?.case && (!sameEvidenceRefs(c.events.filter(e => e.fingerprint === r.fingerprint).map(e => e.ref), r.case.evidenceRefs)
      || r.case.fingerprint !== r.fingerprint)) batches = false;
    if (r?.repair?.digest) verified.add(r.repair.digest);
    if (c.checks.length !== verified.size || [...verified].some(d => !c.checks.some(check => check.digest === d))) batches = false;
    for (const check of c.checks) {
      if (!ordered([check.startedAt, ...check.observations.map(e => e.timestamp), check.endedAt], r?.endedAt ?? c.startedAt, c.endedAt!)) chronology = false;
      if (check.before !== c.events.filter(e => e.outcome === 'unexpected').length || (check.after !== null
        && (!validBatch(c, check.observations, ids) || check.after !== check.observations.filter(e => e.outcome === 'unexpected').length))) batches = false;
    }
  }
  gapUntil(end);
  const external = [
    ...usage.calls.map(call => `omega:${call.id}`),
    ...reviews.filter(r => r.repairRequested).map(r => `reservation:${r.fingerprint}`),
    ...repairs.flatMap(r => r.attempts.map(a => `tirion:${r.incident}:${a.number}`)),
  ];
  const duplicates = external.filter((id, index) => external.indexOf(id) !== index);
  for (const review of reviews) {
    const initial = review.calls.filter(call => call.retry === 'none').map(call => call.agent);
    if (new Set(initial).size !== initial.length) duplicates.push(`${review.cycleId}:repeated dispatch`);
    for (const [key, receipt] of Object.entries(review.receipts ?? {})) {
      if (!ordered([receipt.startedAt, receipt.completedAt ?? receipt.failedAt!], review.startedAt, review.endedAt!)) chronology = false;
      if (receipt.executions > 1 && /:(investigation|recommendation)$/.test(key)) duplicates.push(`${review.cycleId}:${key}`);
    }
  }
  const agents = reviews.filter(r => r.case?.handoff && r.case.recommendation && r.receipts?.['case-001:recommendation']?.completedAt
    && (!live || ['investigator', 'repair-lead'].every(agent => r.calls.some(c => c.agent === agent && c.result === 'ok'))));
  const agentActivity = agents.map(r => ({ cycle: r.cycleId, timestamp: r.case!.handoff!.timestamp }));
  const agentSpan = agents.length ? Date.parse(agents.at(-1)!.startedAt) - Date.parse(agents[0]!.startedAt) : 0;
  const distributed = agentSpan >= config.durationMs * 0.6 && agents.length >= 3
    && agents.some(r => Math.abs(Date.parse(r.startedAt) - Date.parse(startedAt) - config.durationMs / 2) <= config.durationMs / 4);
  const withinBudget = reviews.length <= config.reviews && reviews.filter(r => r.repairRequested).length <= config.repairs
    && repairs.every(r => r.attempts.length <= config.attempts && r.attempts.length <= 2);
  const verifiedRepairs = repairs.filter(r => r.status === 'VERIFIED_LOCAL');
  const repairVerification = verifiedRepairs.every(r => r.digest && r.baseline?.mismatches === 3 && r.checks && passed(r.checks))
    && checks.every(c => c.outcome === 'pass' && c.after === 0 && c.invalidPreserved);
  const complete = !!finishedAt && !missing.length && !gaps.length && !idleGaps.length && batches && chronology && withinBudget
    && !duplicates.length && cycles.length === expected && state.lastCompletedCycle === expected;
  const uninterrupted = !state.interruptions.length && !usage.calls.some(c => ['unconfirmed', 'pending'].includes(c.result))
    && !repairs.some(r => r.attempts.some(a => a.outcome === 'unconfirmed'));
  const qualified = live && complete && elapsedSeconds > 21600 && span >= 21600 && elapsedSeconds * 1000 >= config.durationMs
    && distributed && uninterrupted && repairVerification;
  return { runId: state.runId, mode: config.mode, qualified, complete, elapsedSeconds, exceedsSixHours: elapsedSeconds > 21600,
    firstActivity: first ?? null, lastActivity: last ?? null, activitySpanSeconds: span, expectedCycles: expected,
    completedCycles: slots.size, missingCycles: missing, outOfWindow: gaps, unexplainedGaps: idleGaps, timestampOrder: chronology, validBatches: batches,
    agentActivity, distributed, duplicateExternalActions: duplicates, withinBudget, verifiedRepairs: verifiedRepairs.length,
    regressionChecks: checks.length, repairVerification: verifiedRepairs.length ? repairVerification : null,
    repairResults: repairs.map(r => ({ incident: r.incident, status: r.status, digest: r.digest ?? null,
      before: r.baseline?.mismatches ?? null, after: r.checks?.mismatches ?? null })),
    interruptions: state.interruptions, uninterrupted };
}
