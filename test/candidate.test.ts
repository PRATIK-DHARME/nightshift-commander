import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Fixture } from '../sample/fixtures.js';
import { probeBatch } from '../src/candidate-probe.js';
import { candidateSource, inWorktree, inspectCandidate, PatchError, sha256 } from '../src/patch.js';
import { IsolationError } from '../src/sandbox.js';
import { parseCandidateProbe, recheckCandidate } from '../src/verification.js';

async function temporary(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'nightshift-candidate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const batch: Fixture[] = [
  { ref: 'trim', body: '{"id":"  private-id "}', expected: { status: 202, result: 'accepted', id: 'private-id' } },
  { ref: 'again', body: '{"id":"private-id"}', expected: { status: 200, result: 'duplicate', id: 'private-id' } },
  { ref: 'invalid', body: '{"id":-1}', expected: { status: 400, result: 'invalid_event' } },
  { ref: 'broken', body: '{', expected: { status: 400, result: 'invalid_json' } },
];

test('recheck rejects changed patch bytes, inconsistent source and unsafe bodies before isolated execution', async t => {
  const scratch = await temporary(t);
  const sha = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const candidate = await inWorktree(sha, (dir, original) =>
    inspectCandidate(dir, original, candidateSource(original, 'return String(id).trim();')), scratch);
  const patch = candidate.patch + '\n';
  await assert.rejects(recheckCandidate(sha, { ...candidate, patch }, batch, scratch), /Patch digest mismatch/);
  await assert.rejects(recheckCandidate(sha, { ...candidate, patch, digest: sha256(patch) }, batch, scratch), /Reconstructed patch mismatch/);
  const source = candidate.source.replace('return String(id).trim();', 'return process.env;');
  await assert.rejects(recheckCandidate(sha, { ...candidate, source }, batch, scratch), PatchError);
  await assert.rejects(recheckCandidate(sha, candidate, [], scratch), /Missing candidate traffic/);
  assert.deepEqual(await readdir(scratch), []);
});

// Use the pristine test receiver only. No reconstructed candidate is ever
// imported into this process or executed outside the verification sandbox.
test('probe uses fresh HTTP requests, compares complete IDs and rejections, and returns sanitized evidence', async t => {
  const run = async () => ({ code: 0, stdout: JSON.stringify(await probeBatch(batch, await temporary(t))) });
  const result = await run();
  const first = parseCandidateProbe(result, batch);
  const second = parseCandidateProbe(await run(), batch);
  for (const events of [first, second]) {
    assert.deepEqual(events.map(e => e.outcome), ['successful', 'successful', 'rejected', 'rejected']);
    assert.doesNotMatch(JSON.stringify(events), /private-id/);
  }
  assert.equal(new Set([...first, ...second].map(e => e.requestId)).size, 2 * batch.length);

  const wrong = structuredClone(batch);
  wrong[0]!.expected.id = 'different-id';
  wrong[2]!.expected.result = 'invalid_json';
  const mismatched = parseCandidateProbe(result, wrong);
  assert.deepEqual(mismatched.map(e => e.outcome), ['unexpected', 'successful', 'unexpected', 'rejected']);
  assert.ok(mismatched[0]!.fingerprint && mismatched[2]!.fingerprint);
  assert.doesNotMatch(JSON.stringify(mismatched), /private-id|different-id/);
});

test('failed probes and missing, repeated or uncorrelated traffic evidence fail closed', async t => {
  const { deliveries, logs } = await probeBatch(batch, await temporary(t));
  const parse = (payload: unknown, code = 0) => parseCandidateProbe({ code, stdout: JSON.stringify(payload) }, batch);
  assert.throws(() => parse({ deliveries, logs }, 1), IsolationError);
  assert.throws(() => parse({ deliveries, logs: logs.slice(1) }), /Invalid candidate traffic/);
  assert.throws(() => parse({ deliveries, logs: logs.toReversed() }), /Invalid candidate traffic/);
  deliveries[1]!.requestId = logs[1].requestId = deliveries[0]!.requestId;
  assert.throws(() => parse({ deliveries, logs }), /Invalid candidate traffic/);
});
