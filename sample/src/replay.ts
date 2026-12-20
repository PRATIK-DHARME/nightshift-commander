import { z } from 'zod';
import type { Fixture } from '../fixtures.js';

const replySchema = z.object({ requestId: z.uuid(), result: z.string(), id: z.string().optional() });

export async function replay(url: string, fixture: Fixture) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-replay-ref': fixture.ref },
    body: fixture.body,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  const { requestId, ...body } = replySchema.parse(await response.json());
  if (requestId !== response.headers.get('x-request-id')) throw new Error('Request ID mismatch');
  return { requestId, actual: { status: response.status, ...body } };
}
