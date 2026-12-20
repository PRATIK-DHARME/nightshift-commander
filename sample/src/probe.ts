import { isDeepStrictEqual } from 'node:util';
import { fixtures } from '../fixtures.js';
import { startReceiver } from './receiver.js';
import { replay } from './replay.js';

// Always use a fresh receiver: neither a previous delivery nor an existing
// listener can change duplicate detection or mask a broken normalization.
const { server, url } = await startReceiver();
let failures = 0;
try {
  for (const fixture of fixtures) {
    const { actual, requestId } = await replay(url, fixture);
    if (!isDeepStrictEqual(actual, fixture.expected)) {
      failures++;
      console.error(JSON.stringify({ ref: fixture.ref, requestId, expected: fixture.expected, actual }));
    }
  }
} finally {
  server.close();
}
console.log(`${failures}/${fixtures.length} contract mismatches`);
if (failures) process.exitCode = 1;
