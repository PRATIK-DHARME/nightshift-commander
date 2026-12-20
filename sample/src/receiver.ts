import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { eventSchema, normalizeId } from './normalize.js';

export const host = '127.0.0.1';
export const port = 8787;
const maxBytes = 16 * 1024;

type Outcome = {
  status: number;
  result: string;
  id?: string;
  idType?: 'string' | 'number';
  errorClass?: string;
  evidence?: string;
};

async function receive(req: IncomingMessage, seen: Set<string>): Promise<Outcome> {
  if (req.url !== '/events') return { status: 404, result: 'not_found', errorClass: 'NotFound' };
  if (req.method !== 'POST') return { status: 405, result: 'method_not_allowed', errorClass: 'MethodNotAllowed' };
  const mediaType = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return { status: 415, result: 'expected_json', errorClass: 'UnsupportedMediaType' };
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) return { status: 413, result: 'too_large', errorClass: 'PayloadTooLarge' };
    chunks.push(chunk);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return { status: 400, result: 'invalid_json', errorClass: 'InvalidJSON' };
  }
  const event = eventSchema.safeParse(payload);
  if (!event.success) return { status: 400, result: 'invalid_event', errorClass: 'ValidationError' };

  const idType = typeof event.data.id === 'number' ? 'number' : 'string';
  let id: string;
  try {
    id = normalizeId(event.data.id);
  } catch (error) {
    return {
      status: 500, result: 'normalization_failed', idType,
      errorClass: error instanceof Error ? error.name : 'UnknownError',
      evidence: `sample/src/normalize.ts:normalizeId: ${error instanceof Error ? error.message : 'unknown failure'}`,
    };
  }
  if (seen.has(id)) return { status: 200, result: 'duplicate', idType, id };
  seen.add(id);
  return { status: 202, result: 'accepted', idType, id };
}

export async function startReceiver(listenPort = 0, directory = 'sample/runtime') {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const seen = new Set<string>();
  const server = createServer(async (req, res) => {
    const requestId = randomUUID();
    const ref = req.headers['x-replay-ref'];
    const replayRef = typeof ref === 'string' && /^[a-z0-9-]{1,64}$/.test(ref) ? ref : null;
    res.setHeader('content-type', 'application/json');
    res.setHeader('x-request-id', requestId);
    try {
      const { status, result, id, ...details } = await receive(req, seen);
      // Omit raw IDs, bodies and headers. Fixture names identify the replay input.
      const entry = { timestamp: new Date().toISOString(), requestId, replayRef, status, result, ...details };
      await appendFile(join(directory, 'application.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
      if (status === 405) res.setHeader('allow', 'POST');
      res.writeHead(status).end(JSON.stringify({ requestId, result, id }));
    } catch {
      console.error(`Receiver read or log failure: ${requestId}`);
      res.writeHead(500).end(JSON.stringify({ requestId, result: 'receiver_failed' }));
    } finally {
      req.resume();
    }
  });
  server.listen(listenPort, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a local TCP listener');
  return { server, url: `http://${host}:${address.port}/events` };
}
