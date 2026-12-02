export const MAX_BINARY_LOG_TRUST_CONFIRMATION_LENGTH = 4_096;
export const MAX_BINARY_LOG_TRUST_PAYLOAD_BYTES = 8_192;

export interface SetBinaryLogTrustInput {
  readonly expectedEnabled: boolean;
  readonly enabled: boolean;
  readonly confirmation: string;
}

export class SetBinaryLogTrustInputValidationError extends Error {
  readonly code = 'MYSQL_MIGRATION_ADMIN_INVALID_ARGUMENT';

  constructor() {
    super('Invalid arguments for set_binary_log_trust.');
    this.name = 'SetBinaryLogTrustInputValidationError';
  }
}

function fail(): never {
  throw new SetBinaryLogTrustInputValidationError();
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Normalizes the single expected-to-explicit-boolean transition permitted for the binary-log prerequisite. */
export function normalizeSetBinaryLogTrustInput(value: unknown): SetBinaryLogTrustInput {
  if (
    !record(value) ||
    Object.keys(value).length !== 3 ||
    Object.keys(value).some((key) => !['expectedEnabled', 'enabled', 'confirmation'].includes(key))
  )
    fail();
  try {
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_BINARY_LOG_TRUST_PAYLOAD_BYTES) fail();
  } catch {
    fail();
  }
  if (
    typeof value.expectedEnabled !== 'boolean' ||
    typeof value.enabled !== 'boolean' ||
    typeof value.confirmation !== 'string' ||
    value.confirmation.length === 0 ||
    value.confirmation.length > MAX_BINARY_LOG_TRUST_CONFIRMATION_LENGTH ||
    value.confirmation.includes('\0') ||
    /[\r\n]/u.test(value.confirmation)
  )
    fail();
  return Object.freeze({ expectedEnabled: value.expectedEnabled, enabled: value.enabled, confirmation: value.confirmation });
}

export function setBinaryLogTrustInputJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['expectedEnabled', 'enabled', 'confirmation'],
    properties: {
      expectedEnabled: { type: 'boolean' },
      enabled: { type: 'boolean' },
      confirmation: { type: 'string', minLength: 1, maxLength: MAX_BINARY_LOG_TRUST_CONFIRMATION_LENGTH },
    },
  };
}
