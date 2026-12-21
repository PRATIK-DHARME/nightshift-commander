import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock } from 'node:test';
import { functionModel } from '@future-agi/omega-core/testing';
import { demoOptions } from '../src/options.js';
import { cliTextTools } from '../src/provider.js';
import { runDemo } from '../src/workflow.js';

// Only this test process has fault injection and a scripted provider. The CLI
// cannot select them through an argument, environment variable or checkpoint.
const [root, fault, ...args] = process.argv.slice(2) as [string, string, ...string[]];
if (fault === 'six-hours-later') {
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * 60 * 60 * 1000 });
}
async function stopHere(marker: string): Promise<never> {
  console.log(marker);
  return new Promise(() => {});
}
if (fault === 'after-replay' || fault.startsWith('write:')) {
  const original = fs.rename;
  mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to.endsWith('/checkpoint.json')) {
      const snapshot = JSON.parse(await fs.readFile(from, 'utf8'));
      if (fault === 'after-replay' && snapshot.stage === 'case-001:investigation:started') {
        await stopHere('INVESTIGATION NOT DISPATCHED');
      }
      if (snapshot.stage === fault.slice(6)) await stopHere('WRITE INTERRUPT');
    }
    return original(from, to);
  });
  syncBuiltinESMExports();
}

const provider = functionModel({
  async respond(request, { call }) {
    const user = request.messages.find(m => m.role === 'user')!;
    const agent = request.agent.id;
    const prompt = String(request.messages.find(m => m.role === 'system')?.content);
    const action = prompt.match(/^Action: (.+)$/m)?.[1] ?? agent;
    await fs.appendFile(join(root, 'calls.jsonl'), JSON.stringify({ pid: process.pid, action }) + '\n');
    if (agent === 'repair-lead') {
      if (fault === 'inflight') await stopHere('MODEL IN FLIGHT');
      const { caseId, fingerprint, affectedFile } = JSON.parse(String(user.content).split('Handoff payload: ')[1]!);
      return JSON.stringify({
        caseId, fingerprint, decision: 'recommend', files: [affectedFile],
        correctiveAction: 'Separate integer and string handling.', validation: ['Replay all fixture cases.'],
      });
    }
    if (action !== 'omega_handoff') throw new Error('Unexpected model tool');
    const { caseId, fingerprint, failures, expectedRejections, replayObservation } = JSON.parse(String(user.content));
    if (fault === 'multiple' && call === 1) return 'Action: omega_handoff\nAction Input: {}\nAction Input: {}';
    const payload = {
      caseId, fingerprint, expectedRejections, evidenceRefs: failures.map((f: { ref: string }) => f.ref),
      reproduced: replayObservation.every((r: { reproduced: boolean }) => r.reproduced),
      diagnosis: 'Numbers reached a string operation.', affectedFile: failures[0].observed.site.file, confidence: 'high',
    };
    return `Action: omega_handoff\nAction Input: ${JSON.stringify({ agent: 'repair-lead', reason: 'Review evidence', payload })}`;
  },
});

try {
  const result = await runDemo(cliTextTools(provider), root, message => console.log(message), demoOptions(args));
  console.log(result.report);
  if (result.status === 'failed') process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Worker failed');
  process.exitCode = 1;
}
