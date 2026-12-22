import { shiftConfig } from '../src/shift-state.js';
import { runShift } from '../src/shift.js';

const [root, id] = process.argv.slice(2) as [string, string];
await runShift(root, id, shiftConfig('rehearse', undefined, undefined, {}), message => {
  if (message.includes('Cycle 1/3')) process.kill(process.pid, 'SIGKILL');
});
