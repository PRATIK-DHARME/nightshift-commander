import { z } from 'zod';

const text = z.string().trim().min(1).max(1000);
const incidentId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);

export const incidentSchema = z.strictObject({
  incidentId,
  endpoint: z.string().regex(/^\/[\w/-]{1,150}$/),
  failures: z.array(z.strictObject({
    timestamp: z.iso.datetime(),
    status: z.int().min(400).max(599),
    error: text,
  })).min(1).max(20),
});

export const investigationSchema = z.strictObject({
  incidentId,
  likelyCause: text,
  evidence: z.array(text).min(1).max(5),
});

export const recommendationSchema = z.strictObject({
  incidentId,
  correctiveAction: text,
  rationale: text,
});

export type Investigation = z.infer<typeof investigationSchema>;
export type Recommendation = z.infer<typeof recommendationSchema>;

export const exampleIncident = {
  incidentId: 'webhook-001',
  endpoint: '/webhooks/orders',
  failures: [
    { timestamp: '2026-05-05T01:00:00Z', status: 504, error: 'Gateway timed out after 5s waiting for inventory lookup' },
    { timestamp: '2026-05-05T01:02:00Z', status: 504, error: 'Retry timed out after 5s waiting for inventory lookup' },
  ],
} satisfies z.infer<typeof incidentSchema>;
