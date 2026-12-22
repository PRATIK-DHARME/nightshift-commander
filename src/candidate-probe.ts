import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import type { Fixture } from '../sample/fixtures.js';
import { startReceiver } from '../sample/src/receiver.js';
import { replay } from '../sample/src/replay.js';

// In verification these imports resolve to the isolated candidate build. A
// fresh receiver and tmpfs log belong to exactly one ordered workload batch.
export async function probeBatch(batch: Fixture[], directory: string) {
  const { server, url } = await startReceiver(0, directory);
  try {
    const deliveries = [];
    for (const fixture of batch) deliveries.push(await replay(url, fixture));
    const text = await readFile(join(directory, 'application.jsonl'), 'utf8');
    const logs = text.trim().split('\n').map(line => JSON.parse(line));
    return { deliveries, logs };
  } finally {
    await server[Symbol.asyncDispose]();
  }
}

if (import.meta.main) {
  const batch = await json(process.stdin) as Fixture[];
  process.stdout.write(JSON.stringify(await probeBatch(batch, 'sample/runtime')));
}
