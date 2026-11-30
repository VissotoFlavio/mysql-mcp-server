import {
  CREATE_INDEX_NO_CONTROL_CHARACTERS_JSON_SCHEMA_PATTERN,
  MAX_CREATE_INDEX_IDENTIFIER_LENGTH,
  MAX_CREATE_INDEX_NESTING_DEPTH,
  MAX_CREATE_INDEX_PAYLOAD_BYTES,
  MAX_CREATE_INDEX_REASON_LENGTH,
} from './create-index-input.js';
import { snapshotDdlInput } from './ddl-input-snapshot.js';

export const MAX_DROP_SCHEMA_IDENTIFIER_LENGTH = MAX_CREATE_INDEX_IDENTIFIER_LENGTH;
export const MAX_DROP_SCHEMA_REASON_LENGTH = MAX_CREATE_INDEX_REASON_LENGTH;
export const MAX_DROP_SCHEMA_PAYLOAD_BYTES = MAX_CREATE_INDEX_PAYLOAD_BYTES;
export const MAX_DROP_SCHEMA_NESTING_DEPTH = MAX_CREATE_INDEX_NESTING_DEPTH;
export const DROP_SCHEMA_NO_CONTROL_CHARACTERS_JSON_SCHEMA_PATTERN = CREATE_INDEX_NO_CONTROL_CHARACTERS_JSON_SCHEMA_PATTERN;

const CONTROL_CHARACTER_PATTERN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

export type DropSchemaInput = Readonly<{
  schema: string;
  reason: string;
}>;

export type DropSchemaValidationCode =
  | 'additional_property'
  | 'control_character'
  | 'invalid_identifier'
  | 'invalid_payload'
  | 'invalid_type'
  | 'invalid_value'
  | 'missing_property'
  | 'payload_too_large'
  | 'sparse_array'
  | 'string_too_long';

const SAFE_MESSAGES: Readonly<Record<DropSchemaValidationCode, string>> = {
  additional_property: 'Additional properties are not accepted.',
  control_character: 'Control characters are not accepted here.',
  invalid_identifier: 'Identifiers must be unquoted names.',
  invalid_payload: 'The payload must be a safe JSON value.',
  invalid_type: 'The value has an unsupported type.',
  invalid_value: 'The value is invalid for this field.',
  missing_property: 'A required property is missing.',
  payload_too_large: 'The payload exceeds the 256 KiB limit.',
  sparse_array: 'Arrays must be dense and contain no gaps.',
  string_too_long: 'The string exceeds its configured length limit.',
};

export class DropSchemaInputValidationError extends Error {
  constructor(
    readonly code: DropSchemaValidationCode,
    readonly path: string,
  ) {
    super(`Invalid DROP SCHEMA input at ${path}: ${SAFE_MESSAGES[code]}`);
    this.name = 'DropSchemaInputValidationError';
  }
}

function fail(code: DropSchemaValidationCode, path: string): never {
  throw new DropSchemaInputValidationError(code, path);
}

function record(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unicodeLength(value: string): number {
  return Array.from(value).length;
}

function identifier(value: unknown, path: string): string {
  if (typeof value !== 'string') fail('invalid_type', path);
  if (value.length === 0) fail('invalid_value', path);
  if (unicodeLength(value) > MAX_DROP_SCHEMA_IDENTIFIER_LENGTH) fail('string_too_long', path);
  if (CONTROL_CHARACTER_PATTERN.test(value)) fail('control_character', path);
  if (value.includes('`') || value.includes('"')) fail('invalid_identifier', path);
  return value;
}

function reason(value: unknown): string {
  if (typeof value !== 'string') fail('invalid_type', 'input.reason');
  if (CONTROL_CHARACTER_PATTERN.test(value)) fail('control_character', 'input.reason');
  const normalized = value.trim();
  if (unicodeLength(normalized) === 0) fail('invalid_value', 'input.reason');
  if (unicodeLength(normalized) > MAX_DROP_SCHEMA_REASON_LENGTH) fail('string_too_long', 'input.reason');
  return normalized;
}

export function normalizeDropSchemaInput(value: unknown): DropSchemaInput {
  let payload: unknown;
  try {
    payload = snapshotDdlInput(value, {
      maximumBytes: MAX_DROP_SCHEMA_PAYLOAD_BYTES,
      maximumDepth: MAX_DROP_SCHEMA_NESTING_DEPTH,
      fail,
    });
  } catch (error) {
    if (error instanceof DropSchemaInputValidationError) throw error;
    fail('invalid_payload', 'input');
  }
  if (!record(payload)) fail('invalid_type', 'input');
  const required = ['schema', 'reason'];
  if (Reflect.ownKeys(payload).some((key) => typeof key !== 'string' || !required.includes(key))) fail('additional_property', 'input');
  const missing = required.find((key) => !Object.hasOwn(payload, key));
  if (missing !== undefined) fail('missing_property', `input.${missing}`);
  return Object.freeze({
    schema: identifier(payload.schema, 'input.schema'),
    reason: reason(payload.reason),
  });
}

export function dropSchemaInputJsonSchema(): Record<string, unknown> {
  const identifierSchema = {
    type: 'string',
    minLength: 1,
    maxLength: MAX_DROP_SCHEMA_IDENTIFIER_LENGTH,
    pattern: DROP_SCHEMA_NO_CONTROL_CHARACTERS_JSON_SCHEMA_PATTERN,
    not: { pattern: '[`\\"]' },
  };
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    required: ['schema', 'reason'],
    properties: {
      schema: identifierSchema,
      reason: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_DROP_SCHEMA_REASON_LENGTH,
        pattern: `^(?=.*\\S)${DROP_SCHEMA_NO_CONTROL_CHARACTERS_JSON_SCHEMA_PATTERN.slice(1)}`,
      },
    },
  };
}
