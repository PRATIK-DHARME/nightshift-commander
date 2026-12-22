import { isDeepStrictEqual } from 'node:util';
import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fixtures } from '../sample/fixtures.js';
import { acquireRun, atomicWrite, now, RecoveryError, type RunStore, type repairActions } from './durability.js';
import { investigationSchema, recommendationSchema } from './investigate.js';
import { auditTree, candidateSource, inWorktree, inspectCandidate, PatchError, ScopeError, type Candidate } from './patch.js';
import { IsolationError, WorkerRateLimit, WorkerTimeout } from './sandbox.js';
import { compareReplay, groupIncidents, repairTarget } from './traffic.js';
import { checkSource, originalSuite, passed, type Checks } from './verification.js';
import { runTirion, workerTimeout } from './worker.js';

type Stage = typeof repairActions[number];
type Attempt = {
  number: number; startedAt: string; dispatchedAt?: string; durationMs?: number; completedAt?: string;
  outcome: 'running' | 'candidate' | 'rejected' | 'timeout' | 'unconfirmed' | 'failed';
};
export type RepairState = {
  caseId?: string;
  fingerprint?: string;
  intentAt: string;
  timeoutSeconds: number;
  attempts: Attempt[];
  baseline?: Checks;
  checks?: Checks;
  candidate?: Candidate;
  status?: 'VERIFIED_LOCAL' | 'HELD' | 'FAILED';
  reason?: string;
};

// Injectable only by replacing these functions in offline tests. No CLI,
// environment variable or checkpoint can supply an executable or test double.
export const repairServices = { runTirion, checkSource, originalSuite };

export function sameEvidenceRefs(expected: string[], reported: string[]) {
  const compare = (a: string, b: string) => a.localeCompare(b, 'en');
  return new Set(expected).size === expected.length && isDeepStrictEqual(expected.toSorted(compare), reported.toSorted(compare));
}

function approvedEvidence(store: RunStore) {
  const { cases, events, incidents, gitSha } = store.state;
  const current = cases[0];
  const incident = incidents[0];
  if (cases.length !== 1 || incidents.length !== 1 || !current || !incident || current.status !== 'recommended'
    || !current.handoff || !isDeepStrictEqual(incidents, groupIncidents(events))) return;
  const { caseId, fingerprint, failures } = incident;
  const report = investigationSchema.safeParse(current.investigation);
  const lead = recommendationSchema.safeParse(current.recommendation);
  if (!report.success || !lead.success || lead.data.decision !== 'recommend') return;
  if (![current, report.data, lead.data].every(c => c.caseId === caseId && c.fingerprint === fingerprint)
    || !/^[a-f0-9]{16}$/.test(fingerprint) || !report.data.reproduced || report.data.confidence === 'low'
    || report.data.affectedFile !== repairTarget || !store.done(`${caseId}:recommendation`)
    || !store.done(`${caseId}:replay`) || !store.done(`${caseId}:handoff`)) return;
  const refs = failures.map(f => f.ref);
  const replay = compareReplay(incident, current.replay.flatMap(r => r.event ? [r.event] : []));
  if (!isDeepStrictEqual(current.replay, replay) || !replay.length || replay.some(r => !r.reproduced)
    || !sameEvidenceRefs(refs, report.data.evidenceRefs)
    || failures.some(f => f.outcome !== 'unexpected' || f.observed.site?.file !== repairTarget
      || !fixtures.some(fixture => fixture.ref === f.ref))) return;
  return { gitSha, investigation: report.data, recommendation: lead.data,
    replay: replay.map(({ ref, reproduced }) => ({ ref, reproduced })) };
}

function stop(repair: RepairState, status: 'HELD' | 'FAILED', reason: string) {
  repair.status = status;
  repair.reason = reason;
}

async function delegate(store: RunStore, repair: RepairState, scratch: string, maxAttempts: number) {
  const evidence = approvedEvidence(store);
  if (!evidence) return stop(repair, 'HELD', 'Approval or replay evidence unavailable.');
  if (repair.candidate) return;
  const interrupted = repair.attempts.find(attempt => attempt.outcome === 'running');
  if (interrupted) {
    interrupted.outcome = 'unconfirmed';
    return stop(repair, 'HELD', 'Interrupted worker: outcome unknown. Reconcile manually; no automatic redispatch.');
  }
  const lock = await acquireRun('/', 'nightshift-tirion-worker').catch(() => undefined);
  if (!lock) return stop(repair, 'HELD', 'The exclusive Tirion worker lock is unavailable.');
  try {
    while (repair.attempts.length < Math.min(2, maxAttempts)) {
      const attempt: Attempt = { number: repair.attempts.length + 1, startedAt: now(), outcome: 'running' };
      try {
        repair.candidate = await inWorktree(store.state.gitSha, async (dir, original) => {
          repair.attempts.push(attempt);
          await store.save(); // write-ahead intent: no invocation before sync
          const start = performance.now();
          let body: string;
          try {
            body = await repairServices.runTirion(dir, original, JSON.stringify(evidence), repair.timeoutSeconds, async () => {
              attempt.dispatchedAt = now();
              await store.save();
            });
          } finally {
            attempt.durationMs = Math.round(performance.now() - start);
          }
          await auditTree(dir, false);
          return inspectCandidate(dir, original, candidateSource(original, body));
        }, scratch);
        attempt.outcome = 'candidate';
      } catch (error) {
        if (error instanceof RecoveryError) throw error;
        if (error instanceof WorkerTimeout) attempt.outcome = 'timeout';
        else attempt.outcome = error instanceof PatchError ? 'rejected' : 'failed';
        if (!(error instanceof PatchError) || !repair.attempts.includes(attempt)) throw error;
      } finally {
        attempt.completedAt = now();
      }
      await store.save(); // candidate and successful attempt are one atomic generation
      if (repair.candidate) return;
    }
    stop(repair, 'FAILED', 'No valid single-file candidate within the attempt budget.');
  } finally {
    await lock[Symbol.asyncDispose]();
  }
}

async function verify(store: RunStore, repair: RepairState, scratch: string) {
  const { candidate } = repair;
  if (!candidate || !approvedEvidence(store)) return stop(repair, 'HELD', 'No approved patch to verify.');
  const sha = store.state.gitSha;
  repair.checks = await inWorktree(sha, async (dir, original) => {
    const checked = await inspectCandidate(dir, original, candidate.source);
    if (!isDeepStrictEqual(checked, candidate)) throw new PatchError('Patch digest mismatch.');
    return repairServices.checkSource(dir, true);
  }, scratch);
  repair.checks.offlineSuite = await repairServices.originalSuite(sha).catch(() => false);
  if (!passed(repair.checks)) return stop(repair, 'FAILED', 'Candidate did not pass all independent checks.');
  repair.status = 'VERIFIED_LOCAL';
  repair.reason = 'Human review required. Local evidence only; nothing applied or published.';
}

export async function repairStage(store: RunStore, stage: Stage, maxAttempts = 2) {
  if (store.done(stage)) return;
  const state = store.state;
  if (!state.receipts[stage]) await store.start(stage);
  const repair = state.repair ??= { attempts: [], intentAt: now(), timeoutSeconds: 0 };
  const scratch = resolve(store.runtime, 'worktrees');
  try {
    // An interrupted generation is never trusted or reused. Only the durable
    // candidate and digest may cross the worker/verification boundary.
    await rm(scratch, { recursive: true, force: true });
    await mkdir(scratch, { mode: 0o700 });
    if (!repair.status) {
      if (stage === 'repairIntent') {
        const evidence = approvedEvidence(store);
        if (!evidence) stop(repair, 'HELD', 'Requires one approved, reproducible incident and a validated handoff.');
        else {
          repair.caseId = evidence.investigation.caseId;
          repair.fingerprint = evidence.investigation.fingerprint;
          repair.timeoutSeconds = workerTimeout();
        }
      } else if (stage === 'baseline') {
        repair.baseline = await inWorktree(state.gitSha, dir => repairServices.checkSource(dir, false), scratch);
        if (!repair.baseline.typecheck || !repair.baseline.build || repair.baseline.mismatches !== 3) {
          stop(repair, 'HELD', 'Original build or expected 3/18 baseline not confirmed.');
        }
      } else if (stage === 'repairWorker') {
        if (!store.done('baseline') || repair.baseline?.mismatches !== 3) throw new PatchError('Missing baseline.');
        await delegate(store, repair, scratch, maxAttempts);
      } else await verify(store, repair, scratch);
    }
  } catch (error) {
    if (error instanceof RecoveryError) throw error;
    if (error instanceof IsolationError) stop(repair, 'HELD', error.message);
    else if (error instanceof ScopeError) stop(repair, 'FAILED', 'Unauthorized workspace change. No automatic retry.');
    else if (error instanceof WorkerRateLimit) stop(repair, 'HELD', 'Tirion quota unavailable. No automatic retry.');
    else if (error instanceof WorkerTimeout) stop(repair, 'FAILED', `${stage} timed out. No automatic retry.`);
    else stop(repair, 'FAILED', `${stage} failed. No candidate is approved.`);
  }
  await rm(scratch, { recursive: true, force: true });
  await store.finish(stage);
}

export async function repairEvidence(store: RunStore, directory: string) {
  const { repair, runId, gitSha, completedAt } = store.state;
  if (!repair?.status) throw new RecoveryError('Missing final repair decision.');
  const { candidate, checks, baseline, ...summary } = repair;
  const metadata = { runId, gitSha, completedAt, status: repair.status, caseId: repair.caseId, digest: candidate?.digest ?? null };
  const files = candidate ? [repairTarget] : [];
  const write = (file: string, value: object) => atomicWrite(join(directory, file), JSON.stringify(value, null, 2) + '\n');
  await write('repair.json', { ...summary, ...metadata, worker: 'Tirion', files, changedLines: candidate?.changedLines ?? 0, humanReviewRequired: true });
  await write('verification.json', { ...metadata, baseline: baseline ?? null, candidate: checks ?? null });
  if (candidate) await atomicWrite(join(directory, 'candidate.patch'), candidate.patch);
  const detail = [
    '## Supervised local repair',
    `Probe: ${baseline?.mismatches ?? '—'}/18 → ${checks?.mismatches ?? '—'}/18 mismatches`,
    `Changed files: ${files.join(', ') || 'none'} · ${candidate?.changedLines ?? 0} changed lines`,
    ...(candidate ? [`Patch SHA-256: ${candidate.digest}`] : []),
    `Tirion: ${repair.attempts.length} attempts · ${repair.attempts.reduce((n, a) => n + (a.durationMs ?? 0), 0)} ms`,
    ...Object.entries(checks ?? {}).filter(([, value]) => typeof value === 'boolean')
      .map(([name, value]) => `${name === 'offlineSuite' ? 'Full offline suite (original SHA)' : name}: ${value ? 'PASS' : 'FAIL'}`),
    `Decision: ${repair.status} · ${repair.reason}`,
    'Remaining risk: local fixtures do not cover production traffic. Human review required.',
  ].join('  \n');
  return { detail, files: ['repair.json', 'verification.json', ...(candidate ? ['candidate.patch'] : [])],
    event: { ...metadata, timestamp: completedAt, event: 'repair.decision', files, attempts: repair.attempts.length } };
}
