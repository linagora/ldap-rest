/**
 * Cookies an authentication plugin reads and writes itself, and values
 * sealed so that the browser carrying them can neither read nor change them.
 * @module lib/auth/sealedCookie
 */
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'crypto';
import { deflateRawSync, inflateRawSync } from 'zlib';

import type { Request } from 'express';

const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Well over what fits in a cookie once deflated */
const MAX_PLAIN_BYTES = 65536;

/**
 * The cookies of a request. The first of two cookies of one name wins, the
 * one of the most specific path as browsers order them.
 *
 * @param req incoming request
 * @returns the values by name, as sent
 */
export function cookiesOf(req: Request): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const pair of (req.headers.cookie ?? '').split(';')) {
    const cut = pair.indexOf('=');
    if (cut < 0) continue;
    const name = pair.slice(0, cut).trim();
    if (!cookies.has(name)) cookies.set(name, pair.slice(cut + 1).trim());
  }
  return cookies;
}

/**
 * Derive a sealing key from a secret used for something else.
 *
 * @param secret the secret
 * @param purpose tells the keys derived from one secret apart
 * @returns an AES-256 key
 */
export function sealingKey(secret: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, '', purpose, 32));
}

/**
 * Compress, encrypt and authenticate a value.
 *
 * @param key from `sealingKey`
 * @param context what the value belongs to; `unseal` needs the same
 * @param value the text to seal
 * @returns a cookie-safe string
 */
export function seal(key: Buffer, context: string, value: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([
    cipher.update(deflateRawSync(value)),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/**
 * The value `seal` was given, or null for anything it did not produce with
 * this key and this context.
 */
export function unseal(
  key: Buffer,
  context: string,
  sealed: string
): string | null {
  const raw = Buffer.from(sealed, 'base64url');
  if (raw.length <= IV_BYTES + TAG_BYTES) return null;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      raw.subarray(0, IV_BYTES),
      { authTagLength: TAG_BYTES }
    );
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const body = Buffer.concat([
      decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]);
    return inflateRawSync(body, {
      maxOutputLength: MAX_PLAIN_BYTES,
    }).toString();
  } catch {
    return null;
  }
}
