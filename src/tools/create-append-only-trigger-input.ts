export const MAX_MIGRATION_TRIGGER_IDENTIFIER_LENGTH = 64;
export const MAX_MIGRATION_TRIGGER_MAPPINGS = 16;
export const MAX_MIGRATION_TRIGGER_CONFIRMATION_LENGTH = 4_096;
export const MAX_MIGRATION_TRIGGER_PAYLOAD_BYTES = 16_384;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,63}$/u;
const TIMING = /^(?:BEFORE|AFTER)$/u;
const EVENT = /^(?:INSERT|UPDATE|DELETE)$/u;
const SOURCE_ROW = /^(?:OLD|NEW)$/u;

export type MigrationTriggerTiming = 'BEFORE' | 'AFTER';
export type MigrationTriggerEvent = 'INSERT' | 'UPDATE' | 'DELETE';
export type MigrationTriggerSourceRow = 'OLD' | 'NEW';

export interface MigrationTriggerTable {
  readonly schema: string;
  readonly table: string;
}

export interface MigrationTriggerMapping {
  readonly destinationColumn: string;
  readonly sourceRow: MigrationTriggerSourceRow;
  readonly sourceColumn: string;
}

export interface CreateAppendOnlyTriggerInput {
  readonly trigger: string;
  readonly timing: MigrationTriggerTiming;
  readonly event: MigrationTriggerEvent;
  readonly source: MigrationTriggerTable;
  readonly destination: MigrationTriggerTable;
  readonly mappings: readonly MigrationTriggerMapping[];
  readonly confirmation: string;
}

export class CreateAppendOnlyTriggerInputValidationError extends Error {
  readonly code = 'MYSQL_MIGRATION_ADMIN_INVALID_ARGUMENT';

  constructor() {
    super('Invalid arguments for create_append_only_trigger.');
    this.name = 'CreateAppendOnlyTriggerInputValidationError';
  }
}

function fail(): never {
  throw new CreateAppendOnlyTriggerInputValidationError();
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedIdentifier(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_MIGRATION_TRIGGER_IDENTIFIER_LENGTH ||
    value.includes('\0') ||
    /[\r\n]/u.test(value) ||
    !IDENTIFIER.test(value)
  )
    fail();
  return value;
}

function enumValue<T extends string>(value: unknown, expression: RegExp): T {
  if (typeof value !== 'string' || !expression.test(value.toUpperCase())) fail();
  return value.toUpperCase() as T;
}

function normalizeTable(value: unknown): MigrationTriggerTable {
  if (!record(value) || Object.keys(value).length !== 2 || Object.keys(value).some((key) => !['schema', 'table'].includes(key))) fail();
  return Object.freeze({ schema: boundedIdentifier(value.schema), table: boundedIdentifier(value.table) });
}

function allowedSourceRow(event: MigrationTriggerEvent, sourceRow: MigrationTriggerSourceRow): boolean {
  return (event === 'INSERT' && sourceRow === 'NEW') || (event === 'DELETE' && sourceRow === 'OLD') || event === 'UPDATE';
}

function normalizeMappings(value: unknown, event: MigrationTriggerEvent): readonly MigrationTriggerMapping[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MIGRATION_TRIGGER_MAPPINGS) fail();
  return Object.freeze(
    value.map((mapping) => {
      if (
        !record(mapping) ||
        Object.keys(mapping).length !== 3 ||
        Object.keys(mapping).some((key) => !['destinationColumn', 'sourceRow', 'sourceColumn'].includes(key))
      )
        fail();
      const sourceRow = enumValue<MigrationTriggerSourceRow>(mapping.sourceRow, SOURCE_ROW);
      if (!allowedSourceRow(event, sourceRow)) fail();
      return Object.freeze({
        destinationColumn: boundedIdentifier(mapping.destinationColumn),
        sourceRow,
        sourceColumn: boundedIdentifier(mapping.sourceColumn),
      });
    }),
  );
}

/** Normalizes one fully declarative row-level trigger without accepting trigger-body SQL. */
export function normalizeCreateAppendOnlyTriggerInput(value: unknown): CreateAppendOnlyTriggerInput {
  if (
    !record(value) ||
    Object.keys(value).length !== 7 ||
    Object.keys(value).some((key) => !['trigger', 'timing', 'event', 'source', 'destination', 'mappings', 'confirmation'].includes(key))
  )
    fail();
  try {
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_MIGRATION_TRIGGER_PAYLOAD_BYTES) fail();
  } catch {
    fail();
  }
  const confirmation = value.confirmation;
  if (
    typeof confirmation !== 'string' ||
    confirmation.length === 0 ||
    confirmation.length > MAX_MIGRATION_TRIGGER_CONFIRMATION_LENGTH ||
    confirmation.includes('\0') ||
    /[\r\n]/u.test(confirmation)
  )
    fail();
  const event = enumValue<MigrationTriggerEvent>(value.event, EVENT);
  return Object.freeze({
    trigger: boundedIdentifier(value.trigger),
    timing: enumValue<MigrationTriggerTiming>(value.timing, TIMING),
    event,
    source: normalizeTable(value.source),
    destination: normalizeTable(value.destination),
    mappings: normalizeMappings(value.mappings, event),
    confirmation,
  });
}

export function createAppendOnlyTriggerInputJsonSchema(): Record<string, unknown> {
  const table = {
    type: 'object',
    additionalProperties: false,
    required: ['schema', 'table'],
    properties: {
      schema: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_TRIGGER_IDENTIFIER_LENGTH, pattern: IDENTIFIER.source },
      table: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_TRIGGER_IDENTIFIER_LENGTH, pattern: IDENTIFIER.source },
    },
  };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['trigger', 'timing', 'event', 'source', 'destination', 'mappings', 'confirmation'],
    properties: {
      trigger: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_TRIGGER_IDENTIFIER_LENGTH, pattern: IDENTIFIER.source },
      timing: { type: 'string', enum: ['BEFORE', 'AFTER'] },
      event: { type: 'string', enum: ['INSERT', 'UPDATE', 'DELETE'] },
      source: table,
      destination: table,
      mappings: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_MIGRATION_TRIGGER_MAPPINGS,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['destinationColumn', 'sourceRow', 'sourceColumn'],
          properties: {
            destinationColumn: {
              type: 'string',
              minLength: 1,
              maxLength: MAX_MIGRATION_TRIGGER_IDENTIFIER_LENGTH,
              pattern: IDENTIFIER.source,
            },
            sourceRow: { type: 'string', enum: ['OLD', 'NEW'] },
            sourceColumn: {
              type: 'string',
              minLength: 1,
              maxLength: MAX_MIGRATION_TRIGGER_IDENTIFIER_LENGTH,
              pattern: IDENTIFIER.source,
            },
          },
        },
      },
      confirmation: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_TRIGGER_CONFIRMATION_LENGTH },
    },
  };
}
