import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import type { Fixture } from '../sample/fixtures.js';
import { inWorktree, inspectCandidate, PatchError, sha256, type Candidate } from './patch.js';
import { isolated, isolation, IsolationError, type CommandResult } from './sandbox.js';
import { observe, type Observation } from './traffic.js';

const exec = promisify(execFile);
export type Checks = {
  typecheck: boolean;
  build: boolean;
  mismatches: number | null;
  compatibility?: boolean;
  receiverTests?: boolean;
  offlineSuite?: boolean;
};

export function parseProbe(result: CommandResult) {
  const match = /^(\d{1,2})\/18 contract mismatches\n?$/.exec(result.stdout);
  if (!match) return null;
  const count = Number(match[1]);
  return count <= 18 && result.code === (count ? 1 : 0) ? count : null;
}

// Neither the candidate nor its dependencies are executed in the controller.
// Source, validators and dependencies are read-only. Only loopback is up in
// this network namespace. Build outputs never enter the inspected worktree.
function verificationArgs(dir: string, dist: string) {
  return [...isolation, '--setenv', 'HOME', '/tmp',
    '--proc', '/proc', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    ...['src', 'test', 'sample/src', 'sample/fixtures.ts', 'tsconfig.json', 'package.json'].flatMap(path =>
      ['--ro-bind', join(dir, path), `/workspace/${path}`]),
    '--ro-bind', resolve('node_modules'), '/workspace/node_modules', '--bind', dist, '/workspace/dist',
    '--tmpfs', '/workspace/sample/runtime', '--setenv', 'PATH', '/usr/bin', '/usr/bin/node',
  ];
}

async function requirePrivateDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== userInfo().uid || (stat.mode & 0o777) !== 0o700 || await realpath(path) !== path) {
    throw new IsolationError('Unsafe verification directory.');
  }
}

// inWorktree creates a private per-attempt parent outside the audited source tree.
export async function withBuildDirectory<T>(parent: string, operation: (dist: string) => Promise<T>) {
  await requirePrivateDirectory(parent);
  const dist = await mkdtemp(join(parent, 'build-'));
  try {
    await requirePrivateDirectory(dist);
    return await operation(dist);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
}

export async function checkSource(dir: string, candidate: boolean): Promise<Checks> {
  return withBuildDirectory(dirname(dir), async dist => {
    const args = verificationArgs(dir, dist);
    const run = (...command: string[]) => isolated([...args, ...command], 90_000);
    if ((await run('--version')).code !== 0) throw new IsolationError('Offline verification sandbox unavailable. Check bubblewrap user and network namespaces.');
    const compiler = 'node_modules/typescript/bin/tsc';
    const typecheck = (await run(compiler, '--noEmit')).code === 0;
    const build = (await run(compiler)).code === 0;
    const checks: Checks = { typecheck, build, mismatches: null };
    if (!build) return checks;
    checks.mismatches = parseProbe(await run('dist/sample/src/probe.js'));
    if (candidate) {
      // Mount the trusted validator beside the compiled files even if the
      // source SHA predates Phase 5. No candidate controls the probe or tests.
      const command = [...args.slice(0, -1), '--ro-bind', resolve('dist/src/compatibility.js'),
        '/workspace/dist/src/compatibility.js', '/usr/bin/node', 'dist/src/compatibility.js'];
      const compatibility = await isolated(command, 30_000);
      checks.compatibility = compatibility.code === 0 && compatibility.stdout.trim() === 'compatibility and negative inputs passed';
      checks.receiverTests = (await run('--test', 'dist/test/receiver.test.js')).code === 0;
    }
    return checks;
  });
}

// The private probe pipe carries replies and matching log entries, never a
// pass/fail verdict. Only observe's sanitized projections leave this boundary.
export function parseCandidateProbe(result: CommandResult, batch: Fixture[]): Observation[] {
  if (result.code !== 0) throw new IsolationError('Isolated candidate probe failed.');
  try {
    const { deliveries, logs } = JSON.parse(result.stdout);
    if (!batch.length || !Array.isArray(deliveries) || !Array.isArray(logs)
      || deliveries.length !== batch.length || logs.length !== batch.length
      || new Set(deliveries.map(d => d.requestId)).size !== batch.length) throw new Error();
    // The probe sends sequentially; each log is written before its HTTP reply.
    return batch.map((fixture, i) => observe(logs[i], fixture, deliveries[i]));
  } catch {
    throw new Error('Invalid candidate traffic evidence.');
  }
}

export async function recheckCandidate(sha: string, candidate: Candidate, batch: Fixture[], scratch: string): Promise<Observation[]> {
  if (sha256(candidate.patch) !== candidate.digest) throw new PatchError('Patch digest mismatch.');
  if (!batch.length) throw new Error('Missing candidate traffic.');
  await requirePrivateDirectory(scratch);
  return inWorktree(sha, async (dir, original) => {
    const checked = await inspectCandidate(dir, original, candidate.source);
    if (!isDeepStrictEqual(checked, candidate)) throw new PatchError('Reconstructed patch mismatch.');
    return withBuildDirectory(dirname(dir), async dist => {
      const args = verificationArgs(dir, dist);
      const build = await isolated([...args, 'node_modules/typescript/bin/tsc'], 90_000);
      if (build.code !== 0) throw new IsolationError('Isolated candidate build failed.');
      // Mount the current trusted driver even if the source SHA predates it.
      const probe = 'dist/src/candidate-probe.js';
      const command = [...args.slice(0, -1), '--ro-bind', resolve(probe), `/workspace/${probe}`, '/usr/bin/node', probe];
      return parseCandidateProbe(await isolated(command, 30_000, JSON.stringify(batch)), batch);
    });
  }, scratch);
}

// The demo/crash tests assert that the *seeded* app fails exactly three times.
// Run every trusted test unchanged in a separate pristine checkout. The fixed
// application gets its own contract, negative, and HTTP checks above.
export async function originalSuite(sha: string) {
  return inWorktree(sha, async dir => {
    await symlink(resolve('node_modules'), join(dir, 'node_modules'), 'dir');
    const options = { cwd: dir, timeout: 240_000, killSignal: 'SIGKILL' as const,
      env: { PATH: '/usr/bin', HOME: dir, NIGHTSHIFT_CHILD: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } };
    await exec('/usr/bin/node', ['node_modules/typescript/bin/tsc'], options);
    const tests = (await readdir(join(dir, 'dist/test'))).filter(name => name.endsWith('.test.js'));
    if (!tests.length) return false;
    await exec('/usr/bin/node', ['--test', ...tests.map(name => `dist/test/${name}`)], options);
    return true;
  });
}

export function passed(checks: Checks) {
  return checks.typecheck && checks.build && checks.mismatches === 0 && checks.compatibility === true
    && checks.receiverTests === true && checks.offlineSuite === true;
}
