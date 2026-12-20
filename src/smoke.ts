import { ModelProviderHttpError, OmegaStructuredOutputError, ReActParseError } from '@future-agi/omega-core';
import { exampleIncident } from './contracts.js';
import { liveProvider, ProviderError } from './provider.js';
import { runIncident } from './run.js';

try {
  const result = await runIncident(exampleIncident, liveProvider());
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  let message = 'Check the selected model, handoff and .nightshift/execution.jsonl.';
  if (error instanceof ProviderError) message = error.message;
  if (error instanceof ModelProviderHttpError) message = `Provider returned HTTP ${error.status}.`;
  if (error instanceof ReActParseError) message = 'The provider did not return a valid handoff action.';
  if (error instanceof OmegaStructuredOutputError) message = 'The provider did not return the required structured result.';
  console.error(`Live smoke failed: ${message}`);
  process.exitCode = 1;
}
