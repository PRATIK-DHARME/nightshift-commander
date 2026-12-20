import { fixtures } from '../fixtures.js';
import { host, port } from './receiver.js';
import { replay } from './replay.js';

const ref = process.argv[2];
const selected = ref ? fixtures.filter(f => f.ref === ref) : fixtures;
if (!selected.length) throw new Error('Unknown fixture reference. See sample/fixtures.ts.');

for (const fixture of selected) {
  try {
    const { requestId, actual } = await replay(`http://${host}:${port}/events`, fixture);
    console.log(`${fixture.ref}: ${actual.status} ${actual.result} (expected ${fixture.expected.status}) ${requestId}`);
  } catch (error) {
    console.error(`Delivery failed for ${fixture.ref}. Start npm run receiver first.`, error);
    process.exitCode = 1;
    break;
  }
}
