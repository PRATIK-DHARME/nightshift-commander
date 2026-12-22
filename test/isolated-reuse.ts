// Extra offline integration test for hosts with unprivileged Bubblewrap.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { candidateSource, inWorktree, inspectCandidate } from '../src/patch.js';
import { seedFor, workload } from '../src/shift-state.js';
import { compareBatch } from '../src/shift.js';
import { collectTraffic } from '../src/traffic.js';
import { recheckCandidate } from '../src/verification.js';

test('Bubblewrap reuses one inspected candidate for fresh and duplicate-burst traffic', async () => {
  const sha = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await inWorktree(sha, async (dir, original) => {
    const candidate = await inspectCandidate(dir, original, candidateSource(original, 'return String(id).trim();'));
    for (const slot of [1, 7]) {
      const batch = workload(seedFor('test-offline', slot));
      const observed = await collectTraffic(join(dirname(dir), `control-${slot}`), batch);
      const checked = await recheckCandidate(sha, candidate, batch, dirname(dir));
      assert.ok(observed.some(e => e.outcome === 'unexpected'));
      assert.deepEqual(compareBatch(observed, checked), { after: 0, invalidPreserved: true, outcome: 'pass' });
    }
  });
});
