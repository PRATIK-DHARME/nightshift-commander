import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditTree, candidateSource, inWorktree, inspectCandidate, PatchError, ScopeError, sha256 } from '../src/patch.js';
import { sameEvidenceRefs } from '../src/repair.js';
import { repairTarget } from '../src/traffic.js';
import { parseProbe, passed, withBuildDirectory } from '../src/verification.js';
import { IsolationError } from '../src/sandbox.js';
import { requireTirionOAuth, workerSandboxArgs, workerTimeout } from '../src/worker.js';
import { demoOptions } from '../src/options.js';

const worker = fileURLToPath(new URL('./repair-worker.js', import.meta.url));
async function setup(t: TestContext, scenario: string) {
  const root = await mkdtemp(join(tmpdir(), 'nightshift-repair-test-'));
  const output = join(root, 'runs', 'repair-01');
  t.after(() => rm(root, { recursive: true, force: true }));
  const read = (file: string) => readFile(join(output, file), 'utf8');
  const actions = async () => (await readFile(join(root, 'actions'), 'utf8')).trim().split('\n');
  const run = async (mode: 'repair' | 'resume', interrupt = false) => {
    const child = spawn(process.execPath, [worker, root, scenario, mode], {
      timeout: 30_000, killSignal: 'SIGKILL', env: { PATH: '/usr/bin', HOME: root },
    });
    let log = '';
    child.stdout.on('data', chunk => {
      log += chunk;
      if (interrupt && log.includes('INTERRUPT')) child.kill('SIGKILL');
    });
    child.stderr.on('data', chunk => { log += chunk; });
    const result = await new Promise<number | string | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => resolve(signal ?? code));
    });
    assert.equal(result, interrupt ? 'SIGKILL' : 0, log);
    if (interrupt) assert.match(log, /INTERRUPT/);
    return log;
  };
  return { actions, read, run };
}

test('offline simulated Tirion produces one reviewed local patch; completed resume dispatches nothing', async t => {
  const { run, actions, read } = await setup(t, 'success');
  const original = await readFile(repairTarget, 'utf8');
  assert.match(await run('repair'), /VERIFIED_LOCAL/);
  const patch = await read('candidate.patch');
  assert.match(patch, /^diff --git a\/sample\/src\/normalize.ts b\/sample\/src\/normalize.ts/);
  const evidence = JSON.parse(await read('repair.json'));
  assert.equal(evidence.digest, sha256(patch));
  assert.deepEqual(evidence.files, [repairTarget]);
  assert.equal(evidence.humanReviewRequired, true);
  assert.equal(evidence.attempts.length, 1);
  assert.match(await read('report.md'), /3\/18 → 0\/18/);
  assert.equal(JSON.parse((await read('events.jsonl')).trim().split('\n').at(-1)!).event, 'repair.decision');
  assert.match(await run('resume'), /VERIFIED_LOCAL/);
  assert.deepEqual(await actions(), ['investigator', 'repair-lead', 'baseline', 'simulated-tirion', 'verify']);
  assert.equal(await read('candidate.patch'), patch);
  assert.equal(await readFile(repairTarget, 'utf8'), original);
});

for (const [scenario, status, attempts] of [
  ['unauthorized', 'FAILED', 1], ['invalid', 'FAILED', 2], ['timeout', 'FAILED', 1], ['quota', 'HELD', 1],
  ['regression', 'FAILED', 1], ['unavailable', 'HELD', 0], ['escalate', 'HELD', 0],
] as const) {
  test(`offline simulated worker: ${scenario} fails closed and respects the attempt budget`, async t => {
    const { run, actions, read } = await setup(t, scenario);
    await run('repair');
    const evidence = await read('repair.json');
    assert.equal(JSON.parse(evidence).status, status);
    if (scenario === 'timeout') assert.equal(JSON.parse(evidence).attempts[0].outcome, 'timeout');
    if (scenario === 'quota') assert.match(JSON.parse(evidence).reason, /quota unavailable/);
    assert.equal((await actions()).filter(action => action === 'simulated-tirion').length, attempts);
    assert.doesNotMatch(evidence + await read('report.md'), /private-token/);
    if (scenario !== 'regression') await assert.rejects(read('candidate.patch'), { code: 'ENOENT' });
    else assert.equal(JSON.parse(await read('verification.json')).candidate.compatibility, false);
  });
}

for (const scenario of ['inflight', 'verification']) {
  test(`SIGKILL during ${scenario}: reconcile without re-running the simulated worker`, async t => {
    const { run, read, actions } = await setup(t, scenario);
    await run('repair', true);
    await run('resume');
    const result = JSON.parse(await read('repair.json'));
    assert.equal(result.status, scenario === 'inflight' ? 'HELD' : 'VERIFIED_LOCAL');
    assert.equal(result.attempts[0].outcome, scenario === 'inflight' ? 'unconfirmed' : 'candidate');
    assert.equal((await actions()).filter(action => action === 'simulated-tirion').length, 1);
  });
}

test('verification builds are private, unique and removed even on failure', async () => {
  const sha = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await inWorktree(sha, async dir => {
    const parent = dirname(dir);
    const first = await withBuildDirectory(parent, async dist => {
      const stat = await lstat(dist);
      assert.equal(dirname(dist), parent);
      assert.ok(stat.isDirectory());
      assert.equal(stat.uid, userInfo().uid);
      assert.equal(stat.mode & 0o777, 0o700);
      return dist;
    });
    await assert.rejects(lstat(first), { code: 'ENOENT' });
    let second = '';
    await assert.rejects(withBuildDirectory(parent, async dist => {
      second = dist;
      await writeFile(join(dist, 'partial'), 'output');
      throw new Error('build failed');
    }), /build failed/);
    assert.notEqual(second, first);
    await assert.rejects(lstat(second), { code: 'ENOENT' });

    const link = join(parent, 'link');
    await symlink(parent, link);
    await assert.rejects(withBuildDirectory(link, async () => assert.fail()), IsolationError);
    await chmod(dir, 0o750);
    await assert.rejects(withBuildDirectory(dir, async () => assert.fail()), IsolationError);
  });
});

test('repair evidence requires exact, unique references in any order without mutating the inputs', () => {
  const expected = ['numeric', 'zero', 'max-safe'];
  const reported = ['zero', 'max-safe', 'numeric'];
  assert.ok(sameEvidenceRefs(expected, reported));
  assert.deepEqual(expected, ['numeric', 'zero', 'max-safe']);
  assert.deepEqual(reported, ['zero', 'max-safe', 'numeric']);
  for (const refs of [['zero'], [...expected, 'zero'], ['numeric', 'zero', 'zero'], ['numeric', 'zero', 'MAX-SAFE']]) {
    assert.equal(sameEvidenceRefs(expected, refs), false);
  }
  assert.equal(sameEvidenceRefs(['zero', 'zero'], ['zero', 'zero']), false);
});

test('patch tokens must match continuously from the first character through the last', async () => {
  const original = await readFile(repairTarget, 'utf8');
  const body = 'if (typeof id === "string") return id.trim();\nreturn String(id);';
  assert.doesNotThrow(() => candidateSource(original, body));
  for (const invalid of ['@return id;', 'return @id;', 'return id;@', 'return idExtra;', 'return id/*skip*/;']) {
    assert.throws(() => candidateSource(original, invalid), PatchError);
  }
});

test('reject ignored/untracked entries, modified tests, links, and oversized changes', async () => {
  const sha = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await inWorktree(sha, async (dir, original) => {
    for (const path of ['.env', 'unexpected', 'test/receiver.test.ts']) {
      const file = join(dir, path);
      const prior = await readFile(file).catch(() => undefined);
      await writeFile(file, 'unauthorized');
      await assert.rejects(auditTree(dir, false), ScopeError);
      if (prior) await writeFile(file, prior);
      else await rm(file);
    }
    await symlink(repairTarget, join(dir, 'link'));
    await assert.rejects(auditTree(dir, false), ScopeError);
    await rm(join(dir, 'link'));
    assert.throws(() => candidateSource(original, 'return process.env;'), PatchError);
    assert.throws(() => candidateSource(original, ''), PatchError);
    const oversized = candidateSource(original, 'return id;\n'.repeat(41));
    await assert.rejects(inspectCandidate(dir, original, oversized), /40 changed lines/);
  });
});

test('Tirion uses a private ephemeral home and only OAuth storage is writable on the host', () => {
  const args = workerSandboxArgs('/source', '/cli', '/dedicated/auth', '/dedicated/settings');
  const home = '/nightshift-home/tirion';
  const start = args.indexOf('--share-net');
  assert.ok(args.includes('--unshare-all') && args.includes('--clearenv'));
  assert.deepEqual(args.slice(start, start + 15), [
    '--share-net', '--perms', '0700', '--tmpfs', '/nightshift-home', '--perms', '0700', '--dir', home,
    '--setenv', 'HOME', '/nightshift-home', '--setenv', 'TIRION_HOME', home,
  ]);
  const mounts = args.flatMap((arg, i) => arg === '--bind' || arg === '--ro-bind' ? [args.slice(i, i + 3)] : []);
  assert.deepEqual(mounts, [
    ['--ro-bind', '/cli', '/bin/tirion'], ['--bind', '/dedicated/auth', `${home}/auth`],
    ['--ro-bind', '/dedicated/settings', `${home}/config/user-settings.toml`],
    ['--ro-bind', '/etc/resolv.conf', '/etc/resolv.conf'],
    ['--ro-bind', '/etc/ssl/certs/ca-certificates.crt', '/etc/ssl/certs/ca-certificates.crt'],
    ['--ro-bind', `/source/${repairTarget}`, `/workspace/${repairTarget}`],
  ]);
  assert.deepEqual(args.slice(-3), ['--remount-ro', '/', '/bin/tirion']);
});

test('Tirion preflight requires exactly one healthy ChatGPT OAuth login', () => {
  const login = { provider: 'chatgpt', oauth: true, oauth_configured: true, status: 'ok' };
  const report = (...statuses: unknown[]) => JSON.stringify({ data: { statuses } });
  assert.doesNotThrow(() => requireTirionOAuth(report(login)));
  assert.doesNotThrow(() => requireTirionOAuth(report({ ...login, extra: 'ignored' })));
  for (const stdout of [
    'not JSON', '{}', report(), report(login, login),
    report({ ...login, provider: 'openai-codex' }),
    report({ ...login, oauth: false }), report({ ...login, oauth: 'true' }),
    report({ ...login, oauth_configured: false }), report({ ...login, oauth_configured: 'true' }),
    report({ ...login, status: 'error' }), report({ ...login, status: undefined }),
  ]) {
    assert.throws(() => requireTirionOAuth(stdout), IsolationError);
  }
});

test('CLI and probe validation do not accept missing IDs, timeout overrides or spoofed probe summaries', () => {
  assert.throws(() => demoOptions(['repair']));
  assert.throws(() => demoOptions(['repair', '--run-id', '../outside']));
  assert.equal(parseProbe({ code: 1, stdout: '3/18 contract mismatches\n' }), 3);
  assert.equal(parseProbe({ code: 0, stdout: '0/18 contract mismatches\n' }), 0);
  assert.equal(parseProbe({ code: 1, stdout: '0/18 contract mismatches\n' }), null);
  assert.equal(parseProbe({ code: 0, stdout: '0/18 contract mismatches\nother' }), null);
  assert.equal(passed({ typecheck: true, build: true, mismatches: 0, compatibility: true, receiverTests: true }), false);
  const previous = process.env.NIGHTSHIFT_REPAIR_TIMEOUT_SECONDS;
  try {
    process.env.NIGHTSHIFT_REPAIR_TIMEOUT_SECONDS = '0';
    assert.throws(workerTimeout);
  } finally {
    if (previous === undefined) delete process.env.NIGHTSHIFT_REPAIR_TIMEOUT_SECONDS;
    else process.env.NIGHTSHIFT_REPAIR_TIMEOUT_SECONDS = previous;
  }
});
