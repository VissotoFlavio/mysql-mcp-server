import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeTruncateTableInput } from '../../src/tools/truncate-table-input.js';

test('normalizes the direct truncate_table contract', () => {
  assert.deepEqual(normalizeTruncateTableInput({ schema: 'app', table: 'staging', reason: ' Clear staging. ' }), {
    schema: 'app',
    table: 'staging',
    reason: 'Clear staging.',
  });
});

test('rejects the removed confirmation field', () => {
  assert.throws(() => normalizeTruncateTableInput({ schema: 'app', table: 'staging', reason: 'Clear staging.', confirmation: 'legacy' }));
});
