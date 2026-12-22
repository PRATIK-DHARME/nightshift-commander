import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelProvider } from '@future-agi/omega-core';
import type { Fixture } from '../sample/fixtures.js';
import { acquireRun, atomicWrite, executionCounts, now, RecoveryError, RunStore, type CaseAction, type RunState } from './durability.js';
import { runGraph } from './engine.js';
import { repairEvidence, repairStage } from './repair.js';
import { caseWorkflow, type CaseState, type ReviewContext } from './investigate.js';
import { collectTraffic, groupIncidents, type Observation } from './traffic.js';

function summarize(events: Observation[], cases: CaseState[]) {
  const unexpected = events.filter(e => e.outcome === 'unexpected').length;
  return {
    total: events.length,
    successful: events.filter(e => e.outcome === 'successful').length,
    expectedRejections: events.filter(e => e.outcome === 'rejected').length,
    unexpected, uniqueIncidents: cases.length, duplicateIncidents: unexpected - cases.length,
  };
}

function finalStatus(cases: CaseState[]) {
  if (!cases.length) return 'no incidents';
  if (cases.some(c => c.status === 'failed')) return 'failed';
  if (cases.some(c => c.status === 'escalated')) return 'escalated';
  return 'recommended';
}

function describeCase(c: CaseState) {
  const decision = c.recommendation;
  const lines = [
    `## ${c.caseId} · ${c.fingerprint} · ${c.status}`,
    `Stages: ${c.stages.map(s => s.stage).join(' | ')}`,
    `Evidence: ${c.evidenceRefs.join(', ')} (events.jsonl)`,
    `Replay: ${c.replay.filter(r => r.reproduced).length}/${c.evidenceRefs.length} reproduced`,
  ];
  if (c.failure) lines.push(`Failure during ${c.failure.step}: ${c.failure.reason}`);
  if (c.investigation) {
    lines.push(`Likely root cause (${c.investigation.confidence} confidence): ${c.investigation.diagnosis}`);
    if (c.investigation.affectedFile) lines.push(`Source: ${c.investigation.affectedFile}`);
  }
  if (decision?.decision === 'recommend') {
    lines.push(`Recommended action: ${decision.correctiveAction}`, ...decision.validation.map(v => `- Validate: ${v}`));
  } else if (decision?.decision === 'escalate') {
    lines.push(`Escalated: ${decision.reason}`);
  } else {
    lines.push('No recommendation approved.');
  }
  return lines.join('  \n');
}

const files = ['events.jsonl', 'investigation.json', 'recommendation.json', 'report.md'];

function describeRun(state: RunState, evidence?: Awaited<ReturnType<typeof repairEvidence>>) {
  const { runId, gitSha, startedAt, completedAt, cases, events } = state;
  const counts = summarize(events, cases);
  const status = state.repair?.status ?? finalStatus(cases);
  const metadata = { runId, gitSha, startedAt, completedAt, counts, status };
  const investigations = cases.map(({ recommendation, ...rest }) => rest);
  const recommendations = cases.map(({ caseId, fingerprint, status, recommendation }) => ({
    caseId, fingerprint, status, recommendation: recommendation ?? null,
  }));
  const report = [
    '# Nightshift Commander · Autonomous incident investigation',
    `Run: ${runId}  \nGit: ${gitSha}  \nUTC: ${metadata.startedAt} → ${metadata.completedAt}`,
    `Total events processed: ${counts.total} | Successful: ${counts.successful} | Expected rejections: ${counts.expectedRejections}`,
    `Unexpected failures: ${counts.unexpected} | Unique incidents: ${counts.uniqueIncidents} | Duplicate incidents: ${counts.duplicateIncidents}`,
    ...cases.map(describeCase),
    ...(evidence ? [evidence.detail] : []),
    `Final status: ${status.toUpperCase()} · Original checkout unchanged`,
    `Evidence:\n${[...files, ...(evidence?.files ?? [])].map(file => `- runs/${runId}/${file}`).join('\n')}`,
  ].join('\n\n') + '\n';
  return { metadata, investigations, recommendations, report };
}

type Progress = (message: string) => void;
export type DemoOptions = {
  runId?: string; resume?: boolean; repair?: boolean; pauseAfterDiagnosis?: boolean;
  monitoring?: { context: ReviewContext; events: Observation[]; batch: Fixture[]; fingerprint: string; attempts: number; gitSha: string };
};

function actionSummary(state: RunState) {
  const counts = executionCounts(state);
  return `Investigation: ${counts.investigation} | Replay: ${counts.replay} | Repair Lead: ${counts.repairLead} | Duplicate actions: ${counts.duplicates}`;
}

function jsonLines(rows: object[]) {
  return rows.map(row => JSON.stringify(row)).join('\n') + '\n';
}

export async function runDemo(model: ModelProvider, root = '.', progress?: Progress, options: DemoOptions = {}) {
  const runId = options.runId ?? randomUUID();
  const lock = await acquireRun(root, runId);
  try {
    const gitSha = execFileSync('/usr/bin/git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!/^[a-f0-9]{40,64}$/.test(gitSha)) throw new Error('Invalid Git revision');
    if (options.monitoring && options.monitoring.gitSha !== gitSha) throw new RecoveryError('Shift revision changed.');
    const runtime = join(root, '.nightshift', 'runs', runId);
    const store = await RunStore.open(runtime, runId, gitSha, model.id, !!options.resume, !!options.repair);
    if (!options.resume) progress?.(`Run ID: ${runId} · Checkpoint: ${store.path}`);
    const directory = join(root, 'runs', runId);
    await mkdir(directory, { recursive: true });
    return await executeRun(store, directory, model, progress, options);
  } finally {
    await lock[Symbol.asyncDispose]();
  }
}

async function executeRun(store: RunStore, directory: string, model: ModelProvider, progress: Progress | undefined, options: DemoOptions) {
  const { runtime, state } = store;
  const { runId, gitSha, startedAt } = state;
  const recovery = async (data: object) => {
    state.recovery.push({ timestamp: now(), runId, gitSha, caseIds: state.cases.map(c => c.caseId), ...data });
    await store.save();
    await atomicWrite(join(directory, 'recovery.jsonl'), jsonLines(state.recovery));
  };
  if (options.resume) {
    const skipped = state.completed;
    const next = store.done('report') ? 'already complete' : state.pending[0];
    await recovery({ event: 'restored', checkpoint: state.checkpoint?.id, stage: state.stage, skipped, next });
    progress?.([
      `Original run ID: ${runId} | Cases: ${state.cases.map(c => c.caseId).join(', ') || 'pending'}`,
      `Restored checkpoint: ${store.path} (${state.stage})`,
      `Previously completed / skipped actions (${skipped.length}): ${skipped.join(', ') || 'none'}`,
      `Resumed stage: ${next}`,
    ].join('\n'));
  }
  const log = async (stage: string, data: object) => {
    state.history.push({ runId, gitSha, startedAt, timestamp: now(), stage, ...structuredClone(data) });
    progress?.(stage);
  };
  async function cases(action: CaseAction) {
    for (const incident of state.incidents) {
      const run = caseWorkflow(incident, state.events, model,
        () => collectTraffic(join(runtime, 'replay', incident.caseId, randomUUID()), options.monitoring?.batch),
        snapshot => log(snapshot.stages.at(-1)!.stage, { snapshot }), store, options.monitoring?.context);
      await run.execute(action);
    }
  }
  const eventRows = () => state.events.map(event => ({
    runId, gitSha, caseId: state.incidents.find(i => i.fingerprint === event.fingerprint)?.caseId ?? null, ...event,
  }));
  const actions = {
    async traffic() {
      if (store.done('traffic')) return;
      await store.start('traffic');
      const capture = options.monitoring;
      state.events = capture ? capture.events.filter(e => !e.fingerprint || e.fingerprint === capture.fingerprint)
        : await collectTraffic(join(runtime, 'capture', randomUUID()));
      await store.finish('traffic');
    },
    async detection() {
      if (store.done('detection')) return;
      await store.start('detection');
      state.incidents = groupIncidents(state.events);
      await atomicWrite(join(directory, 'events.jsonl'), jsonLines(eventRows()));
      await log('Traffic captured', { events: state.events, incidents: state.incidents });
      await store.finish('detection');
    },
    replay: () => cases('replay'),
    investigation: () => cases('investigation'),
    diagnosis: async () => {
      if (state.version === 1) {
        await cases('replay');
        await cases('investigation');
      }
      await cases('diagnosis');
    },
    handoff: () => cases('handoff'),
    recommendation: () => cases('recommendation'),
    repairIntent: () => repairStage(store, 'repairIntent'),
    baseline: () => repairStage(store, 'baseline'),
    repairWorker: () => repairStage(store, 'repairWorker', options.monitoring?.attempts),
    verification: () => repairStage(store, 'verification'),
    async report() {
      if (store.done('report')) return;
      await store.start('report');
      state.completedAt = now();
      const evidence = state.version === 3 ? await repairEvidence(store, directory) : undefined;
      if (evidence) await atomicWrite(join(directory, 'events.jsonl'), jsonLines([...eventRows(), evidence.event]));
      const { metadata, investigations, recommendations, report } = describeRun(state, evidence);
      await atomicWrite(join(directory, 'investigation.json'), JSON.stringify({ ...metadata, cases: investigations }, null, 2) + '\n');
      await atomicWrite(join(directory, 'recommendation.json'), JSON.stringify({ ...metadata, cases: recommendations }, null, 2) + '\n');
      await atomicWrite(join(directory, 'report.md'), report);
      state.report = report;
      await log('Evidence written', { status: metadata.status, counts: metadata.counts });
      await store.finish('report');
    },
  };
  if (state.checkpoint?.phase !== 'finished') {
    const outcome = await runGraph(store, actions, !!options.pauseAfterDiagnosis && !options.resume);
    if (outcome === 'paused') {
      if (state.cases.some(c => c.investigation && c.status === 'investigating')) {
        await atomicWrite(join(runtime, 'checkpoints.jsonl'), jsonLines(state.history));
        progress?.([
          `PAUSED after diagnosis · Run ID: ${runId} · Cases: ${state.cases.map(c => c.caseId).join(', ')}`,
          `Node worker PID: ${process.pid}`, `Checkpoint: ${store.path}`,
          `Completed actions: ${state.completed.length} | ${actionSummary(state)}`,
          `Waiting for external termination. Resume with: npm run resume -- --run-id ${runId}`,
        ].join('\n'));
        // The bound ownership socket keeps Node alive without polling.
        await new Promise<never>(() => {});
      }
      await runGraph(store, actions, false);
    }
  }
  const { cases: results, report, completedAt } = state;
  if (!report || !completedAt || !store.done('report')) throw new Error('Incomplete report');
  const status = state.repair?.status ?? finalStatus(results);
  await atomicWrite(join(runtime, 'checkpoints.jsonl'), jsonLines(state.history));
  if (options.resume) await recovery({ event: 'finished', status, counts: executionCounts(state) });
  progress?.(actionSummary(state));
  return { runId, gitSha, startedAt, completedAt, counts: summarize(state.events, results), status, directory, cases: results, report,
    receipts: state.receipts, repair: state.repair };
}
