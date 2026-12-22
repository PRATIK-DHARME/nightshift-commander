import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWrite, checkRunId, now, RecoveryError } from './durability.js';
import { sha256 } from './patch.js';
import type { Config, PrivateShift } from './shift-state.js';

export async function existing(path: string) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

async function directory(path: string, exclusive = false) {
  if (exclusive || !await existing(path)) await mkdir(path, { mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || await realpath(path) !== path || stat.uid !== userInfo().uid || (stat.mode & 0o022)) {
    throw new RecoveryError('Unsafe shift storage.');
  }
}

export function locations(root: string, id: string) {
  const runId = checkRunId(id);
  return { runtime: resolve(root, '.nightshift', 'runs', runId), output: resolve(root, 'runs', runId) };
}

export async function checkDirectories(root: string, id: string) {
  const { runtime, output } = locations(root, id);
  for (const path of [runtime, output]) {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.uid !== userInfo().uid || stat.mode & 0o077 || await realpath(path) !== path) {
      throw new RecoveryError('Expected private, owner-only shift directories.');
    }
  }
  return { runtime, output };
}

export class ShiftStore {
  private poisoned = false;
  private constructor(readonly runtime: string, readonly output: string, readonly state: PrivateShift) {}

  static async open(root: string, runId: string, config: Config) {
    const { runtime, output } = locations(root, runId);
    const gitSha = execFileSync('/usr/bin/git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim();
    if (!/^[a-f0-9]{40}$/.test(gitSha)) throw new RecoveryError('Invalid source revision.');
    for (const parent of ['.nightshift', '.nightshift/runs', 'runs']) await directory(resolve(root, parent));
    let state: PrivateShift;
    if (await existing(runtime)) {
      await checkDirectories(root, runId);
      const file = join(runtime, 'shift.json');
      if (!await existing(file)) throw new RecoveryError('ID already in use or missing shift checkpoint. Choose a fresh ID.');
      const record = JSON.parse(await readFile(file, 'utf8'));
      state = record.state;
      if (record.digest !== sha256(JSON.stringify(state)) || state.runId !== runId || state.gitSha !== gitSha
        || !isDeepStrictEqual(config, state.config)) throw new RecoveryError('Shift checkpoint, Git revision or configuration mismatch.');
      if (!state.finishedAt) state.interruptions.push({ timestamp: now(), action: 'restart',
        slot: state.active?.slot ?? (state.cycles.at(-1)?.slot ?? 0) + 1 });
    } else {
      if (await existing(output)) throw new RecoveryError('Existing run evidence. Choose a fresh ID.');
      await directory(runtime, true);
      await directory(output, true);
      state = { runId, gitSha, config, startedAt: now(), lastCompletedCycle: 0, cycles: [], interruptions: [], candidates: {} };
    }
    const store = new ShiftStore(runtime, output, state);
    await store.save();
    return store;
  }

  // Never dispatch before the parent reservation is synced. A failed commit
  // poisons the owner, including when an SDK layer catches a callback failure.
  async save() {
    if (this.poisoned) throw new RecoveryError('Shift storage unavailable.');
    const record = { state: this.state, digest: sha256(JSON.stringify(this.state)) };
    try {
      await atomicWrite(join(this.runtime, 'shift.json'), JSON.stringify(record));
    } catch {
      this.poisoned = true;
      throw new RecoveryError('Shift checkpoint failed. Restart with the same command.');
    }
  }
}
