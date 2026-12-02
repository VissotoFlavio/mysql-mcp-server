import { normalizeCreateAppendOnlyTriggerInput, type CreateAppendOnlyTriggerInput } from '../tools/create-append-only-trigger-input.js';

export interface BuiltCreateAppendOnlyTriggerStatement {
  readonly sql: string;
}

function identifier(value: string): string {
  return '`' + value + '`';
}

/** Produces one canonical row-level trigger with a declarative INSERT body. */
export function buildCreateAppendOnlyTriggerStatement(input: CreateAppendOnlyTriggerInput): BuiltCreateAppendOnlyTriggerStatement {
  const normalized = normalizeCreateAppendOnlyTriggerInput(input);
  const sourceSchema = identifier(normalized.source.schema);
  const destinationColumns = normalized.mappings.map((mapping) => identifier(mapping.destinationColumn)).join(', ');
  const sourceValues = normalized.mappings.map((mapping) => `${mapping.sourceRow}.${identifier(mapping.sourceColumn)}`).join(', ');
  return Object.freeze({
    sql:
      `CREATE TRIGGER ${sourceSchema}.${identifier(normalized.trigger)} ${normalized.timing} ${normalized.event} ON ${sourceSchema}.${identifier(normalized.source.table)} FOR EACH ROW ` +
      `INSERT INTO ${identifier(normalized.destination.schema)}.${identifier(normalized.destination.table)} (${destinationColumns}) VALUES (${sourceValues})`,
  });
}
