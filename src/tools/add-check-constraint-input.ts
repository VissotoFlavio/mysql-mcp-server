import { snapshotDdlInput } from './ddl-input-snapshot.js';

/** Initial, deliberately narrow CHECK form: one integer column and a constant bound. */
export type AddCheckConstraintInput = Readonly<{
  schema: string;
  table: string;
  constraint: string;
  predicate: Readonly<{ column: string; operator: 'gte' | 'lte'; value: number }>;
  reason: string;
}>;

export class AddCheckConstraintInputError extends Error {
  constructor() {
    super('Invalid structured CHECK constraint request.');
    this.name = 'AddCheckConstraintInputError';
  }
}

function invalid(): never {
  throw new AddCheckConstraintInputError();
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid();
  const found = Reflect.ownKeys(value);
  if (found.length !== keys.length || found.some((key) => typeof key !== 'string' || !keys.includes(key))) invalid();
  return value as Record<string, unknown>;
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64 || /[`"\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) invalid();
  return value;
}

export type DropCheckConstraintInput = Omit<AddCheckConstraintInput, 'predicate'>;
export type CheckOperation = 'alter_table_add_check_constraint' | 'alter_table_drop_check_constraint';
export function normalizeCheck(operation: CheckOperation, value: unknown): AddCheckConstraintInput | DropCheckConstraintInput {
  if (operation === 'alter_table_add_check_constraint') return normalizeAddCheckConstraintInput(value);
  if (operation !== 'alter_table_drop_check_constraint') invalid();
  const snapshot = snapshotDdlInput(value, { maximumBytes: 262144, maximumDepth: 10, fail: invalid });
  const input = record(snapshot, ['schema', 'table', 'constraint', 'reason']);
  return normalizeTarget(input);
}

function normalizeTarget(input: Record<string, unknown>): DropCheckConstraintInput {
  if (
    typeof input.reason !== 'string' ||
    input.reason.trim().length < 1 ||
    input.reason.length > 500 ||
    /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(input.reason)
  )
    invalid();
  return Object.freeze({
    schema: identifier(input.schema),
    table: identifier(input.table),
    constraint: identifier(input.constraint),
    reason: input.reason.trim(),
  });
}

export function normalizeAddCheckConstraintInput(value: unknown): AddCheckConstraintInput {
  let snapshot: unknown;
  try {
    snapshot = snapshotDdlInput(value, { maximumBytes: 262_144, maximumDepth: 10, fail: invalid });
  } catch {
    invalid();
  }
  const input = record(snapshot, ['schema', 'table', 'constraint', 'predicate', 'reason']);
  const predicate = record(input.predicate, ['column', 'operator', 'value']);
  if (predicate.operator !== 'gte' && predicate.operator !== 'lte') invalid();
  if (typeof predicate.value !== 'number' || !Number.isSafeInteger(predicate.value)) invalid();
  return Object.freeze({
    ...normalizeTarget(input),
    predicate: Object.freeze({ column: identifier(predicate.column), operator: predicate.operator, value: predicate.value }),
  });
}

export function checkSql(operation: CheckOperation, value: unknown): string {
  if (operation === 'alter_table_add_check_constraint') return buildAddCheckConstraintSql(value);
  const input = normalizeCheck(operation, value);
  return `ALTER TABLE \`${input.schema}\`.\`${input.table}\` DROP CHECK \`${input.constraint}\``;
}

/** Renders only the reviewed numeric grammar; the integer is never treated as SQL text. */
export function buildAddCheckConstraintSql(value: unknown): string {
  const input = normalizeAddCheckConstraintInput(value);
  const quoted = (identifier: string) => `\`${identifier}\``;
  const comparison = input.predicate.operator === 'gte' ? '>=' : '<=';
  return `ALTER TABLE ${quoted(input.schema)}.${quoted(input.table)} ADD CONSTRAINT ${quoted(input.constraint)} CHECK (${quoted(input.predicate.column)} ${comparison} ${input.predicate.value}) ENFORCED`;
}
