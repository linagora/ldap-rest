/**
 * @module plugins/auth/authzDynamicHash
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * Verify bearer tokens against LDAP `userPassword` hashes.
 *
 * Supported RFC 3112 schemes:
 *   {SSHA}    — salted SHA-1     (OpenLDAP default)
 *   {SHA}     — unsalted SHA-1
 *   {SSHA256} — salted SHA-256
 *   {SHA256}  — unsalted SHA-256
 *   {SSHA512} — salted SHA-512
 *   {SHA512}  — unsalted SHA-512
 *   {MD5}     — unsalted MD5     (legacy, not recommended)
 *   {SMD5}    — salted MD5       (legacy, not recommended)
 *   {CLEARTEXT} / no prefix      — cleartext (test environments only)
 *
 * All comparisons use `crypto.timingSafeEqual` / `timingSafeStringEqual`
 * to prevent timing side-channels on the secret.
 */
import crypto from 'crypto';

const HASH_LENGTHS: Record<string, number> = {
  sha1: 20,
  sha256: 32,
  sha512: 64,
  md5: 16,
};

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Strict canonical-base64 check. `Buffer.from(x, 'base64')` silently drops
 * garbage characters, so we must validate before decoding — otherwise a hash
 * with a smuggled prefix could be accepted with a shorter effective payload.
 */
function isCanonicalBase64(payload: string): boolean {
  if (payload.length === 0 || payload.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return false;
  // Round-trip must reproduce the input byte-for-byte.
  return Buffer.from(payload, 'base64').toString('base64') === payload;
}

function verifySalted(
  algo: 'sha1' | 'sha256' | 'sha512' | 'md5',
  payload: string,
  password: string
): boolean {
  if (!isCanonicalBase64(payload)) return false;
  const decoded = Buffer.from(payload, 'base64');
  const digestLen = HASH_LENGTHS[algo];
  if (decoded.length <= digestLen) return false;
  const storedHash = decoded.subarray(0, digestLen);
  const salt = decoded.subarray(digestLen);
  const computed = crypto
    .createHash(algo)
    .update(Buffer.from(password, 'utf8'))
    .update(salt)
    .digest();
  if (computed.length !== storedHash.length) return false;
  return crypto.timingSafeEqual(storedHash, computed);
}

function verifyUnsalted(
  algo: 'sha1' | 'sha256' | 'sha512' | 'md5',
  payload: string,
  password: string
): boolean {
  if (!isCanonicalBase64(payload)) return false;
  const computed = crypto
    .createHash(algo)
    .update(Buffer.from(password, 'utf8'))
    .digest('base64');
  return timingSafeStringEqual(payload, computed);
}

type Verifier = (payload: string, provided: string) => boolean;

const salted =
  (algo: 'sha1' | 'sha256' | 'sha512' | 'md5'): Verifier =>
  (payload, provided) =>
    verifySalted(algo, payload, provided);

const unsalted =
  (algo: 'sha1' | 'sha256' | 'sha512' | 'md5'): Verifier =>
  (payload, provided) =>
    verifyUnsalted(algo, payload, provided);

const cleartext: Verifier = (payload, provided) =>
  timingSafeStringEqual(provided, payload);

/** The schemes a stored password can be verified in, by upper-cased name */
const VERIFIERS: ReadonlyMap<string, Verifier> = new Map([
  ['SSHA', salted('sha1')],
  ['SHA', unsalted('sha1')],
  ['SSHA256', salted('sha256')],
  ['SHA256', unsalted('sha256')],
  ['SSHA512', salted('sha512')],
  ['SHA512', unsalted('sha512')],
  ['SMD5', salted('md5')],
  ['MD5', unsalted('md5')],
  ['CLEARTEXT', cleartext],
  ['PLAIN', cleartext],
]);

/** What verifies a stored password, undefined when its scheme is unknown */
function verifierOf(
  stored: string
): { verify: Verifier; payload: string } | undefined {
  const m = /^\{([A-Za-z0-9-]+)\}(.*)$/.exec(stored);
  // No scheme prefix → treat as cleartext
  if (!m) return { verify: cleartext, payload: stored };
  const verify = VERIFIERS.get(m[1].toUpperCase());
  return verify && { verify, payload: m[2] };
}

/**
 * Whether {@link verifyLdapPassword} knows the scheme of a stored password:
 * its `false` then means another password, not a scheme it cannot judge.
 */
export function canVerifyLdapPassword(stored: string): boolean {
  return verifierOf(stored) !== undefined;
}

/**
 * Verify a provided bearer token against a stored LDAP-style hash.
 *
 * The stored hash is typically the contents of `userPassword`:
 * either `{SCHEME}<data>` or cleartext.
 */
export function verifyLdapPassword(provided: string, stored: string): boolean {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  if (typeof stored !== 'string' || stored.length === 0) return false;

  // Unknown scheme: refuse authentication rather than risk a silent match.
  const verifier = verifierOf(stored);
  return verifier ? verifier.verify(verifier.payload, provided) : false;
}

/**
 * Convenience helpers for tests / tooling to generate an LDAP-style hash.
 *
 * These are NOT used by the runtime verification path and NOT intended for
 * use as a general password-hashing function: the primary use case is
 * seeding LDAP token fixtures in tests. Production `userPassword` values
 * should be generated by `slappasswd` (or another operator tool) with a
 * scheme of your choice. The RFC 3112 `{SSHA}` scheme uses a single SHA-1
 * round — adequate for LDAP bearer-token interop, not adequate for
 * user-chosen passwords. Prefer `sshaHash('sha512', …)` (`{SSHA512}`) when
 * generating new fixtures.
 */
export type SshaAlgo = 'sha1' | 'sha256' | 'sha512';

const SCHEME_BY_ALGO: Record<SshaAlgo, string> = {
  sha1: 'SSHA',
  sha256: 'SSHA256',
  sha512: 'SSHA512',
};

export function sshaHash(
  algo: SshaAlgo,
  password: string,
  salt?: Buffer
): string {
  const s = salt || crypto.randomBytes(16);
  const digest = crypto
    .createHash(algo)
    .update(Buffer.from(password, 'utf8'))
    .update(s)
    .digest();
  return `{${SCHEME_BY_ALGO[algo]}}${Buffer.concat([digest, s]).toString('base64')}`;
}

/**
 * Legacy alias: generate an {SSHA} (salted SHA-1) hash.
 * Retained so existing tests keep working. Prefer `sshaHash('sha512', ...)`
 * for new fixtures.
 */
export function ssha(password: string, salt?: Buffer): string {
  return sshaHash('sha1', password, salt);
}
