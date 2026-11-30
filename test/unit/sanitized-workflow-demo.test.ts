import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('documents direct structured writes without runtime gates or sensitive examples', () => {
  const document = readFileSync(new URL('../../docs/sanitized-workflow-demo.md', import.meta.url), 'utf8');
  assert.equal(document.includes('`update_rows` accepts `{ schema, table, values, filters, limit, reason }`'), true);
  assert.equal(document.includes('`drop_table` and `truncate_table` accept `{ schema, table, reason }`'), true);
  assert.match(document, /MySQL privileges/u);
  assert.doesNotMatch(document, /MYSQL_DML_ENABLED|MYSQL_DDL_ENABLED|DROP_TABLE:<metadataRevision>|DROP_SCHEMA:<metadataRevision>/u);
});
