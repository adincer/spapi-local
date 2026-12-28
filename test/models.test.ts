import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handlers } from '../src/handlers/index.ts';
import { Examples } from '../src/examples.ts';
import { Router } from '../src/router.ts';
import { loadSpec, parseLimit } from '../src/spec.ts';
import { Validator } from '../src/validate.ts';
import { diffSpecs, toMarkdown } from '../scripts/diff-models.ts';

const spec = loadSpec();
const validator = new Validator(spec);

test('every operation answers with a body its own model accepts', () => {
  const examples = new Examples(spec, validator);
  const problems = spec.operations.flatMap((operation) => {
    const { status, body } = examples.defaultFor(operation);
    return validator.checkResponse(operation, status, body).map((problem) => `${operation.key}: ${problem}`);
  });
  assert.deepEqual(problems, []);
});

test('every operation is reachable at its own path', () => {
  const router = new Router(spec.operations);
  for (const operation of spec.operations) {
    const path = operation.path.replace(/\{[^}]+\}/g, 'x1');
    assert.equal(router.match(operation.method, path)?.operation.key, operation.key);
  }
});

test('operation keys are unique', () => {
  assert.equal(new Set(spec.operations.map((o) => o.key)).size, spec.operations.length);
});

test('every hand-written operation still exists in the models', () => {
  const keys = new Set(spec.operations.map((o) => o.key));
  assert.deepEqual(Object.keys(handlers).filter((key) => !keys.has(key)), []);
});

test('limits are read from the table in the description', () => {
  assert.deepEqual(parseLimit('| Rate | Burst |\n| ---- | ---- |\n| 0.0167 | 20 |'), { rate: 0.0167, burst: 20 });
  assert.deepEqual(parseLimit('| Plan | Rate | Burst |\n| --- | --- | --- |\n|Default| 5 | 10 |'), { rate: 5, burst: 10 });
  assert.equal(parseLimit('| Rate | Burst |\n| ---- | ---- |\n| n | n |'), undefined);
  assert.equal(parseLimit('No table here.'), undefined);
});

test('the model diff reports what a client would notice', () => {
  const after = loadSpec();
  const doc = after.documents.get('orders_2026-01-01');
  doc.definitions.Order.properties.giftNote = { type: 'string' };
  delete doc.definitions.Buyer.properties.buyerEmail;
  const getOrder = after.operations.find((o) => o.key === 'orders_2026-01-01.getOrder')!;
  getOrder.limit = { rate: 1, burst: 5 };
  after.operations = after.operations.filter((o) => o.key !== 'ordersV0.getOrders');
  const changes = diffSpecs(spec, after);
  assert.equal(changes.removed.length, 1);
  assert.equal(changes.added.length, 0);
  const markdown = toMarkdown(changes);
  assert.match(markdown, /ordersV0\.getOrders \(GET \/orders\/v0\/orders\)/);
  assert.match(markdown, /rate limit: 0\.5\/s, burst 30 → 1\/s, burst 5/);
  assert.match(markdown, /new field order\.giftNote\? \(string\)/);
  assert.match(markdown, /removed field order\.buyer\?\.buyerEmail\?/);
  assert.equal(toMarkdown(diffSpecs(spec, spec)), 'Only descriptions or examples changed.');
});
