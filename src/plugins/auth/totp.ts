/**
 * @module plugins/auth/totp
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * TOTP-based authentication plugin
 * @group Plugins
 */
import { createHmac, timingSafeEqual } from 'crypto';

import type { Response } from 'express';

import { unauthorized } from '../../lib/expressFormatedResponses.js';
import { rateLimitKey, requestClientIp } from '../../lib/ipAddress.js';
import AuthBase, { type DmRequest } from '../../lib/auth/base.js';
import type { Role } from '../../abstract/plugin.js';

import { totpOptions } from './auth.options.js';

interface TotpUser {
  name: string;
  secret: string; // Base32 encoded secret
  digits: number; // Number of digits in TOTP code
}

/** Wrong codes counted in one window, which starts at the first of them. */
interface Failures {
  count: number;
  resetTime: number;
}

/**
 * The wrong codes of one user: each network it authenticated from has its own
 * budget, so that others cannot lock it out, and they all share another. A
 * network is what {@link rateLimitKey} makes of an address.
 */
interface Attempts {
  /** Ordered from the least to the most recent success. */
  known: Map<string, Failures>;
  others: Failures;
}

/** Wrong codes a budget takes before every code is refused. */
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** Networks remembered per user, for services with several instances. */
const MAX_KNOWN_NETWORKS = 5;

export default class AuthTotp extends AuthBase {
  static optionDefinitions = totpOptions;

  protected knownIdentities(): string[] {
    return this.totpUsers.map(user => user.name);
  }

  protected identitySource(): string {
    return 'req.user and req.userName: the name given in --auth-totp';
  }

  name = 'authTotp';
  roles: Role[] = ['auth'] as const;
  private totpUsers: TotpUser[] = [];
  private window: number; // Time window for validation (±window * step seconds)
  private step: number; // Time step in seconds (typically 30)
  /** Last counter accepted per user, so an observed code is not reusable. */
  private lastCounters = new Map<string, number>();
  /** Keyed by configured user name, so bounded by the configuration. */
  private attempts = new Map<string, Attempts>();

  constructor(...args: ConstructorParameters<typeof AuthBase>) {
    super(...args);

    // Parse TOTP configuration
    const settings = this.options(totpOptions);
    const totpConfig = settings.auth_totp;
    this.window = settings.auth_totp_window;
    this.step = settings.auth_totp_step;

    totpConfig.forEach((entry, index) => {
      const parts = entry.split(':');
      // Format: "secret:name" or "secret:name:digits"
      const [secret, name, digitsField] = parts.map(p => p.trim());
      const digits = digitsField === undefined ? 6 : Number(digitsField);
      const fail = (why: string): never => {
        throw new Error(
          `Invalid --auth-totp entry at index ${index}: ${why}; entries ` +
            'are separated by `,`, `;` or newlines'
        );
      };
      if (parts.length < 2 || parts.length > 3 || !secret || !name)
        fail('expected "secret:name[:digits]"');
      if (!this.isValidBase32(secret)) fail('the secret is not Base32');
      if (
        digitsField === '' ||
        !Number.isInteger(digits) ||
        digits < 6 ||
        digits > 10
      )
        fail('digits must be an integer from 6 to 10');

      this.totpUsers.push({ name, secret, digits });
    });

    if (this.totpUsers.length === 0) {
      this.logger.warn('No valid TOTP users configured');
    } else {
      this.logger.info(
        `TOTP authentication initialized with ${this.totpUsers.length} user(s)`
      );
    }
  }

  authMethod(req: DmRequest, res: Response, next: () => void): void {
    const authHeader = req.headers['authorization'];

    if (!authHeader || !/^Bearer .+/.test(authHeader)) {
      this.logger.warn('Missing or invalid Authorization header');
      return unauthorized(res);
    }

    // `Bearer <name>:<code>`: a code names the user it was issued to, so one
    // is never tried against every secret in the configuration.
    const token = authHeader.replace(/^Bearer\s+/i, '');
    const separator = token.lastIndexOf(':');
    if (separator <= 0 || separator === token.length - 1) {
      this.logger.warn(
        'Missing TOTP user: expected Authorization: Bearer <name>:<code>'
      );
      return unauthorized(res);
    }
    const name = token.slice(0, separator);
    const code = token.slice(separator + 1);
    const user = this.totpUsers.find(entry => entry.name === name);
    if (!user) {
      this.logger.warn(`Unknown TOTP user: ${name}`);
      return unauthorized(res);
    }

    const address = requestClientIp(req);
    const network = rateLimitKey(address);
    // The answer of a wrong code, so that rateLimit goes on counting
    if (this.isLocked(user.name, network)) {
      this.logger.debug(
        `TOTP code refused for user ${name} from ${address}: too many wrong codes`
      );
      return unauthorized(res);
    }

    const counter = this.verifyTotp(user.secret, code, user.digits);
    if (counter !== null && this.acceptCounter(user.name, counter)) {
      this.logger.debug(
        `TOTP authentication successful for user: ${user.name}`
      );
      this.rememberNetwork(user.name, network);
      this.publishIdentity(req, user.name);
      return next();
    }

    this.logger.warn(`Unauthorized TOTP token for user: ${name}`);
    // A right code already used is not a guess: counting it would let a client
    // sending two requests within one step lock itself out
    if (counter === null) this.recordFailure(user.name, network);
    return unauthorized(res);
  }

  /** Whether the budget this network draws on is spent. */
  private isLocked(name: string, network: string): boolean {
    const { known, others } = this.attemptsOf(name);
    const failures = known.get(network) ?? others;
    return failures.count >= MAX_FAILURES && Date.now() <= failures.resetTime;
  }

  private recordFailure(name: string, network: string): void {
    const { known, others } = this.attemptsOf(name);
    const own = known.get(network);
    const failures = own ?? others;
    const now = Date.now();
    if (now > failures.resetTime) {
      failures.count = 0;
      failures.resetTime = now + FAILURE_WINDOW_MS;
    }
    if (++failures.count === MAX_FAILURES)
      this.logger.warn(
        `Too many wrong TOTP codes for user ${name} from ` +
          (own
            ? `${network}, which it authenticated from`
            : 'other addresses than those it authenticated from') +
          `: refused until ${new Date(failures.resetTime).toISOString()}`
      );
  }

  /**
   * Give a network that succeeded its own budget. One whose window is running
   * is never forgotten, so that coming back does not give a fresh one; when all
   * are, the new network stays on the shared budget, which no success resets.
   */
  private rememberNetwork(name: string, network: string): void {
    const { known } = this.attemptsOf(name);
    let failures = known.get(network);
    if (failures) {
      known.delete(network);
    } else {
      if (known.size >= MAX_KNOWN_NETWORKS) {
        const now = Date.now();
        const idle = [...known].find(([, entry]) => now > entry.resetTime);
        if (!idle) return;
        known.delete(idle[0]);
      }
      failures = { count: 0, resetTime: 0 };
    }
    known.set(network, failures);
  }

  private attemptsOf(name: string): Attempts {
    let attempts = this.attempts.get(name);
    if (!attempts) {
      attempts = { known: new Map(), others: { count: 0, resetTime: 0 } };
      this.attempts.set(name, attempts);
    }
    return attempts;
  }

  /**
   * Whether a counter is new for this user: a code is accepted once, so an
   * observed one is not a bearer credential for the rest of its window.
   */
  private acceptCounter(name: string, counter: number): boolean {
    const last = this.lastCounters.get(name);
    if (last !== undefined && counter <= last) return false;
    this.lastCounters.set(name, counter);
    return true;
  }

  /**
   * Verify a TOTP token against a secret
   *
   * @returns the counter it matched, or null
   */
  private verifyTotp(
    secret: string,
    token: string,
    digits: number
  ): number | null {
    const now = Math.floor(Date.now() / 1000);

    // Check current time window and adjacent windows
    for (let i = -this.window; i <= this.window; i++) {
      const counter = Math.floor(now / this.step) + i;
      const expectedToken = this.generateTotp(secret, counter, digits);

      if (this.sameCode(expectedToken, token)) return counter;
    }

    return null;
  }

  /** Compare two codes without letting a difference shorten the comparison. */
  private sameCode(expected: string, given: string): boolean {
    const left = Buffer.from(expected, 'utf8');
    const right = Buffer.from(given, 'utf8');
    return left.length === right.length && timingSafeEqual(left, right);
  }

  /**
   * Generate a TOTP token using HMAC-SHA1
   */
  private generateTotp(
    secret: string,
    counter: number,
    digits: number
  ): string {
    // Decode Base32 secret
    const key = this.base32Decode(secret);

    // Convert counter to 8-byte buffer (big-endian)
    const counterBuffer = Buffer.alloc(8);
    counterBuffer.writeBigUInt64BE(BigInt(counter));

    // Generate HMAC-SHA1
    const hmac = createHmac('sha1', key);
    hmac.update(counterBuffer);
    const hash = hmac.digest();

    // Dynamic truncation (RFC 4226)
    const offset = hash[hash.length - 1] & 0x0f;
    const truncatedHash =
      ((hash[offset] & 0x7f) << 24) |
      ((hash[offset + 1] & 0xff) << 16) |
      ((hash[offset + 2] & 0xff) << 8) |
      (hash[offset + 3] & 0xff);

    // Generate N-digit code
    const code = truncatedHash % Math.pow(10, digits);
    return code.toString().padStart(digits, '0');
  }

  /**
   * Decode a Base32 string to Buffer
   */
  private base32Decode(input: string): Buffer {
    const base32Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    // Remove trailing padding characters (avoid ReDoS by using simple loop instead of regex)
    let cleanInput = input.toUpperCase();
    while (cleanInput.endsWith('=')) {
      cleanInput = cleanInput.slice(0, -1);
    }

    let bits = 0;
    let value = 0;
    const output: number[] = [];

    for (let i = 0; i < cleanInput.length; i++) {
      const idx = base32Chars.indexOf(cleanInput[i]);
      if (idx === -1) {
        throw new Error(`Invalid Base32 character: ${cleanInput[i]}`);
      }

      value = (value << 5) | idx;
      bits += 5;

      if (bits >= 8) {
        output.push((value >>> (bits - 8)) & 0xff);
        bits -= 8;
      }
    }

    return Buffer.from(output);
  }

  /**
   * Validate if a string is valid Base32
   */
  private isValidBase32(input: string): boolean {
    const base32Regex = /^[A-Z2-7]+=*$/;
    return base32Regex.test(input.toUpperCase());
  }
}
