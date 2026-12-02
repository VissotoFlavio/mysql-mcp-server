import { normalizeSetBinaryLogTrustInput, type SetBinaryLogTrustInput } from '../tools/binary-log-trust-input.js';

export interface BuiltSetBinaryLogTrustStatement {
  readonly sql: string;
}

/** Produces the only allowed SET GLOBAL form for the binary-log trigger prerequisite. */
export function buildSetBinaryLogTrustStatement(input: SetBinaryLogTrustInput): BuiltSetBinaryLogTrustStatement {
  const normalized = normalizeSetBinaryLogTrustInput(input);
  return Object.freeze({ sql: `SET GLOBAL log_bin_trust_function_creators = ${normalized.enabled ? '1' : '0'}` });
}
