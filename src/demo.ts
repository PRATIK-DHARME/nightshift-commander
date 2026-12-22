import { liveProvider } from './provider.js';
import { RecoveryError } from './durability.js';
import { demoOptions } from './options.js';
import { runDemo } from './workflow.js';

try {
  if (process.env.NIGHTSHIFT_CHILD) throw new RecoveryError('Nested workflow launch refused.');
  const options = demoOptions(process.argv.slice(2));
  console.log(options.resume ? 'Nightshift Commander · Restoring workflow…' : 'Nightshift Commander · Sending local webhook traffic…');
  const result = await runDemo(liveProvider(), '.', stage => console.log(`  › ${stage}`), options);
  console.log(`\n${result.report}`);
  if (result.status === 'HELD' || result.status === 'FAILED') process.exitCode = 1;
  if (result.status === 'failed') {
    console.error('Investigation failed. See investigation.json for the failed step and sanitized reason.');
    process.exitCode = 1;
  }
} catch (error) {
  // Never print raw errors from providers, traffic, or the local environment.
  console.error(error instanceof RecoveryError ? error.message
    : 'Demo stopped. Check the Git checkout, local receiver, model configuration and output directories.');
  process.exitCode = 1;
}
