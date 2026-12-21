import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelProvider } from '@future-agi/omega-core';
import { investigate, type CaseState } from './investigate.js';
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

export async function runDemo(model: ModelProvider, root = '.', progress?: (stage: string) => void) {
  const runId = randomUUID();
  const gitSha = execFileSync('/usr/bin/git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (!/^[a-f0-9]{40,64}$/.test(gitSha)) throw new Error('Invalid Git revision');
  const provenance = { runId, gitSha, startedAt: new Date().toISOString() };
  const runtime = join(root, '.nightshift', 'runs', runId);
  const directory = join(root, 'runs', runId);
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  await mkdir(directory, { recursive: true });
  const checkpoint = async (stage: string, data: object) => {
    const entry = { ...provenance, timestamp: new Date().toISOString(), stage, ...data };
    await appendFile(join(runtime, 'checkpoints.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
    progress?.(stage);
  };
  const events = await collectTraffic(join(runtime, 'capture'));
  const incidents = groupIncidents(events);
  const rows = events.map(event => JSON.stringify({
    runId, gitSha, caseId: incidents.find(i => i.fingerprint === event.fingerprint)?.caseId ?? null, ...event,
  }));
  await writeFile(join(directory, 'events.jsonl'), rows.join('\n') + '\n');
  await checkpoint('Traffic captured', { events, incidents });

  // One scheduled investigation and at most one approved decision per fingerprint.
  const cases: CaseState[] = [];
  for (const incident of incidents) {
    const state = await investigate(incident, events, model,
      () => collectTraffic(join(runtime, 'replay', incident.caseId)),
      snapshot => checkpoint(snapshot.stages.at(-1)!.stage, { snapshot }));
    cases.push(state);
  }
  const counts = summarize(events, cases);
  const status = finalStatus(cases);
  const metadata = { ...provenance, completedAt: new Date().toISOString(), counts, status };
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
    `Final status: ${status.toUpperCase()} · No code changed`,
    `Evidence:\n${files.map(file => `- runs/${runId}/${file}`).join('\n')}`,
  ].join('\n\n') + '\n';
  await writeFile(join(directory, 'investigation.json'), JSON.stringify({ ...metadata, cases: investigations }, null, 2) + '\n');
  await writeFile(join(directory, 'recommendation.json'), JSON.stringify({ ...metadata, cases: recommendations }, null, 2) + '\n');
  await writeFile(join(directory, 'report.md'), report);
  await checkpoint('Evidence written', { status, counts });
  return { ...metadata, directory, cases, report };
}
