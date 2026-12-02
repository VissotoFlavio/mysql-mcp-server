import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import { binaryLogTrustAuditTarget, binaryLogTrustTransitionTarget, readBinaryLogTrustPrerequisite } from '../db/binary-log-trust-metadata.js';
import { readMigrationAdministrationEffectivePrincipal } from '../db/migration-principal-metadata.js';
import { createSetBinaryLogTrustStatement, type ConnectionLayerBundle } from '../db/pool.js';
import {
  MigrationAdministrationCapabilityDisabledError,
  MigrationAdministrationConflictError,
  MigrationAdministrationExecutionError,
  assertMigrationAdministrationConfirmation,
  createMigrationAdministrationAuditAttempt,
  toSafeMigrationAdministrationOutcome,
  wasMigrationAdministrationSubmitted,
  type MigrationAdministrationAuditWriter,
  type MigrationAdministrationConfig,
} from '../migration-administration.js';

import { normalizeSetBinaryLogTrustInput, setBinaryLogTrustInputJsonSchema, type SetBinaryLogTrustInput } from './binary-log-trust-input.js';

type BinaryLogTrustInspectionResult = Readonly<{
  binaryLoggingEnabled: boolean;
  trustFunctionCreatorsEnabled: boolean;
}>;
type SetBinaryLogTrustResult = Readonly<{
  operation: 'set_binary_log_trust';
  operationId: string;
  previousEnabled: boolean;
  enabled: boolean;
  binaryLoggingEnabled: boolean;
  warnings: number;
}>;
type BinaryLogTrustError = Readonly<{ code: string; message: string; retryAdvice?: 'VERIFY_STATE_BEFORE_RETRYING' }>;

export interface BinaryLogTrustOptions {
  readonly configuration: MigrationAdministrationConfig;
  readonly auditWriter?: MigrationAdministrationAuditWriter;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validError(value: unknown): value is BinaryLogTrustError {
  return (
    record(value) &&
    (Object.keys(value).length === 2 || (Object.keys(value).length === 3 && value.retryAdvice === 'VERIFY_STATE_BEFORE_RETRYING')) &&
    typeof value.code === 'string' &&
    typeof value.message === 'string'
  );
}

function validInspectionResult(value: unknown): value is BinaryLogTrustInspectionResult {
  return (
    record(value) &&
    Object.keys(value).length === 2 &&
    typeof value.binaryLoggingEnabled === 'boolean' &&
    typeof value.trustFunctionCreatorsEnabled === 'boolean'
  );
}

function validSetResult(value: unknown): value is SetBinaryLogTrustResult {
  return (
    record(value) &&
    Object.keys(value).length === 6 &&
    value.operation === 'set_binary_log_trust' &&
    typeof value.operationId === 'string' &&
    value.operationId.length > 0 &&
    typeof value.previousEnabled === 'boolean' &&
    typeof value.enabled === 'boolean' &&
    typeof value.binaryLoggingEnabled === 'boolean' &&
    typeof value.warnings === 'number' &&
    Number.isSafeInteger(value.warnings) &&
    value.warnings >= 0
  );
}

const emptyInputSchema: StandardSchemaWithJSON<Record<string, never>> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return record(value) && Object.keys(value).length === 0
        ? { value: Object.freeze({}) }
        : { issues: [{ message: 'Invalid arguments for inspect_binary_log_trust.' }] };
    },
    jsonSchema: {
      input: () => ({ type: 'object', additionalProperties: false, properties: {} }),
      output: () => ({ type: 'object', additionalProperties: false, properties: {} }),
    },
  },
};

const setInputSchema: StandardSchemaWithJSON<SetBinaryLogTrustInput> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      try {
        return { value: normalizeSetBinaryLogTrustInput(value) };
      } catch {
        return { issues: [{ message: 'Invalid arguments for set_binary_log_trust.' }] };
      }
    },
    jsonSchema: { input: setBinaryLogTrustInputJsonSchema, output: setBinaryLogTrustInputJsonSchema },
  },
};

function errorResult(error: unknown) {
  const outcome = toSafeMigrationAdministrationOutcome(error, wasMigrationAdministrationSubmitted(error));
  const structuredContent =
    outcome.retryAdvice === undefined
      ? { code: outcome.code, message: outcome.message }
      : { code: outcome.code, message: outcome.message, retryAdvice: outcome.retryAdvice };
  return { content: [{ type: 'text' as const, text: outcome.message }], structuredContent, isError: true };
}

const inspectionOutputSchema: StandardSchemaWithJSON<BinaryLogTrustInspectionResult | BinaryLogTrustError> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return validInspectionResult(value) || validError(value)
        ? { value: value as BinaryLogTrustInspectionResult | BinaryLogTrustError }
        : { issues: [{ message: 'inspect_binary_log_trust result is invalid.' }] };
    },
    jsonSchema: {
      input: () => ({
        anyOf: [
          {
            type: 'object',
            additionalProperties: false,
            required: ['binaryLoggingEnabled', 'trustFunctionCreatorsEnabled'],
            properties: { binaryLoggingEnabled: { type: 'boolean' }, trustFunctionCreatorsEnabled: { type: 'boolean' } },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['code', 'message'],
            properties: { code: { type: 'string' }, message: { type: 'string' }, retryAdvice: { const: 'VERIFY_STATE_BEFORE_RETRYING' } },
          },
        ],
      }),
      output: () => ({
        anyOf: [
          {
            type: 'object',
            additionalProperties: false,
            required: ['binaryLoggingEnabled', 'trustFunctionCreatorsEnabled'],
            properties: { binaryLoggingEnabled: { type: 'boolean' }, trustFunctionCreatorsEnabled: { type: 'boolean' } },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['code', 'message'],
            properties: { code: { type: 'string' }, message: { type: 'string' }, retryAdvice: { const: 'VERIFY_STATE_BEFORE_RETRYING' } },
          },
        ],
      }),
    },
  },
};

const setOutputSchema: StandardSchemaWithJSON<SetBinaryLogTrustResult | BinaryLogTrustError> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return validSetResult(value) || validError(value)
        ? { value: value as SetBinaryLogTrustResult | BinaryLogTrustError }
        : { issues: [{ message: 'set_binary_log_trust result is invalid.' }] };
    },
    jsonSchema: {
      input: () => ({
        anyOf: [
          {
            type: 'object',
            additionalProperties: false,
            required: ['operation', 'operationId', 'previousEnabled', 'enabled', 'binaryLoggingEnabled', 'warnings'],
            properties: {
              operation: { const: 'set_binary_log_trust' },
              operationId: { type: 'string', minLength: 1 },
              previousEnabled: { type: 'boolean' },
              enabled: { type: 'boolean' },
              binaryLoggingEnabled: { type: 'boolean' },
              warnings: { type: 'integer', minimum: 0 },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['code', 'message'],
            properties: { code: { type: 'string' }, message: { type: 'string' }, retryAdvice: { const: 'VERIFY_STATE_BEFORE_RETRYING' } },
          },
        ],
      }),
      output: () => ({
        anyOf: [
          {
            type: 'object',
            additionalProperties: false,
            required: ['operation', 'operationId', 'previousEnabled', 'enabled', 'binaryLoggingEnabled', 'warnings'],
            properties: {
              operation: { const: 'set_binary_log_trust' },
              operationId: { type: 'string', minLength: 1 },
              previousEnabled: { type: 'boolean' },
              enabled: { type: 'boolean' },
              binaryLoggingEnabled: { type: 'boolean' },
              warnings: { type: 'integer', minimum: 0 },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['code', 'message'],
            properties: { code: { type: 'string' }, message: { type: 'string' }, retryAdvice: { const: 'VERIFY_STATE_BEFORE_RETRYING' } },
          },
        ],
      }),
    },
  },
};

/** Registers the read-only, independently enabled inspection of the trigger binary-log prerequisite. */
export function registerInspectBinaryLogTrustTool(server: McpServer, mysql: ConnectionLayerBundle, options: BinaryLogTrustOptions): void {
  server.registerTool(
    'inspect_binary_log_trust',
    {
      title: 'Inspect binary-log trigger prerequisite',
      description:
        'Reports only whether binary logging and log_bin_trust_function_creators are enabled. It accepts no SQL, variable name, or connection override.',
      inputSchema: emptyInputSchema,
      outputSchema: inspectionOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      try {
        if (!options.configuration.enabled.inspect_binary_log_trust) throw new MigrationAdministrationCapabilityDisabledError();
        const result = await readBinaryLogTrustPrerequisite(mysql);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

/** Registers the only confirmed global transition allowed for the trigger binary-log prerequisite. */
export function registerSetBinaryLogTrustTool(server: McpServer, mysql: ConnectionLayerBundle, options: BinaryLogTrustOptions): void {
  server.registerTool(
    'set_binary_log_trust',
    {
      title: 'Set binary-log trigger prerequisite',
      description:
        'Changes only log_bin_trust_function_creators to an explicit boolean after exact expected-state preflight and confirmation. It accepts no variable name, expression, session value, or SQL.',
      inputSchema: setInputSchema,
      outputSchema: setOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) => {
      let audit: ReturnType<typeof createMigrationAdministrationAuditAttempt> | undefined;
      try {
        if (!options.configuration.enabled.set_binary_log_trust) throw new MigrationAdministrationCapabilityDisabledError();
        const normalized = normalizeSetBinaryLogTrustInput(input);
        assertMigrationAdministrationConfirmation('set_binary_log_trust', binaryLogTrustTransitionTarget(normalized), normalized.confirmation);
        const previous = await readBinaryLogTrustPrerequisite(mysql);
        const effectivePrincipal = await readMigrationAdministrationEffectivePrincipal(mysql);
        audit = createMigrationAdministrationAuditAttempt(
          {
            operation: 'set_binary_log_trust',
            effectivePrincipal,
            target: binaryLogTrustAuditTarget(normalized, previous.trustFunctionCreatorsEnabled),
          },
          { writer: options.auditWriter },
        );
        if (previous.trustFunctionCreatorsEnabled !== normalized.expectedEnabled) throw new MigrationAdministrationConflictError();
        const statement = createSetBinaryLogTrustStatement(normalized);
        audit.markSubmitted();
        const result = await mysql.migrationAdministration.executeSetBinaryLogTrust(statement);
        const effective = await readBinaryLogTrustPrerequisite(mysql);
        if (effective.trustFunctionCreatorsEnabled !== normalized.enabled) throw new MigrationAdministrationExecutionError(true);
        audit.emit();
        const response: SetBinaryLogTrustResult = Object.freeze({
          operation: 'set_binary_log_trust',
          operationId: audit.operationId,
          previousEnabled: previous.trustFunctionCreatorsEnabled,
          enabled: effective.trustFunctionCreatorsEnabled,
          binaryLoggingEnabled: effective.binaryLoggingEnabled,
          warnings: result.warningStatus,
        });
        return { content: [{ type: 'text' as const, text: JSON.stringify(response) }], structuredContent: response };
      } catch (error) {
        if (audit !== undefined) {
          try {
            audit.emit({ error });
          } catch {
            /* preserve the sanitized execution outcome */
          }
        }
        return errorResult(error);
      }
    },
  );
}
