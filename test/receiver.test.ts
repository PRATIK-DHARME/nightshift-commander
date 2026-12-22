import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fixtures } from '../sample/fixtures.js';
import { eventSchema } from '../sample/src/normalize.js';
import { startReceiver } from '../sample/src/receiver.js';
import { replay } from '../sample/src/replay.js';

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'nightshift-webhook-'));
  const { server, url } = await startReceiver(0, directory);
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    await rm(directory, { recursive: true, force: true });
  });
  const logs = () => readFile(join(directory, 'application.jsonl'), 'utf8');
  return { server, url, logs };
}

test('receiver binds only IPv4 loopback and accepts only POST /events with JSON', async t => {
  const { server, url } = await setup(t);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  assert.equal(address.address, '127.0.0.1');
  const get = await fetch(url);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  assert.equal((await fetch(`${url}/other`, { method: 'POST' })).status, 404);
  assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 415);
});

test('ordered string fixtures trim whitespace, preserve zeros and deduplicate normalized IDs', async t => {
  const { url } = await setup(t);
  for (const fixture of fixtures.filter(f => ['string', 'duplicate', 'leading-zeros'].includes(f.ref))) {
    const { actual } = await replay(url, fixture);
    assert.deepEqual(actual, fixture.expected, fixture.ref);
  }
});

test('valid numbers reach normalization; their end-to-end contract belongs to npm run probe', () => {
  for (const id of [0, 42, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(eventSchema.parse({ id }), { id });
  }
  for (const id of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(eventSchema.safeParse({ id }).success, false);
  }
});

test('malformed payloads and invalid IDs are rejected before normalization with traceable evidence', async t => {
  const { url, logs } = await setup(t);
  const requests = new Map<string, string>();
  for (const fixture of fixtures.filter(f => f.expected.status === 400)) {
    const { requestId, actual } = await replay(url, fixture);
    assert.deepEqual(actual, fixture.expected, fixture.ref);
    assert.ok(!requests.has(requestId));
    requests.set(requestId, fixture.ref);
  }
  const entries = (await logs()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(entries.length, requests.size);
  for (const entry of entries) {
    assert.equal(new Date(entry.timestamp).toISOString(), entry.timestamp);
    assert.equal(entry.replayRef, requests.get(entry.requestId));
    assert.equal(entry.status, 400);
    assert.equal(entry.errorClass, entry.replayRef === 'malformed' ? 'InvalidJSON' : 'ValidationError');
  }
});

test('receiver bounds request size and does not log raw IDs or credentials', async t => {
  const { url, logs } = await setup(t);
  const send = (id: string) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', authorization: 'private-header' },
    body: JSON.stringify({ id }),
  });
  assert.equal((await send('x'.repeat(16 * 1024))).status, 413);
  assert.equal((await send('private-body')).status, 202);
  assert.doesNotMatch(await logs(), /private-header|private-body/);
});
