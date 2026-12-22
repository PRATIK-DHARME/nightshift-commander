import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { repairTarget } from './traffic.js';

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export class PatchError extends Error {}
export class ScopeError extends Error {}
export type Candidate = { source: string; patch: string; digest: string; changedLines: number };

// Use an independent bare repository and linked worktree, not a branch, index,
// or worktree registration in the user's checkout. No hooks or global filters.
function git(cwd: string, args: string[]) {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  });
}

export async function inWorktree<T>(sha: string, operation: (dir: string, original: string) => Promise<T>, parent = '/tmp') {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new PatchError('Unsupported source revision.');
  const base = await mkdtemp(join(parent, 'nightshift-tree-'));
  try {
    const repo = join(base, 'repo');
    const dir = join(base, 'source');
    const objects = git('.', ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trim();
    git(base, ['init', '--quiet', '--bare', '--template=', repo]);
    await writeFile(join(repo, 'objects/info/alternates'), `${objects}\n`);
    git(repo, ['worktree', 'add', '--quiet', '--detach', dir, sha]);
    if (git(dir, ['rev-parse', 'HEAD']).trim() !== sha) throw new PatchError('Revision mismatch.');
    const original = git(dir, ['show', `HEAD:${repairTarget}`]);
    await auditTree(dir, false);
    return await operation(dir, original);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

// Git status alone misses ignored files and empty directories. Walk without
// following links, compare against HEAD, and reject staged and mode changes.
export async function auditTree(dir: string, changed: boolean) {
  const tracked = git(dir, ['ls-tree', '-r', '--name-only', '-z', 'HEAD']).split('\0').filter(Boolean);
  const expected = new Set(tracked);
  const invalid = () => new ScopeError('Unexpected file, mode, link or index change.');
  async function walk(parent: string) {
    for (const name of await readdir(join(dir, parent))) {
      const path = join(parent, name);
      const info = await lstat(join(dir, path));
      if (info.isDirectory()) {
        if (!tracked.some(file => file.startsWith(`${path}/`))) throw invalid();
        await walk(path);
      } else if (!info.isFile() || info.nlink !== 1 || (path !== '.git' && !expected.delete(path))) {
        throw invalid();
      }
    }
  }
  await walk('');
  const status = git(dir, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored', '-z']);
  if (expected.size || status !== (changed ? ` M ${repairTarget}\0` : '') || git(dir, ['diff', '--summary', 'HEAD'])) throw invalid();
}

// A candidate can replace only the function body. The tiny, side-effect-free
// vocabulary excludes imports, host globals, property indexing, literals with
// arbitrary data and comments. TypeScript and behavioral tests still decide
// whether the proposed expression is valid and implements the contract.
export function candidateSource(original: string, body: string) {
  const start = original.indexOf('\n', original.indexOf('export function normalizeId('));
  const end = original.lastIndexOf('\n}');
  if (!original.includes('export function normalizeId(') || start < 0 || end <= start
    || !body.trim() || body.length > 2048 || /[^\x20-\x7e\n\t]/.test(body)) throw new PatchError('Invalid function body.');
  const tokens = /\s+|(?:if|else|return|typeof|id|String|trim|toString)\b|'(?:string|number)?'|"(?:string|number)?"|===|!==|[.(){}?:;+]/gy;
  let offset = 0;
  while (offset < body.length) {
    const token = tokens.exec(body);
    if (!token) throw new PatchError('Candidate exceeds the safe expression policy.');
    offset = tokens.lastIndex;
  }
  return original.slice(0, start) + '\n' + body.trim().split('\n').map(line => `  ${line.trimEnd()}`).join('\n') + original.slice(end);
}

export async function inspectCandidate(dir: string, original: string, source: string): Promise<Candidate> {
  await auditTree(dir, false);
  // Recheck the envelope and the token policy on restored candidates too.
  const start = original.indexOf('\n', original.indexOf('export function normalizeId('));
  const tail = original.slice(original.lastIndexOf('\n}'));
  const body = source.slice(start + 1, -tail.length).split('\n').map(line => line.slice(2)).join('\n');
  if (candidateSource(original, body) !== source) throw new PatchError('Invalid candidate envelope.');
  if (source === original || source.length > 8192) throw new PatchError('Missing or oversized change.');
  await writeFile(join(dir, repairTarget), source);
  await auditTree(dir, true);
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-color'];
  const stats = git(dir, [...diff, '--numstat', 'HEAD', '--', repairTarget]);
  const [added, removed] = stats.split('\t');
  const changedLines = Number(added) + Number(removed);
  if (!Number.isSafeInteger(changedLines) || changedLines < 1 || changedLines > 40) throw new PatchError('Patch exceeds 40 changed lines.');
  const patch = git(dir, [...diff, 'HEAD', '--', repairTarget]);
  if (await readFile(join(dir, repairTarget), 'utf8') !== source) throw new PatchError('Candidate changed during inspection.');
  return { source, patch, digest: sha256(patch), changedLines };
}
