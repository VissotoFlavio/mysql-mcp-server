import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeDropViewInput } from '../../src/tools/drop-view-input.js';

test('normalizes the direct drop_view contract and trims only the audit reason', () => {
  assert.deepEqual(normalizeDropViewInput({ schema: 'app', view: 'old_view', reason: ' Remove view. ' }), {
    schema: 'app',
    view: 'old_view',
    reason: 'Remove view.',
  });
});

test('rejects the removed confirmation field', () => {
  assert.throws(() => normalizeDropViewInput({ schema: 'app', view: 'old_view', reason: 'Remove view.', confirmation: 'legacy' }));
});
