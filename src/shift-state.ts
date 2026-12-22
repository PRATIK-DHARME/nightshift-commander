import { fixtures, type Fixture } from '../sample/fixtures.js';
import { RecoveryError, type RunState } from './durability.js';
import type { CaseState } from './investigate.js';
import { sha256, type Candidate } from './patch.js';
import type { RepairState } from './repair.js';
import type { Observation } from './traffic.js';

export type Mode = 'shift' | 'rehearse' | 'rehearse-live';
export type Config = {
  mode: Mode; durationMs: number; intervalMs: number; scheduled: number;
  reviews: number; repairs: number; attempts: number;
};

function integer(value: string | undefined, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) throw new RecoveryError('Invalid shift schedule or budget.');
  return n;
}

export function shiftConfig(mode: Mode, hours?: string, interval?: string, env = process.env): Config {
  if (mode !== 'shift' && (hours !== undefined || interval !== undefined)) throw new RecoveryError('Rehearsal has exactly three cycles.');
  const durationMs = mode === 'shift' ? integer(hours, 7, 1, 24) * 3_600_000 : 0;
  const intervalMs = mode === 'shift' ? integer(interval, 10, 1, 60) * 60_000 : 0;
  return { mode, durationMs, intervalMs, scheduled: durationMs ? Math.ceil(durationMs / intervalMs) : 3,
    reviews: integer(env.NIGHTSHIFT_MAX_REVIEWS, 8, 0, 24),
    repairs: mode === 'rehearse' ? 0 : integer(env.NIGHTSHIFT_MAX_REPAIRS, 2, 0, 2),
    attempts: integer(env.NIGHTSHIFT_MAX_ATTEMPTS, 2, 1, 2) };
}

export type ProviderCall = {
  id: string; agent: string; startedAt: string; endedAt?: string; retry: 'none' | 'rate-limit' | 'correction';
  result: 'pending' | 'ok' | 'rate-limit' | 'unavailable' | 'unauthorized' | 'timeout' | 'unconfirmed';
};
export type Review = {
  fingerprint: string; reason: 'new' | 'changed' | 'periodic'; repairRequested: boolean;
  startedAt: string; endedAt?: string; calls: ProviderCall[]; case?: CaseState;
  receipts?: RunState['receipts']; repair?: Omit<RepairState, 'candidate'> & { digest?: string };
  failure?: string;
};
export type Regression = {
  fingerprint: string; digest: string; startedAt: string; endedAt: string; before: number;
  after: number | null; invalidPreserved: boolean; outcome: 'pass' | 'regression' | 'unavailable' | 'digest-mismatch';
  observations: Observation[];
};
export type Cycle = {
  runId: string; cycleId: string; slot: number; epoch: string; dueAt: string; startedAt: string;
  seed: string; events: Observation[]; review?: Review; checks: Regression[]; failure?: string;
  endedAt?: string; durationMs?: number;
};
export type Shift = {
  runId: string; gitSha: string; config: Config; startedAt: string; finishedAt?: string;
  lastCompletedCycle: number; interruptions: { timestamp: string; action: 'restart' | 'SIGINT' | 'SIGTERM'; slot: number }[];
  cycles: Cycle[];
};
export type PrivateShift = Shift & { active?: Cycle; publicationPending?: boolean; candidates: Record<string, Candidate> };
export const iso = (ms: number) => new Date(ms).toISOString();
export const seedFor = (runId: string, slot: number) => `${slot.toString(16).padStart(3, '0')}${sha256(`${runId}:${slot}`).slice(0, 9)}`;
export const cycleId = (slot: number) => `cycle-${String(slot).padStart(3, '0')}`;
export const dueTime = (shift: Shift, slot: number) => Date.parse(shift.startedAt) + (slot - 1) * shift.config.intervalMs;

// Keep the canonical failure refs for the Phase 5 gate. Change the payloads,
// controls, order and burst size, not the evidence or the expected contract.
export function workload(seed: string): Fixture[] {
  const n = Number.parseInt(seed, 16);
  const label = `order-${seed}`;
  const item = (ref: string, id: string | number, duplicate = false): Fixture => ({
    ref, body: JSON.stringify({ id }), expected: {
      status: duplicate ? 200 : 202, result: duplicate ? 'duplicate' : 'accepted', id: String(id).trim(),
    },
  });
  const numbers = [item('numeric', n + 1), item('zero', 0), item('max-safe', Number.MAX_SAFE_INTEGER)];
  const invalid = fixtures.filter(f => f.expected.status === 400);
  const burst = Array.from({ length: 1 + n % 5 }, (_, i) => item(`duplicate-${i}`, label, true));
  return [item('string', ` ${label} `), ...burst, item('leading-zeros', ` 00${seed} `),
    ...(n % 2 ? numbers : numbers.reverse()), item('compatibility', `\t猫 ${seed} `),
    ...(Number.parseInt(seed.slice(0, 3), 16) % 7 === 0 ? [item('numeric-repeat', n + 1, true)] : []),
    ...invalid.slice(n % invalid.length), ...invalid.slice(0, n % invalid.length),
    { ref: 'extra-field', body: JSON.stringify({ id: n, extra: true }), expected: { status: 400, result: 'invalid_event' } }];
}
