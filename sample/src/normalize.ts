import { z } from 'zod';

// Validate BEFORE normalization: only nonblank strings and non-negative safe
// integers are event IDs. Strings are identifiers, not numbers ("007" != "7").
export const eventSchema = z.strictObject({
  id: z.union([z.string().trim().min(1), z.int().nonnegative()]),
});

export function normalizeId(id: z.infer<typeof eventSchema>['id']): string {
  // SEEDED DEFECT (Phase 2): the cast hides the valid number branch from TS.
  // Numbers, including 0, reach a string-only trim and throw TypeError.
  // The intended result for a number is its decimal string. See npm run probe.
  return (id as string).trim();
}
