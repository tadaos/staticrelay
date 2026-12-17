import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ClientPermission, PairedClient, StoredPairedClient } from './types.ts';

/** Every permission a paired device can hold, in the order they are listed. */
export const CLIENT_PERMISSIONS: readonly ClientPermission[] = ['read', 'send', 'respond'];

/** Most paired devices whose credential has not expired, per state file. */
export const MAX_PAIRED_CLIENTS = 64;

/** How long a device credential lasts: 30 days, not renewed. */
export const CLIENT_TTL_MS = 30 * 24 * 60 * 60_000;

/** Longest label of a device. */
const LABEL_LENGTH = 64;

/**
 * The permissions as given, checked: a non-empty list of known ones, with
 * `read` whenever there is an action (every action works on what the client
 * reads). Returned in the canonical order, without repeats. Throws with the reason.
 */
export function checkPermissions(value: unknown): ClientPermission[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error('permissions must be a non-empty list');
  for (const permission of value) {
    if (permission === 'admin') throw new Error('admin stays with the local owner: a paired device does not administer agents');
    if (!CLIENT_PERMISSIONS.includes(permission)) {
      throw new Error(`unknown permission ${JSON.stringify(permission)}; the known ones are ${CLIENT_PERMISSIONS.join(', ')}`);
    }
  }
  if (!value.includes('read')) throw new Error('every set of permissions includes read');
  return CLIENT_PERMISSIONS.filter((permission) => value.includes(permission));
}

/** A label: one line, at most 64 characters, no control characters. Throws with the reason. */
export function checkLabel(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('label must be a non-empty string');
  if (value.length > LABEL_LENGTH || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) {
    throw new Error(`label must be one line of at most ${LABEL_LENGTH} characters`);
  }
  return value.trim();
}

/** Public id of a device: 16 random bytes, base64url. */
export const CLIENT_ID = /^[A-Za-z0-9_-]{22}$/;

/** A device credential: version, public id, 32 random bytes; all base64url. */
const TOKEN = /^sr1\.([A-Za-z0-9_-]{22})\.[A-Za-z0-9_-]{43}$/;

/** A new credential and its id. */
export function newCredential(): { id: string; token: string } {
  const id = randomBytes(16).toString('base64url');
  return { id, token: `sr1.${id}.${randomBytes(32).toString('base64url')}` };
}

/** The id inside a credential of the right shape; undefined for anything else. */
export const credentialId = (token: unknown): string | undefined =>
  typeof token === 'string' ? TOKEN.exec(token)?.[1] : undefined;

/** What is stored of a credential. */
export const digestOf = (token: string): string => createHash('sha256').update(token).digest('hex');

/** A stored digest against a credential, in constant time. */
export function digestMatches(stored: string, token: string): boolean {
  const expected = Buffer.from(stored, 'hex');
  const given = createHash('sha256').update(token).digest();
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Symbols of a pairing code: 32, none that reads like another (no 0, 1, I, O). */
export const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

/** Symbols in a pairing code. */
export const CODE_LENGTH = 8;

/** A pairing code from `random` (one byte per symbol; 256 is a multiple of 32, so none is likelier). */
export function newCode(random: (size: number) => Buffer = randomBytes): string {
  return [...random(CODE_LENGTH)].map((byte) => CODE_ALPHABET[byte & 31]).join('');
}

/**
 * A code as a person may type it (lower case, spaces, hyphens), in the form it
 * was issued; undefined when it cannot be one.
 */
export function normalizeCode(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 32) return undefined;
  const code = value.replace(/[\s-]/g, '').toUpperCase();
  return code.length === CODE_LENGTH && [...code].every((symbol) => CODE_ALPHABET.includes(symbol)) ? code : undefined;
}

/** A paired device as clients see it: a copy, without its digest. */
export const publicClient = (client: StoredPairedClient): PairedClient => ({
  id: client.id,
  ...(client.label !== undefined ? { label: client.label } : {}),
  permissions: [...client.permissions],
  createdAt: client.createdAt,
  expiresAt: client.expiresAt,
});

