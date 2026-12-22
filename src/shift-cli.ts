import { parseArgs } from 'node:util';
import { checkRunId, RecoveryError } from './durability.js';
import { evidenceCommand } from './shift-evidence.js';
import { shiftConfig } from './shift-state.js';
import { runShift } from './shift.js';

async function main() {
  if (process.env.NIGHTSHIFT_CHILD) throw new RecoveryError('Nested shift launch refused.');
  const [command, ...args] = process.argv.slice(2);
  const { values } = parseArgs({ args, options: {
    'run-id': { type: 'string' }, hours: { type: 'string' }, 'interval-minutes': { type: 'string' },
  } });
  const id = checkRunId(values['run-id'] ?? '');
  if (command === 'report' || command === 'verify-run') {
    if (values.hours !== undefined || values['interval-minutes'] !== undefined) throw new RecoveryError('Only --run-id is supported.');
    const result = await evidenceCommand('.', id, command);
    if (typeof result === 'string') console.log(result);
    else {
      console.log(JSON.stringify(result, null, 2));
      if (!result.complete || ('mode' in result && result.mode === 'shift' && !result.qualified)) process.exitCode = 1;
    }
    return;
  }
  if (command !== 'rehearse' && command !== 'rehearse-live' && command !== 'shift') throw new RecoveryError('Unknown shift command.');
  const config = shiftConfig(command, values.hours, values['interval-minutes']);
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort('SIGINT'));
  process.once('SIGTERM', () => stop.abort('SIGTERM'));
  const state = await runShift('.', id, config, console.log, stop.signal);
  if (!state.finishedAt || state.cycles.some(c => c.failure)) process.exitCode = 1;
  console.log(`Evidence: runs/${id}/ · ${state.finishedAt ? 'Run verify-run for integrity and qualification.' : 'Restart with the same command.'}`);
}

try { await main(); } catch (error) {
  console.error(error instanceof RecoveryError ? error.message : 'Shift stopped. Check options, Git revision, private state and evidence directories.');
  process.exitCode = 1;
}
