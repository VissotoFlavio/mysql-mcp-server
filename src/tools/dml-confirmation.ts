import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import type { ConnectionLayer } from '../db/pool.js';

const CONFIRMATION_PREFIX = 'DML:';
const CONFIRMATION_TTL_MS = 5 * 60 * 1000;
const MAX_CONFIRMATIONS = 2048;

type Confirmation = Readonly<{
  requestHash: string;
  metadataRevision: string;
  expiresAt: number;
}>;

const confirmationsByScope = new WeakMap<object, Map<string, Confirmation>>();

/** Raised when a DML confirmation is absent, malformed, expired, stale, or already consumed. */
export class DmlConfirmationError extends Error {
  constructor() {
    super('A current confirmation from the matching DML preview is required.');
    this.name = 'DmlConfirmationError';
  }
}

function scopeFor(mysql: ConnectionLayer): object {
  return mysql.metadataAttestationScope ?? mysql;
}

function confirmations(mysql: ConnectionLayer): Map<string, Confirmation> {
  const scope = scopeFor(mysql);
  let value = confirmationsByScope.get(scope);
  if (value === undefined) {
    value = new Map();
    confirmationsByScope.set(scope, value);
  }
  return value;
}

function prune(entries: Map<string, Confirmation>, now: number): void {
  for (const [token, confirmation] of entries) {
    if (confirmation.expiresAt <= now) entries.delete(token);
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function requestHash(request: unknown): string {
  return createHash('sha256').update(canonicalJson(request), 'utf8').digest('hex');
}

function sameHash(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'hex');
  const rightBytes = Buffer.from(right, 'hex');
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

export function issueDmlConfirmation(mysql: ConnectionLayer, request: unknown, metadataRevision: string): string {
  const entries = confirmations(mysql);
  const now = Date.now();
  prune(entries, now);
  if (entries.size >= MAX_CONFIRMATIONS) throw new DmlConfirmationError();
  const token = randomBytes(32).toString('hex');
  entries.set(token, Object.freeze({ requestHash: requestHash(request), metadataRevision, expiresAt: now + CONFIRMATION_TTL_MS }));
  return `${CONFIRMATION_PREFIX}${token}`;
}

/** Consumes an opaque confirmation only after the current metadata has been revalidated. */
export function consumeDmlConfirmation(mysql: ConnectionLayer, confirmation: unknown, request: unknown, metadataRevision: string): void {
  if (typeof confirmation !== 'string' || !new RegExp(`^${CONFIRMATION_PREFIX}[0-9a-f]{64}$`, 'u').test(confirmation)) {
    throw new DmlConfirmationError();
  }
  const token = confirmation.slice(CONFIRMATION_PREFIX.length);
  const entries = confirmations(mysql);
  const now = Date.now();
  prune(entries, now);
  const stored = entries.get(token);
  if (
    stored === undefined ||
    stored.expiresAt <= now ||
    !sameHash(stored.requestHash, requestHash(request)) ||
    !sameHash(stored.metadataRevision, metadataRevision)
  ) {
    throw new DmlConfirmationError();
  }
  entries.delete(token);
}
