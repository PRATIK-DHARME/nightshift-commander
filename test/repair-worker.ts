// Offline subprocess fixture. No production code imports this module. Even
// the sandbox integration test uses a simulated coding worker, never Tirion.
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { functionModel } from '@future-agi/omega-core/testing';
import { OMEGA_HANDOFF_TOOL_NAME } from '@future-agi/omega-core';
import { repairServices } from '../src/repair.js';
import { IsolationError, WorkerRateLimit, WorkerTimeout } from '../src/sandbox.js';
import { demoOptions } from '../src/options.js';
import { runDemo } from '../src/workflow.js';

const [root, scenario, mode] = process.argv.slice(2) as [string, string, string];
const record = (action: string) => appendFile(join(root, 'actions'), `${action}\n`);
async function hang(): Promise<never> {
  console.log('INTERRUPT');
  return new Promise(() => {});
}
const model = functionModel({
  async respond(request) {
    await record(request.agent.id);
    const message = String(request.messages.find(m => m.role === 'user')?.content);
    if (request.agent.id === 'repair-lead') {
      const { caseId, fingerprint, affectedFile } = JSON.parse(message.split('Handoff payload: ')[1]!);
      if (scenario === 'escalate') return JSON.stringify({ caseId, fingerprint, decision: 'escalate', reason: 'Insufficient evidence.' });
      return JSON.stringify({ caseId, fingerprint, decision: 'recommend', files: [affectedFile],
        correctiveAction: 'Handle numeric identifiers without calling a string method.', validation: ['Verify string identifiers.'] });
    }
    const { caseId, fingerprint, failures, expectedRejections } = JSON.parse(message);
    const payload = { caseId, fingerprint, expectedRejections, evidenceRefs: failures.map((f: { ref: string }) => f.ref),
      diagnosis: 'The identifier is not always a string.', confidence: 'high', reproduced: true, affectedFile: failures[0].observed.site.file };
    return { toolCalls: [{ id: 'call', name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: 'repair-lead', reason: 'Review evidence', payload } }] };
  },
});

repairServices.runTirion = async (dir, original, evidence) => {
  await record('simulated-tirion');
  const { investigation, recommendation, replay } = JSON.parse(evidence);
  if (!original.includes('normalizeId') || !investigation.diagnosis || !recommendation.correctiveAction || replay.length !== 3
    || /order-A|private-token|9007199254740991/.test(evidence)) throw new Error('Bad evidence');
  if (scenario === 'inflight') return hang();
  if (scenario === 'timeout') throw new WorkerTimeout('private-token');
  if (scenario === 'quota') throw new WorkerRateLimit('private-token');
  if (scenario === 'unauthorized') await writeFile(join(dir, 'tsconfig.json'), '{}');
  if (scenario === 'invalid') return 'process.exit(0); // private-token';
  return 'return String(id).trim();';
};
if (scenario !== 'isolated-verification') {
  repairServices.checkSource = async (_dir, candidate) => {
    await record(candidate ? 'verify' : 'baseline');
    if (scenario === 'unavailable') throw new IsolationError('Isolation unavailable.');
    if (scenario === 'verification' && mode === 'repair' && candidate) return hang();
    return { typecheck: true, build: true, mismatches: candidate ? 0 : 3,
      compatibility: scenario !== 'regression', receiverTests: true };
  };
  repairServices.originalSuite = async () => true;
}
const result = await runDemo(model, root, undefined, demoOptions([mode, '--run-id', 'repair-01']));
console.log(result.status);
