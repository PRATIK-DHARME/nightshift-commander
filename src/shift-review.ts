import { execFileSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { OMEGA_HANDOFF_TOOL_NAME } from '@future-agi/omega-core';
import { functionModel } from '@future-agi/omega-core/testing';
import { now, RecoveryError } from './durability.js';
import { cliProvider, ProviderError, type OmegaDispatch } from './provider.js';
import { groupIncidents, repairTarget, type Incident } from './traffic.js';
import { runDemo } from './workflow.js';
import { existing, type ShiftStore } from './shift-store.js';
import { workload, type Cycle, type ProviderCall, type Review, type Shift } from './shift-state.js';

// This provider is reachable only from the explicitly non-live rehearsal.
// Omega still performs the replay, native handoff, approval and schema checks.
function rehearsalProvider() {
  return functionModel({
    respond(request) {
      const text = String(request.messages.find(m => m.role === 'user')?.content);
      if (request.agent.id === 'repair-lead') {
        const { caseId, fingerprint } = JSON.parse(text.split('Handoff payload: ')[1]!);
        return JSON.stringify({ caseId, fingerprint, decision: 'recommend', files: [repairTarget],
          correctiveAction: 'Convert numeric identifiers to decimal strings before trimming.',
          validation: ['Check integer boundaries and preserve leading zeros.'] });
      }
      const { caseId, fingerprint, failures, expectedRejections, replayObservation } = JSON.parse(text);
      const payload = { caseId, fingerprint, expectedRejections, evidenceRefs: failures.map((f: { ref: string }) => f.ref),
        reproduced: replayObservation.every((r: { reproduced: boolean }) => r.reproduced),
        affectedFile: failures[0].observed.site?.file ?? null, confidence: 'high',
        diagnosis: 'Numeric identifiers failed at a string method in the normalizer.' };
      return { toolCalls: [{ id: 'offline-review', name: OMEGA_HANDOFF_TOOL_NAME,
        arguments: { agent: 'repair-lead', reason: 'Review evidence', payload } }] };
    },
  });
}

function failure(error: unknown): ProviderCall['result'] {
  const diagnostic = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
  if (/429|usage limit|rate.limit|quota/i.test(diagnostic)) return 'rate-limit';
  if (/401|403|expired|unauthorized/i.test(diagnostic)) return 'unauthorized';
  if (error instanceof Error && ('killed' in error && error.killed || error.name === 'AbortError')) return 'timeout';
  return 'unavailable';
}

// Count actual CLI model dispatches (including syntax corrections), not auth
// checks, handoff approvals, agent stages or unknown provider-internal retries.
export function metered(cycleId: string, calls: ProviderCall[], save: () => Promise<void>): OmegaDispatch {
  return async (agent, invoke, signal) => {
    const previous = calls.filter(c => c.agent === agent);
    let retry: ProviderCall['retry'] = previous.length ? 'correction' : 'none';
    if (previous.some(c => c.retry === 'correction')) throw new ProviderError('Correction budget exhausted.');
    for (;;) {
      signal?.throwIfAborted();
      const call: ProviderCall = { id: `${cycleId}-${calls.length + 1}`, agent, startedAt: now(), retry, result: 'pending' };
      calls.push(call);
      await save();
      try {
        const text = await invoke();
        call.result = 'ok';
        return text;
      } catch (error) {
        call.result = failure(error);
        if (call.result !== 'rate-limit' || calls.filter(c => c.retry === 'rate-limit').length >= 2) throw error;
      } finally {
        call.endedAt = now();
        await save();
      }
      retry = 'rate-limit';
      await wait(2000 * 2 ** calls.filter(c => c.retry === 'rate-limit').length, undefined, { signal });
    }
  };
}

function signature(group: Incident) {
  return group.failures.map(f => f.ref).sort((a, b) => a.localeCompare(b, 'en')).join(',');
}

export function chooseReview(state: Shift, cycle: Cycle): Review | undefined {
  const { config, cycles } = state;
  const prior = cycles.flatMap(c => c.review ? [c.review] : []);
  const budget = Math.min(config.reviews, config.scheduled);
  if (prior.length >= budget) return;
  // Release one slot per review window, not a burst after downtime.
  const window = (slot: number) => Math.floor((slot - 1) * budget / config.scheduled);
  if (cycles.some(c => c.review && window(c.slot) === window(cycle.slot))) return;
  const choices = groupIncidents(cycle.events).map(group => {
    const last = cycles.findLast(c => c.review?.fingerprint === group.fingerprint);
    const old = last && groupIncidents(last.events).find(g => g.fingerprint === group.fingerprint);
    const changed = old && (signature(old) !== signature(group) || last?.checks.some(c => c.outcome !== 'pass'));
    return { group, rank: !old ? 0 : changed ? 1 : 2, last: last?.slot ?? 0 };
  });
  const choice = choices.sort((a, b) => a.rank - b.rank || a.last - b.last)[0];
  if (!choice) return;
  const fingerprint = choice.group.fingerprint;
  const reserved = prior.filter(r => r.repairRequested);
  const reasons = ['new', 'changed', 'periodic'] as const;
  return { fingerprint, reason: reasons[choice.rank]!,
    repairRequested: reserved.length < config.repairs && !reserved.some(r => r.fingerprint === fingerprint),
    startedAt: now(), calls: [] };
}

function liveModel(store: ShiftStore, cycle: Cycle, review: Review) {
  if ((process.env.NIGHTSHIFT_MODEL?.trim() || 'omega-cli:openai') !== 'omega-cli:openai') {
    throw new ProviderError('Live shifts require Omega OAuth.');
  }
  const binary = execFileSync('/usr/bin/which', ['omega'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (!isAbsolute(binary)) throw new ProviderError('Omega CLI unavailable.');
  return cliProvider(process.env, metered(cycle.cycleId, review.calls, () => store.save()), binary);
}

export async function reviewCycle(store: ShiftStore, cycle: Cycle) {
  const { state } = store;
  const review = cycle.review ?? chooseReview(state, cycle);
  if (!review || review.endedAt) return;
  cycle.review = review;
  await store.save(); // reserve both budgets before dispatch
  const { fingerprint } = review;
  const checks = state.cycles.flatMap(c => c.checks).filter(c => c.fingerprint === fingerprint);
  const context = { cycle: cycle.slot, reason: review.reason,
    previousOccurrences: state.cycles.flatMap(c => c.events).filter(e => e.fingerprint === fingerprint).length,
    verifiedChecks: checks.filter(c => c.outcome === 'pass').length, regressions: checks.filter(c => c.outcome === 'regression').length };
  const resume = !!await existing(join(store.runtime, '.nightshift', 'runs', cycle.cycleId));
  let started = resume;
  try {
    const model = state.config.mode === 'rehearse' ? rehearsalProvider() : liveModel(store, cycle, review);
    started = true;
    const result = await runDemo(model, store.runtime, undefined, {
      runId: cycle.cycleId, resume, repair: review.repairRequested,
      monitoring: { events: cycle.events, batch: workload(cycle.seed), fingerprint, gitSha: state.gitSha,
        attempts: state.config.attempts, context },
    });
    const current = result.cases[0];
    if (!current || current.fingerprint !== fingerprint) throw new RecoveryError('Inconsistent review receipt.');
    review.case = current;
    review.receipts = result.receipts;
    if (current.failure) review.failure = current.failure.reason;
    if (result.repair) {
      const { candidate, ...repair } = result.repair;
      review.repair = repair;
      // A confirmed pre-handoff failure did not consume a repair case. Never
      // release a worker reservation on an ambiguous or dispatched attempt.
      if (current.failure && !current.handoff && !repair.attempts.length) review.repairRequested = false;
      if (candidate && repair.status === 'VERIFIED_LOCAL') {
        review.repair.digest = candidate.digest;
        state.candidates[fingerprint] = candidate;
      }
    }
  } catch (error) {
    if (!started) review.repairRequested = false;
    review.failure = error instanceof RecoveryError ? 'Review interrupted or unconfirmed; reconcile manually' : 'Omega provider or workflow unavailable';
  }
  for (const call of review.calls) if (call.result === 'pending') call.result = 'unconfirmed';
  review.endedAt = now();
  await store.save();
}
