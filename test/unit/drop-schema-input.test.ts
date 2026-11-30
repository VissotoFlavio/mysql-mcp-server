import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeDropSchemaInput } from '../../src/tools/drop-schema-input.js';

test('normalizes the direct drop_schema contract and trims only the audit reason', () => {
  assert.deepEqual(normalizeDropSchemaInput({ schema: 'archive', reason: ' Remove archive. ' }), {
    schema: 'archive',
    reason: 'Remove archive.',
  });
});

test('rejects the removed confirmation field', () => {
  assert.throws(() => normalizeDropSchemaInput({ schema: 'archive', reason: 'Remove archive.', confirmation: 'legacy' }));
});
