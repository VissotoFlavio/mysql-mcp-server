import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AddCheckConstraintInputError,
  buildAddCheckConstraintSql,
  normalizeAddCheckConstraintInput,
} from '../../src/tools/add-check-constraint-input.js';

const request = () => ({
  schema: 'catalog',
  table: 'items',
  constraint: 'positive_qty',
  predicate: { column: 'quantity', operator: 'gte', value: 0 },
  reason: 'Keep quantity nonnegative',
});

test('accepts only a bounded integer comparison', () => {
  assert.deepEqual(normalizeAddCheckConstraintInput(request()).predicate, { column: 'quantity', operator: 'gte', value: 0 });
  assert.equal(buildAddCheckConstraintSql(request()), 'ALTER TABLE `catalog`.`items` ADD CONSTRAINT `positive_qty` CHECK (`quantity` >= 0) ENFORCED');
  for (const invalid of [
    { ...request(), predicate: { column: 'quantity', operator: 'eq', value: 0 } },
    { ...request(), predicate: { column: 'quantity', operator: 'gte', value: 1.5 } },
    { ...request(), constraint: 'bad`name' },
    { ...request(), sql: 'CHECK (1=1)' },
  ])
    assert.throws(() => normalizeAddCheckConstraintInput(invalid), AddCheckConstraintInputError);
});
