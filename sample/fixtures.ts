// Ordered wire payloads and the CORRECT contract, independent of the application.
// Raw bodies allow malformed JSON and exact boundary values to be replayed.
export type Fixture = {
  ref: string;
  body: string;
  expected: { status: number; result: string; id?: string };
};

const accepted = (id: string) => ({ status: 202, result: 'accepted', id });
const rejected = { status: 400, result: 'invalid_event' };

export const fixtures: Fixture[] = [
  { ref: 'string', body: '{"id":"  order-A  "}', expected: accepted('order-A') },
  { ref: 'duplicate', body: '{"id":"order-A"}', expected: { status: 200, result: 'duplicate', id: 'order-A' } },
  { ref: 'leading-zeros', body: '{"id":" 0042 "}', expected: accepted('0042') },
  { ref: 'numeric', body: '{"id":42}', expected: accepted('42') },
  { ref: 'zero', body: '{"id":0}', expected: accepted('0') },
  { ref: 'max-safe', body: '{"id":9007199254740991}', expected: accepted('9007199254740991') },
  { ref: 'unsafe', body: '{"id":9007199254740992}', expected: rejected },
  { ref: 'negative', body: '{"id":-1}', expected: rejected },
  { ref: 'fraction', body: '{"id":0.5}', expected: rejected },
  { ref: 'empty', body: '{"id":""}', expected: rejected },
  { ref: 'blank', body: '{"id":"   "}', expected: rejected },
  { ref: 'missing', body: '{}', expected: rejected },
  { ref: 'null-id', body: '{"id":null}', expected: rejected },
  { ref: 'boolean', body: '{"id":true}', expected: rejected },
  { ref: 'object', body: '{"id":{}}', expected: rejected },
  { ref: 'array', body: '{"id":[]}', expected: rejected },
  { ref: 'not-event', body: 'null', expected: rejected },
  { ref: 'malformed', body: '{"id":', expected: { status: 400, result: 'invalid_json' } },
];
