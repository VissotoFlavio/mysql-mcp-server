import assert from 'node:assert/strict';
import test from 'node:test';

import { DropTableInputValidationError, normalizeDropTableInput } from '../../src/tools/drop-table-input.js';

test('normalizes the direct drop_table contract and trims only the audit reason', () => {
  assert.deepEqual(normalizeDropTableInput({ schema: 'app', table: 'archive', reason: ' Remove archive. ' }), {
    schema: 'app',
    table: 'archive',
    reason: 'Remove archive.',
  });
});

test('rejects the removed confirmation field and unsafe identifiers', () => {
  assert.throws(() => normalizeDropTableInput({ schema: 'app', table: 'archive', reason: 'Remove archive.', confirmation: 'legacy' }));
  assert.throws(() => normalizeDropTableInput({ schema: 'app', table: '`archive`', reason: 'Remove archive.' }), DropTableInputValidationError);
});
