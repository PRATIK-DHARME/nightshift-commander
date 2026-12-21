import { liveProvider } from './provider.js';
import { runDemo } from './workflow.js';

try {
  console.log('Nightshift Commander · Sending local webhook traffic…');
  const result = await runDemo(liveProvider(), '.', stage => console.log(`  › ${stage}`));
  console.log(`\n${result.report}`);
  if (result.status === 'failed') {
    console.error('Investigation failed. See investigation.json for the failed step and sanitized reason.');
    process.exitCode = 1;
  }
} catch {
  // Never print raw errors from providers, traffic, or the local environment.
  console.error('Demo stopped. Check the Git checkout, local receiver, model configuration and output directories.');
  process.exitCode = 1;
}
