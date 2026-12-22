import { parseArgs } from 'node:util';
import { checkRunId, RecoveryError } from './durability.js';
import type { DemoOptions } from './workflow.js';

export function demoOptions(args: string[]): DemoOptions {
  const resume = args[0] === 'resume';
  const repair = args[0] === 'repair';
  try {
    const { values } = parseArgs({
      args: resume || repair ? args.slice(1) : args,
      options: { 'run-id': { type: 'string' }, 'pause-after': { type: 'string' } },
    });
    const runId = values['run-id'];
    const pause = values['pause-after'];
    if (((resume || repair) && !runId) || (pause !== undefined && (resume || repair || pause !== 'diagnosis'))) throw new Error();
    return { resume, repair, pauseAfterDiagnosis: !!pause, ...(runId !== undefined && { runId: checkRunId(runId) }) };
  } catch {
    throw new RecoveryError('Usage: npm run demo -- --run-id <id> [--pause-after diagnosis] or npm run repair/resume -- --run-id <id>');
  }
}
