import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelProvider } from '@future-agi/omega-core';
import { FileMemoryStore } from '@future-agi/omega-memory';
import { createTeam } from './agents.js';
import { incidentSchema, investigationSchema, type Investigation, type Recommendation } from './contracts.js';

export async function runIncident(input: unknown, model: ModelProvider, directory = '.nightshift') {
  const runId = randomUUID();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const store = new FileMemoryStore(join(directory, 'state.json'));
  const log = async (event: string, recordId?: string) => {
    const entry = { timestamp: new Date().toISOString(), runId, event, recordId };
    await appendFile(join(directory, 'execution.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
  };

  let stage = 'input';
  try {
    const incident = incidentSchema.parse(input);
    const checkpoint = async (event: 'handoff' | 'completed', data: object) => {
      const record = await store.put({
        scope: 'session', sessionId: runId, ownerId: 'nightshift',
        tags: [event, incident.incidentId], importance: 1,
        content: JSON.stringify({ runId, incident, ...data }),
      });
      await log(event, record.id);
    };

    stage = 'investigator';
    await log('investigator.started');
    let investigation: Investigation | undefined;
    const app = createTeam(model);
    const result = await app.runJson<Recommendation>('investigator', JSON.stringify(incident), {
      maxHandoffs: 1,
      maxRepairs: 0,
      signal: AbortSignal.timeout(90_000),
      async approveHandoff({ payload }) {
        const report = investigationSchema.parse(payload);
        if (report.incidentId !== incident.incidentId) throw new Error('Investigation incident ID mismatch');
        await checkpoint('handoff', { investigation: report });
        investigation = report;
        stage = 'repair-lead';
        return { approved: true };
      },
    });

    if (!investigation || result.run.agentId !== 'repair-lead') {
      throw new Error('Investigator did not hand off to Repair Lead');
    }
    const recommendation = result.value;
    if (recommendation.incidentId !== incident.incidentId) throw new Error('Recommendation incident ID mismatch');
    const report = { investigation, recommendation };
    await checkpoint('completed', report);
    return { runId, ...report };
  } catch (error) {
    // Provider exceptions may contain request headers, prompts or raw model output.
    await log(`${stage}.failed`);
    throw error;
  }
}
