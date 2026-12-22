// Trusted additional checks run in the offline verifier, never by the worker.
import assert from 'node:assert/strict';
import { eventSchema, normalizeId } from '../sample/src/normalize.js';

for (const id of [0, 1, 7, 7919, 2 ** 32, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
  assert.equal(normalizeId(eventSchema.parse({ id }).id), String(id));
}
for (const id of ['  007 ', 'A42', '\t0\n', '1e3', '  identifier 42  ', ' -1 ', '猫']) {
  assert.equal(normalizeId(id), id.trim());
}
for (const id of [-1, -0.1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, null, true, {}, [], '', ' \t ']) {
  assert.equal(eventSchema.safeParse({ id }).success, false);
}
assert.equal(eventSchema.safeParse({ id: 2, extra: 'invalid' }).success, false);
assert.equal(eventSchema.safeParse({}).success, false);
console.log('compatibility and negative inputs passed');
