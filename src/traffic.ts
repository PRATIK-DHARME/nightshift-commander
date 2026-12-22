import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { fixtures, type Fixture } from '../sample/fixtures.js';
import { startReceiver } from '../sample/src/receiver.js';
import { replay } from '../sample/src/replay.js';

export const repairTarget = 'sample/src/normalize.ts';
const site = `${repairTarget}:normalizeId`;
const logSchema = z.object({
  timestamp: z.iso.datetime({ precision: 3 }), requestId: z.uuid(), replayRef: z.string(),
  status: z.int().min(100).max(599),
  result: z.enum(['accepted', 'duplicate', 'invalid_event', 'invalid_json', 'normalization_failed']),
  idType: z.enum(['number', 'string']).optional(),
  errorClass: z.enum(['TypeError', 'RangeError', 'Error', 'UnknownError', 'InvalidJSON', 'ValidationError']).optional(),
  evidence: z.string().optional(),
});

// Never pass log text through. Recognize only a source location and a built-in
// string operation in a runtime diagnostic; unknown diagnostics carry no authority.
function failureSite(entry: z.infer<typeof logSchema>) {
  if (entry.status !== 500 || entry.result !== 'normalization_failed' || !entry.evidence?.startsWith(`${site}: `)) return null;
  const match = /^id\.([a-zA-Z]+) is not a function$/.exec(entry.evidence.slice(site.length + 2));
  const method = match?.[1];
  if (!method || !Object.hasOwn(String.prototype, method)) return null;
  return { file: repairTarget, function: 'normalizeId', unavailableMethod: method };
}

type Delivery = Awaited<ReturnType<typeof replay>>;

export function observe(raw: unknown, fixture: Fixture, delivery: Delivery) {
  const log = logSchema.parse(raw);
  const { requestId, actual } = delivery;
  if (log.requestId !== requestId || log.replayRef !== fixture.ref || log.status !== actual.status || log.result !== actual.result) {
    throw new Error('Application log does not match delivery');
  }
  const matches = isDeepStrictEqual(actual, fixture.expected);
  const outcome = !matches ? 'unexpected' : actual.status === 400 ? 'rejected' : 'successful';
  const expected = { status: fixture.expected.status, result: fixture.expected.result };
  const observed = {
    status: log.status, result: log.result, idType: log.idType ?? null,
    errorClass: log.errorClass ?? null, site: failureSite(log),
  };
  // IDs, timestamps and fixture names vary across occurrences of the same fault.
  const fingerprint = matches ? null : createHash('sha256').update(JSON.stringify(observed)).digest('hex').slice(0, 16);
  return { timestamp: log.timestamp, requestId, ref: fixture.ref, expected, observed, outcome, fingerprint };
}

export type Observation = ReturnType<typeof observe>;
export type Incident = { caseId: string; fingerprint: string; failures: Observation[] };

export function groupIncidents(events: Observation[]) {
  const groups = new Map<string, Incident>();
  for (const event of events) {
    if (!event.fingerprint) continue;
    const incident = groups.get(event.fingerprint) ?? {
      caseId: `case-${String(groups.size + 1).padStart(3, '0')}`, fingerprint: event.fingerprint, failures: [],
    };
    incident.failures.push(event);
    groups.set(event.fingerprint, incident);
  }
  return [...groups.values()];
}

// A new loopback receiver and the complete ordered fixture sequence preserve
// duplicate semantics. Neither the model nor a log entry supplies a URL or body.
export async function collectTraffic(directory: string, batch: Fixture[] = fixtures) {
  const { server, url } = await startReceiver(0, directory);
  try {
    const deliveries = [];
    for (const fixture of batch) deliveries.push({ fixture, delivery: await replay(url, fixture) });
    const log = await readFile(join(directory, 'application.jsonl'), 'utf8');
    const entries = new Map<string, unknown>();
    for (const line of log.trim().split('\n')) {
      const raw = JSON.parse(line);
      if (entries.has(raw.requestId)) throw new Error('Ambiguous request ID');
      entries.set(raw.requestId, raw);
    }
    return deliveries.map(({ fixture, delivery }) => observe(entries.get(delivery.requestId), fixture, delivery));
  } finally {
    await server[Symbol.asyncDispose]();
  }
}

export function compareReplay(incident: Incident, repeated: Observation[]) {
  return incident.failures.map(original => {
    const event = repeated.find(e => e.ref === original.ref);
    const reproduced = !!event && event.requestId !== original.requestId && event.fingerprint === incident.fingerprint
      && isDeepStrictEqual(event.expected, original.expected) && isDeepStrictEqual(event.observed, original.observed);
    return { ref: original.ref, originalRequestId: original.requestId, reproduced, event: event ?? null };
  });
}
