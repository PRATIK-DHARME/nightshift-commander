import { parseArgs } from 'node:util';
import { checkRunId, RecoveryError } from './durability.js';
import type { DemoOptions } from './workflow.js';

export function demoOptions(args: string[]): DemoOptions {
  const resume = args[0] === 'resume';
  try {
    const { values } = parseArgs({
      args: resume ? args.slice(1) : args,
      options: { 'run-id': { type: 'string' }, 'pause-after': { type: 'string' } },
    });
    const runId = values['run-id'];
    const pause = values['pause-after'];
    if ((resume && !runId) || (pause !== undefined && (resume || pause !== 'diagnosis'))) throw new Error();
    return { resume, pauseAfterDiagnosis: !!pause, ...(runId !== undefined && { runId: checkRunId(runId) }) };
  } catch {
    throw new RecoveryError('Usage: npm run demo -- --run-id <id> [--pause-after diagnosis] or npm run resume -- --run-id <id>');
  }
}
