/**
 * @module plugins/twake/appAccountsApi
 *
 * API plugin for managing applicative accounts (device/app accounts)
 * Provides endpoints for listing, creating, and deleting applicative accounts
 */
import { createHash, randomInt } from 'crypto';

import { Type } from '@sinclair/typebox';
import type { Express, Request, Response } from 'express';

import DmPlugin, { defineRoute, type Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import type { SearchResult } from '../../lib/ldapActions.js';
import {
  AUTHZ_REFUSED,
  HttpError,
  ServiceUnavailableError,
  errorBody,
  isAuthzRefusal,
} from '../../lib/errors.js';
import { extractLdapCode } from '../../lib/ldapCodes.js';
import {
  escapeDnValue,
  escapeLdapFilter,
  isDnInBranch,
  normalizeDn,
  parseDirectoryDate,
} from '../../lib/utils.js';
import {
  canVerifyLdapPassword,
  verifyLdapPassword,
} from '../auth/authzDynamicHash.js';

import {
  appAccountsOptions,
  type AppAccountsOptions,
} from './appAccounts.options.js';

export const AppAccountsParams = Type.Object({
  user: Type.String({ minLength: 1 }),
});

export const AppAccountParams = Type.Object({
  user: Type.String({ minLength: 1 }),
  uid: Type.String({ minLength: 1 }),
});

export const AppAccountCreateBody = Type.Object({
  name: Type.Optional(Type.String()),
});

export const AppAccountDeleteQuery = Type.Object({
  revokeUnidentified: Type.Optional(Type.Boolean()),
});

/**
 * @openapi-component
 * AppAccount:
 *   type: object
 *   description: |
 *     An application-specific identity attached to a user.  App accounts
 *     allow a single principal user to authenticate as different named
 *     "devices" or "applications" each with its own credential, while
 *     sharing the same mail address.
 *   required: [uid]
 *   properties:
 *     uid:
 *       type: string
 *       description: |
 *         Unique identifier of the app account.  Format:
 *         `<prefix>_c<8-digits>`, where `<prefix>` is the `:user` path param
 *         (the resolution value — the mail by default) sanitized into a
 *         uid-safe token (e.g. `alice@example.com` -> `alice_example_com`).
 *       example: alice_example_com_c04729183
 *     name:
 *       type: string
 *       description: Human-readable label (stored as LDAP `description`).
 *       example: Work laptop
 *     createdAt:
 *       type: string
 *       format: date-time
 *       description: |
 *         Creation date (LDAP `createTimestamp`), absent when the directory
 *         does not return it or returns a value that is not a date.
 *       example: '2026-10-02T08:14:47.000Z'
 *   example:
 *     uid: alice_c04729183
 *     name: Work laptop
 *     createdAt: '2026-10-02T08:14:47.000Z'
 * AppAccountCreated:
 *   type: object
 *   description: |
 *     Response returned when a new app account is successfully created.
 *     The one-time cleartext password is included here and never returned
 *     again — callers must store it immediately.
 *   required: [uid, pwd, mail]
 *   properties:
 *     uid:
 *       type: string
 *       description: Identifier of the newly created app account.
 *       example: alice_c04729183
 *     pwd:
 *       type: string
 *       description: |
 *         One-time cleartext password generated for this account.
 *         Format: 6 blocks of 4 characters separated by `-`
 *         (e.g. `Ab3@-xYz!-9pQ#-Sv4$-mN8!-pQ5@`).
 *         OpenLDAP hashes it via ppolicy before storage.
 *       example: Ab3@-xYz!-9pQ#-Sv4$-mN8!-pQ5@
 *     mail:
 *       type: string
 *       description: Mail address of the principal account this app account belongs to.
 *       example: alice@example.com
 *   example:
 *     uid: alice_c04729183
 *     pwd: Ab3@-xYz!-9pQ#-Sv4$-mN8!-pQ5@
 *     mail: alice@example.com
 * AppAccountCreate:
 *   type: object
 *   description: Request body for creating a new app account.
 *   properties:
 *     name:
 *       type: string
 *       description: Optional human-readable label for the new account.
 *       example: Work laptop
 *   example:
 *     name: Work laptop
 */
/** How long a request waits for those before it on the same mail, in ms */
const QUEUE_WAIT = 30_000;

/** A request that waited too long for its turn, and changed nothing */
class QueueTimeoutError extends ServiceUnavailableError {}

/**
 * Answer a refusal with its own status: an authorization plugin's is a 403,
 * as the error middleware would answer it, not the 500 of a fault.
 *
 * @returns whether the error was a refusal, and has been answered
 */
const answeredRefusal = (error: unknown, res: Response): boolean => {
  if (isAuthzRefusal(error)) {
    res.status(403).json(errorBody(error, AUTHZ_REFUSED));
    return true;
  }
  if (
    error instanceof QueueTimeoutError ||
    (error instanceof HttpError && error.statusCode < 500)
  ) {
    res.status(error.statusCode).json(errorBody(error, error.message));
    return true;
  }
  return false;
};

type SearchEntry = SearchResult['searchEntries'][number];

/** An app account, with what tells its password among the principal's */
interface AppAccount {
  dn: string;
  passwords: string[];
  fingerprints: string[];
}

/**
 * The passwords of a principal account, or why there are none to read: `gone`
 * with its user, `missing` while a user still holds the mail, or `unreadable`
 */
type PrincipalPasswords = string[] | 'gone' | 'missing' | 'unreadable';

/** Attribute of an app account recording which principal password is its own */
const FINGERPRINT_ATTR = 'labeledURI';
const FINGERPRINT_PREFIX = 'urn:ldap-rest:principal-password:sha256:';

/**
 * The fingerprint of a password as the principal account stores it.
 *
 * A lookup key, not a password hash: its input is the stored form, and no
 * password is ever verified against it, so a slow hash would bring nothing.
 */
const fingerprintOf = (stored: string): string =>
  FINGERPRINT_PREFIX + createHash('sha256').update(stored).digest('hex');

/** The stored passwords two entries given the same one hold alike */
const UNSALTED = /^(?!\{)|^\{(SHA(256|384|512)?|MD5|CLEARTEXT|PLAIN)\}/i;

const isFingerprint = (value: string): boolean =>
  value.toLowerCase().startsWith(FINGERPRINT_PREFIX);

/** An attribute's values as strings, none when it is absent */
const valuesOf = (entry: SearchEntry | undefined, name: string): string[] =>
  [entry?.[name] ?? []]
    .flat()
    .map(String)
    .filter(value => value !== '');

/** Whether a password of the principal account is this app account's */
const claims = (account: AppAccount, stored: string): boolean =>
  account.fingerprints.includes(fingerprintOf(stored)) ||
  account.passwords.includes(stored);

export default class AppAccountsApi extends DmPlugin {
  static optionDefinitions = appAccountsOptions;

  name = 'appAccountsApi';
  roles: Role[] = ['api', 'configurable'] as const;
  dependencies = {
    appAccountsConsistency: 'core/twake/appAccountsConsistency',
  };

  private readonly settings: AppAccountsOptions;
  private applicativeAccountBase: string;
  private maxAppAccounts: number;
  private mailAttr: string;
  // Attribute used to resolve the `:user` path param to the principal entry.
  // Defaults to the (unique) mail attribute; set to `uid` for the legacy
  // pre-#89 contract where `:user` is the LDAP uid. The app-account uid is
  // prefixed from this (unique) `:user` value, sanitized — so with uid it stays
  // `<uid>_c<digits>`, and with mail it becomes `<sanitized-mail>_c<digits>`.
  private userAttr: string;
  // The last creation or revocation queued for each mail, lower-cased
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly queueWait = QUEUE_WAIT;

  constructor(server: DM) {
    super(server);

    this.settings = this.options(appAccountsOptions);
    this.applicativeAccountBase = this.settings.applicative_account_base;
    this.maxAppAccounts = this.settings.max_app_accounts || 5;
    this.mailAttr = this.config.mail_attribute || 'mail';
    this.userAttr = this.settings.app_accounts_user_attribute || this.mailAttr;

    if (!this.applicativeAccountBase) {
      throw new Error(
        `${this.name}: applicative_account_base configuration is required`
      );
    }
    // A revoked app account is gone for good, never trashed
    this.derivedBranches = [this.applicativeAccountBase];

    this.logger.info(
      `${this.name}: initialized with applicative_account_base=${this.applicativeAccountBase}, max_app_accounts=${this.maxAppAccounts}, user_attribute=${this.userAttr}`
    );
  }

  /**
   * Register API routes
   */
  api(app: Express): void {
    const apiPrefix = this.config.api_prefix || '/api';

    /**
     * @openapi
     * summary: List app accounts for a user
     * description: |
     *   Returns all application-specific accounts belonging to `:user`, where
     *   `:user` is the principal account email (globally unique). Ownership is
     *   resolved by the mail attribute, not the LDAP `uid`, which may repeat
     *   under different subtrees of the directory. The principal account
     *   (whose uid equals the mail address) is always filtered out.
     *
     *   Results are sorted alphabetically by `uid`.
     * responses:
     *   '200':
     *     description: List of app accounts.
     *     content:
     *       application/json:
     *         schema:
     *           type: array
     *           items: { $ref: '#/components/schemas/AppAccount' }
     *         example:
     *           - uid: alice_c04729183
     *             name: Work laptop
     *             createdAt: '2026-10-02T08:14:47.000Z'
     *           - uid: alice_c09812345
     *             name: Mobile phone
     *             createdAt: '2026-11-14T17:03:12.000Z'
     *   '404':
     *     description: User not found.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // List applicative accounts for a user
    defineRoute(app, {
      method: 'get',
      path: `${apiPrefix}/v1/users/:user/app-accounts`,
      params: AppAccountsParams,
      handler: async ({ req, res }) => this.listAccounts(req, res),
    });

    /**
     * @openapi
     * summary: Create an app account for a user
     * description: |
     *   Creates a new application-specific identity under the configured
     *   applicative-account LDAP branch.  The server generates a random
     *   uid (`<prefix>_c<8-digits>`, prefix derived from `:user`) and a
     *   cryptographically secure password, then:
     *
     *   1. Copies `cn`, `sn`, `givenName`, `mail`, and `displayName` from
     *      the principal user entry.
     *   2. Adds the cleartext password to the principal account
     *      (`uid=<mail>`) so single-point authentication still works.
     *   3. Records on the app account which of the principal's passwords is
     *      its own, for its revocation.
     *
     *   Step 2 is not optional: services bind against the principal account,
     *   so a password absent there would authenticate nowhere. If it fails,
     *   the app account created in step 1 is rolled back and the call returns
     *   `500` rather than a credential that does not work.
     *
     *   Returns a `400` if the user has already reached the server-side
     *   maximum number of app accounts (`max_app_accounts`, default 5).
     *
     *   **The generated password is returned only once** — store it
     *   immediately.
     * requestBody:
     *   required: false
     *   content:
     *     application/json:
     *       schema: { $ref: '#/components/schemas/AppAccountCreate' }
     *       example:
     *         name: Work laptop
     * responses:
     *   '200':
     *     description: App account created — includes the one-time password.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/AppAccountCreated' }
     *         example:
     *           uid: alice_c04729183
     *           pwd: Ab3@-xYz!-9pQ#-Sv4$-mN8!-pQ5@
     *           mail: alice@example.com
     *   '400':
     *     description: User has no mail attribute or maximum account limit reached.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '404':
     *     description: |
     *       User not found, or deleted, trashed, moved or given another mail
     *       while the account was being created; the account is rolled back.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '500':
     *     description: |
     *       The password could not be added to the principal account, or the
     *       app account was deleted meanwhile; the creation is rolled back.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '503':
     *     description: |
     *       Another creation or revocation for the same mail has not ended;
     *       nothing was changed.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Create a new applicative account
    defineRoute(app, {
      method: 'post',
      path: `${apiPrefix}/v1/users/:user/app-accounts`,
      params: AppAccountsParams,
      body: AppAccountCreateBody,
      handler: async ({ req, res }) => this.createAccount(req, res),
    });

    /**
     * @openapi
     * summary: Delete an app account
     * description: |
     *   Deletes the app account identified by `:uid` and removes its
     *   password from the principal account (`uid=<mail>`). `:user` is the
     *   principal account email.
     *
     *   The target account's mail must match `:user` — attempting to delete an
     *   account that belongs to a different principal returns `403`.
     *
     *   The operation is **idempotent**: if the account does not exist,
     *   the response is still `200` with the `uid` echoed back.
     *
     *   Revocation requires reading `userPassword` in the applicative branch,
     *   to know which of the principal's values to remove. If it cannot be
     *   read — typically a bind DN without read access — or if removing it
     *   fails, the account is **kept** and the call returns `500`, so that the
     *   request stays replayable once the cause is fixed. It never reports a
     *   revocation that did not happen.
     *
     *   An account created by an earlier release may not say which value is
     *   its own, and a value stored again under another salt no longer matches
     *   what its account records. When it cannot be told from the others,
     *   nothing is changed and the call returns `409`;
     *   `revokeUnidentified=true` then removes every value no app account can
     *   be matched with. The other devices of the user set up with such a value
     *   stop opening the principal account, and need a new app account.
     * parameters:
     *   - in: query
     *     name: revokeUnidentified
     *     schema: { type: boolean, default: false }
     *     description: |
     *       When the account's password cannot be told from others on the
     *       principal account, remove all of those instead of answering `409`.
     * responses:
     *   '200':
     *     description: App account deleted (or was already absent).
     *     content:
     *       application/json:
     *         schema:
     *           type: object
     *           properties:
     *             uid:
     *               type: string
     *               description: UID of the deleted account.
     *         example:
     *           uid: alice_c04729183
     *   '403':
     *     description: |
     *       The `:uid` does not belong to `:user`, or is the principal account
     *       itself, or the caller may not delete the app account or change the
     *       principal account.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '409':
     *     description: |
     *       The account's password cannot be told from others on the principal
     *       account; nothing was changed. See `revokeUnidentified`.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '500':
     *     description: |
     *       The passwords could not be read, the principal account was not
     *       found though the user is there, or the account's password could
     *       not be removed from it; the app account was left in place.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '503':
     *     description: |
     *       Another creation or revocation for the same mail has not ended;
     *       nothing was changed.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Delete an applicative account
    defineRoute(app, {
      method: 'delete',
      path: `${apiPrefix}/v1/users/:user/app-accounts/:uid`,
      params: AppAccountParams,
      query: AppAccountDeleteQuery,
      handler: async ({ req, res, query }) =>
        this.deleteAccount(req, res, query.revokeUnidentified === true),
    });

    this.logger.info(
      `AppAccounts API registered at ${apiPrefix}/v1/users/:user/app-accounts`
    );
  }

  /**
   * Resolve the principal user entry from the `:user` path param.
   *
   * `:user` is matched against the configured resolution attribute
   * (`app_accounts_user_attribute`, default the mail attribute). Mail is
   * globally unique; resolving by the LDAP `uid` instead is only safe when uid
   * is unique directory-wide: a `uid` repeated under different subtrees is
   * answered 409 when the caller reads several of its holders, and resolves
   * to the one it reads otherwise (see #88).
   *
   * On failure (no match, or an ambiguous one) this writes the HTTP error
   * response and returns null, so callers can simply `return` when it does.
   *
   * @param principal - The `:user` path param value
   * @param res - The Express response, used to emit error statuses
   * @param attributes - Optional attribute projection for the search
   * @returns The single matching LDAP entry, or null when none/ambiguous
   */
  private async resolvePrincipal(
    principal: string,
    req: Request,
    res: Response,
    attributes?: string[]
  ): Promise<SearchResult['searchEntries'][number] | null> {
    // As the server: found across branches, then answered only if the caller can read it (readableBy)
    const result = await this.server.ldap.system.search(
      {
        scope: 'sub',
        filter: `(${this.userAttr}=${escapeLdapFilter(principal)})`,
        paged: false,
        ...(attributes ? { attributes } : {}),
      },
      this.config.ldap_base || ''
    );

    // The applicative branch lives under ldap_base and its entries (the
    // principal account and the app accounts) carry the same mail, so exclude
    // them: only a real user entry can be the principal.
    let entries = ((result as SearchResult).searchEntries || []).filter(
      entry => !isDnInBranch(entry.dn, this.applicativeAccountBase)
    );

    // Found as the server, across branches: a user the caller cannot read
    // gets the answer a user that is not there gets. Counted among those it
    // can read only, or a duplicate would tell it the identity exists.
    const readable: typeof entries = [];
    for (const entry of entries)
      if (await this.server.ldap.readableBy(String(entry.dn), req))
        readable.push(entry);
    entries = readable;
    if (entries.length === 0) {
      res.status(404).json({ error: `User ${principal} not found` });
      return null;
    }

    if (entries.length > 1) {
      this.logger.error(
        `${this.name}: Ambiguous principal lookup for ${principal}: ${entries.length} entries share ${this.userAttr}`
      );
      res.status(409).json({
        error: `Multiple users share ${this.userAttr} ${principal}`,
      });
      return null;
    }

    return entries[0];
  }

  /**
   * List applicative accounts for a user
   */
  private async listAccounts(req: Request, res: Response): Promise<void> {
    const principal = req.params.user as string;

    try {
      const userEntry = await this.resolvePrincipal(principal, req, res, [
        this.mailAttr,
      ]);
      if (!userEntry) return;

      const mail = userEntry[this.mailAttr];
      if (!mail) {
        res
          .status(400)
          .json({ error: `User ${principal} has no mail attribute` });
        return;
      }

      const mailStr = Array.isArray(mail) ? String(mail[0]) : String(mail);

      // Search for applicative accounts with this mail
      // As the server: the user was checked readable; the applicative branch is the server's
      const accountsResult = await this.server.ldap.system.search(
        {
          scope: 'sub',
          filter: `(${this.mailAttr}=${escapeLdapFilter(mailStr)})`,
          paged: false,
          // createTimestamp is operational: returned only when asked for
          attributes: ['uid', 'description', 'createTimestamp'],
        },
        this.applicativeAccountBase
      );

      const accounts = (accountsResult as SearchResult).searchEntries || [];

      // Ownership is the (unique) mail match above; the only non-app entry
      // sharing it is the principal account (uid=mail), dropped here. Compare
      // case-insensitively, as LDAP uid/mail matching is.
      const appAccounts = accounts
        .filter(entry => {
          const uid = entry.uid;
          const uidStr = Array.isArray(uid) ? String(uid[0]) : String(uid);
          return uidStr.toLowerCase() !== mailStr.toLowerCase();
        })
        .map(entry => {
          const uid = entry.uid;
          const uidStr = Array.isArray(uid) ? String(uid[0]) : String(uid);
          const desc = entry.description;
          const firstDesc = Array.isArray(desc) ? desc[0] : desc;
          const descStr = firstDesc ? String(firstDesc) : undefined;
          const createdAt = entry.createTimestamp
            ? parseDirectoryDate(entry.createTimestamp)
            : null;

          return {
            uid: uidStr,
            ...(descStr ? { name: descStr } : {}),
            ...(createdAt ? { createdAt: createdAt.toISOString() } : {}),
          };
        })
        .sort((a, b) => a.uid.localeCompare(b.uid));

      res.json(appAccounts);
    } catch (error) {
      this.logger.error(
        `${this.name}: Failed to list accounts for ${principal}:`,
        error
      );
      res.status(500).json({ error: 'Internal server error' });
    }
  }

  /**
   * Create a new applicative account
   */
  private async createAccount(req: Request, res: Response): Promise<void> {
    const principal = req.params.user as string;

    try {
      const userEntry = await this.resolvePrincipal(principal, req, res);
      if (!userEntry) return;

      const mail = userEntry[this.mailAttr];
      if (!mail) {
        res
          .status(400)
          .json({ error: `User ${principal} has no mail attribute` });
        return;
      }

      const mailStr = Array.isArray(mail) ? String(mail[0]) : String(mail);

      await this.serialized(mailStr, () =>
        this.addAccount(req, res, userEntry, mailStr)
      );
    } catch (error) {
      if (answeredRefusal(error, res)) return;
      this.logger.error(
        `${this.name}: Failed to create account for ${principal}:`,
        error
      );
      res.status(500).json({ error: 'Internal server error' });
    }
  }

  /**
   * Create an app account and add its password to the principal account
   */
  private async addAccount(
    req: Request,
    res: Response,
    userEntry: SearchEntry,
    mailStr: string
  ): Promise<void> {
    const principal = req.params.user as string;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const { name } = req.body || {};

    // The app-account uid is prefixed from the (unique) `:user` value, not
    // from the entry's `uid`: the same `uid` may repeat across users, so a
    // uid-based prefix could collide in the shared applicative branch. The
    // value is sanitized into a uid-safe token; uniqueness is still enforced
    // globally below, so a lossy sanitization can never produce a clash.
    const prefix = this.appUidPrefix(principal);

    // Enforce the per-user limit, scoped by the unique principal mail.
    const existingAppAccounts = await this.appAccountsOf(mailStr);

    if (existingAppAccounts.length >= this.maxAppAccounts) {
      res.status(400).json({
        error: `Maximum number of accounts (${this.maxAppAccounts}) reached`,
      });
      return;
    }

    // Generate a uid that is unique across the whole applicative branch (not
    // just within this principal), so distinct principals can never collide.
    let newUid: string;
    let attempts = 0;
    do {
      newUid = `${prefix}_${this.generateAccountId()}`;
      attempts++;
      if (attempts > 100) {
        throw new Error(
          'Failed to generate unique account ID after 100 attempts'
        );
      }
    } while (await this.uidExists(newUid));

    const newPassword = this.generatePassword();

    // Build attributes for new applicative account
    const newAttrs: Record<string, string | string[]> = {
      objectClass: ['inetOrgPerson'],
      uid: newUid,
      // SECURITY NOTE: Password is passed in cleartext intentionally.
      // OpenLDAP's ppolicy overlay automatically hashes passwords before storage.
      // Pre-hashing would fail ppolicy validation (it expects cleartext input).
      userPassword: newPassword,
    };

    // Copy relevant attributes from user. Same allowlist as
    // appAccountsConsistency (`--applicative-account-attribute`) so the two
    // plugins build applicative entries the same way, minus the two this
    // method sets itself: `objectClass` is forced to inetOrgPerson above,
    // and `description` carries the caller-supplied label.
    const attrsToCopy = [
      ...new Set([
        ...this.settings.applicative_account_attribute,
        this.mailAttr,
      ]),
    ].filter(attr => attr !== 'objectClass' && attr !== 'description');
    for (const attr of attrsToCopy) {
      if (userEntry[attr]) {
        const value = userEntry[attr];
        // Convert Buffer to string if needed
        if (Array.isArray(value)) {
          newAttrs[attr] = value.map(v =>
            Buffer.isBuffer(v) ? v.toString() : String(v)
          );
        } else {
          newAttrs[attr] = Buffer.isBuffer(value)
            ? value.toString()
            : String(value);
        }
      }
    }

    // A fingerprint comes from this server only, never from the user's entry
    for (const [attr, value] of Object.entries(newAttrs)) {
      if (attr.toLowerCase() !== FINGERPRINT_ATTR.toLowerCase()) continue;
      const kept = [value].flat().filter(v => !isFingerprint(v));
      if (kept.length > 0) newAttrs[attr] = kept;
      else delete newAttrs[attr];
    }

    // Add description if provided
    if (name) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      newAttrs.description = name;
    }

    // Create applicative account. Judged first, as the caller: the add is
    // the write the caller must be allowed to make. Then written as the
    // server, so the copy is not a request the enterprise rules judge: the
    // mail is the user's, already checked when the user's entry was written.
    const applicativeDn = `uid=${escapeDnValue(newUid)},${this.applicativeAccountBase}`;
    await this.server.ldap.authorize('ldapaddrequest', [
      applicativeDn,
      newAttrs,
      req,
    ]);
    await this.server.ldap.system.add(applicativeDn, newAttrs);

    this.logger.info(
      `${this.name}: Created applicative account ${applicativeDn} for user ${principal}`
    );

    // Add password to principal account (uid=mail)
    // The principal account stores all app account passwords for single-point authentication
    const principalDn = this.principalDn(mailStr);
    const before = await this.principalPasswords(mailStr).catch(
      (error: unknown) => {
        this.logger.debug(
          `${this.name}: Failed to read ${principalDn} before adding a password: ${String(error)}`
        );
        return 'unreadable' as const;
      }
    );
    try {
      await this.server.ldap.modify(
        principalDn,
        {
          // SECURITY NOTE: Cleartext password is intentional - ppolicy hashes before storage
          add: { userPassword: newPassword },
        },
        req
      );
    } catch (error) {
      // Services authenticate against the principal account, so a password
      // that is missing there authenticates nowhere. Returning it anyway
      // would hand the caller a credential that silently never works: roll
      // the app account back and report the failure.
      this.logger.error(
        `${this.name}: Failed to add password to principal account ${principalDn}:`,
        error
      );
      await this.rollBack(applicativeDn);
      // The user's deletion took the principal account first
      if (
        extractLdapCode(error) === 32 &&
        !(await this.stillHolds(userEntry.dn, mailStr).catch(() => true))
      ) {
        res.status(404).json({ error: `User ${principal} not found` });
        return;
      }
      res.status(500).json({
        error: 'Failed to register the password on the principal account',
      });
      return;
    }

    const stored = await this.storedPassword(mailStr, before, newPassword);

    // Both may go while the account is being created: without the app account
    // nothing could revoke the password, and the deletion of the user may have
    // looked for its app accounts before this one was there.
    let accountThere: boolean;
    let userThere: boolean;
    try {
      accountThere = await this.recordFingerprint(applicativeDn, stored);
      userThere = await this.stillHolds(userEntry.dn, mailStr);
    } catch (error) {
      await this.rollBack(applicativeDn, mailStr, stored);
      throw error;
    }
    if (!accountThere || !userThere) {
      this.logger.warn(
        `${this.name}: ${userThere ? applicativeDn : `User ${userEntry.dn}`} went away while ${applicativeDn} was being created, rolling it back`
      );
      await this.rollBack(applicativeDn, mailStr, stored);
      if (userThere)
        res.status(500).json({
          error: 'The account was deleted while it was being created',
        });
      else res.status(404).json({ error: `User ${principal} not found` });
      return;
    }

    res.json({ uid: newUid, pwd: newPassword, mail: mailStr });
  }

  /**
   * Run a creation or a revocation once those already queued for the same mail
   * are done, whether they succeeded or not. Both read the accounts of the
   * mail, then write what they decided from them.
   *
   * @throws QueueTimeoutError when they have not ended in time. The work is
   *   then never run, and those queued after it still wait for them.
   */
  private async serialized<T>(
    mail: string,
    work: () => Promise<T>
  ): Promise<T> {
    const key = mail.toLowerCase();
    return new Promise<T>((resolve, reject) => {
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        reject(
          new QueueTimeoutError(
            'Another change of the app accounts of this user has not ended, try again later'
          )
        );
      }, this.queueWait);
      const tail = (this.queues.get(key) ?? Promise.resolve())
        .then(async () => {
          clearTimeout(timer);
          if (!expired) resolve(await work());
        })
        .catch(reject)
        .finally(() => {
          if (this.queues.get(key) === tail) this.queues.delete(key);
        });
      this.queues.set(key, tail);
    });
  }

  /** The DN of the principal account of a mail */
  private principalDn(mail: string): string {
    return `uid=${escapeDnValue(mail)},${this.applicativeAccountBase}`;
  }

  /**
   * The app accounts of a mail, the principal account (uid=mail) left out.
   */
  private async appAccountsOf(mail: string): Promise<AppAccount[]> {
    // As the server: every account counts, whoever may read them
    const result = (await this.server.ldap.system.search(
      {
        scope: 'sub',
        filter: `(${this.mailAttr}=${escapeLdapFilter(mail)})`,
        paged: false,
        attributes: ['uid', 'userPassword', FINGERPRINT_ATTR],
      },
      this.applicativeAccountBase
    )) as SearchResult;
    return (result.searchEntries || [])
      .filter(entry => !this.isPrincipalAccount(entry, mail))
      .map(entry => ({
        dn: entry.dn,
        passwords: valuesOf(entry, 'userPassword'),
        fingerprints: valuesOf(entry, FINGERPRINT_ATTR)
          .filter(isFingerprint)
          .map(value => value.toLowerCase()),
      }));
  }

  /** Whether an entry of the applicative branch is the principal of a mail. */
  private isPrincipalAccount(entry: SearchEntry, mail: string): boolean {
    return valuesOf(entry, 'uid')[0]?.toLowerCase() === mail.toLowerCase();
  }

  /**
   * Read the passwords a principal account holds.
   *
   * An empty answer is not believed as such: an ACL hiding the attribute, or
   * the entry, looks like its absence.
   */
  private async principalPasswords(mail: string): Promise<PrincipalPasswords> {
    // As the server: which passwords are there does not depend on the caller.
    // Not a base search, which the cache may answer with an older state.
    // It also returns what lies below the entry, which is not wanted.
    const principalDn = this.principalDn(mail);
    const read = async (filter: string): Promise<SearchEntry | undefined> =>
      (
        (await this.server.ldap.system.search(
          { scope: 'sub', filter, paged: false, attributes: ['userPassword'] },
          principalDn
        )) as SearchResult
      ).searchEntries?.find(
        ({ dn }) => normalizeDn(dn) === normalizeDn(principalDn)
      );
    try {
      const values = valuesOf(await read('(objectClass=*)'), 'userPassword');
      if (values.length > 0) return values;
      // Undefined, so unmatched, when an ACL hides the attribute
      return (await read('(!(userPassword=*))')) ? [] : 'unreadable';
    } catch (error) {
      if (extractLdapCode(error) !== 32) throw error;
      // The principal account goes with its user, not before
      return (await this.heldByUser(mail)) ? 'missing' : 'gone';
    }
  }

  /** Whether an entry outside the applicative branch holds a mail. */
  private async heldByUser(mail: string): Promise<boolean> {
    // As the server: across branches, and nothing found is answered
    const result = (await this.server.ldap.system.search(
      {
        scope: 'sub',
        filter: `(${this.mailAttr}=${escapeLdapFilter(mail)})`,
        paged: false,
        attributes: [this.mailAttr],
      },
      this.config.ldap_base || ''
    )) as SearchResult;
    return (result.searchEntries || []).some(
      entry => !isDnInBranch(entry.dn, this.applicativeAccountBase)
    );
  }

  /**
   * The password just added to a principal account, as the directory stored it.
   *
   * @param before what the account held before the add
   * @returns the stored value, undefined when it cannot be told
   */
  private async storedPassword(
    mail: string,
    before: PrincipalPasswords,
    password: string
  ): Promise<string | undefined> {
    try {
      const after = await this.principalPasswords(mail);
      if (!Array.isArray(after)) return undefined;
      const known = Array.isArray(before) ? before : undefined;
      const added = after.filter(value => !known?.includes(value));
      const own = added.filter(value => verifyLdapPassword(password, value));
      if (own.length === 1) return own[0];
      // A scheme that cannot be judged here: the only new value, when nothing
      // else changed meanwhile. One that can be judged is another server's.
      return known?.every(value => after.includes(value)) &&
        added.length === 1 &&
        !canVerifyLdapPassword(added[0])
        ? added[0]
        : undefined;
    } catch (error) {
      this.logger.warn(
        `${this.name}: Failed to read the passwords of ${this.principalDn(mail)}:`,
        error
      );
      return undefined;
    }
  }

  /**
   * Record on an app account which password of the principal is its own. The
   * directory salts each copy of a password, so theirs differ.
   *
   * Without it the account still works, and its revocation refuses to guess.
   *
   * @returns whether the app account is still there
   */
  private async recordFingerprint(
    applicativeDn: string,
    stored: string | undefined
  ): Promise<boolean> {
    let reason: unknown = new Error('its password there cannot be identified');
    if (stored !== undefined) {
      try {
        // As the server: its own bookkeeping, on the entry it has just created
        await this.server.ldap.system.modify(applicativeDn, {
          add: { [FINGERPRINT_ATTR]: fingerprintOf(stored) },
        });
        return true;
      } catch (error) {
        if (extractLdapCode(error) === 32) return false;
        reason = error;
      }
    }
    this.logger.warn(
      `${this.name}: Cannot record which password of the principal account is the one of ${applicativeDn}, its revocation may be refused as ambiguous:`,
      reason
    );
    return this.holds(applicativeDn, '(objectClass=*)');
  }

  /**
   * Whether a user is still at its DN, with its mail.
   */
  private async stillHolds(userDn: string, mail: string): Promise<boolean> {
    return this.holds(userDn, `(${this.mailAttr}=${escapeLdapFilter(mail)})`);
  }

  /** Whether an entry is there and matches a filter. */
  private async holds(dn: string, filter: string): Promise<boolean> {
    try {
      // As the server: the caller was checked before, and the state decides.
      // Not a base search, which the cache may answer with an older state.
      const result = (await this.server.ldap.system.search(
        { scope: 'sub', filter, paged: false, attributes: ['objectClass'] },
        dn
      )) as SearchResult;
      return (result.searchEntries || []).length > 0;
    } catch (error) {
      if (extractLdapCode(error) === 32) return false;
      throw error;
    }
  }

  /**
   * Undo a creation: what is already gone is not an error, and a failure is
   * logged, the caller of the API being told of the one that led here.
   *
   * @param mail the mail of the principal account, once given the password
   * @param stored the password as that account stores it, when known
   */
  private async rollBack(
    applicativeDn: string,
    mail?: string,
    stored?: string
  ): Promise<void> {
    // As the server: it created the entry, so it must be able to remove it
    // whatever the caller's rights.
    const system = this.server.ldap.system;
    if (mail !== undefined) {
      const principalDn = this.principalDn(mail);
      let failure: unknown;
      try {
        if (stored !== undefined)
          await system.modify(principalDn, {
            delete: { userPassword: [stored] },
          });
        else if (!(await this.withoutPasswords(mail)))
          failure = new Error('it cannot be told from the others');
      } catch (error) {
        // The entry was there to be given the password: not found by a write
        // now, it was deleted since, as its user's deletion does
        const gone =
          stored !== undefined &&
          (extractLdapCode(error) === 32 ||
            (await this.alreadyGone(error, mail, [stored]).catch(() => false)));
        if (!gone) failure = error;
      }
      if (failure !== undefined)
        this.logger.error(
          `${this.name}: The password of ${applicativeDn}, whose creation is rolled back, may be left on ${principalDn}. ` +
            "It was given to nobody, but no request can revoke it: to remove it, delete every userPassword of that entry and create the user's app accounts again:",
          failure
        );
    }
    try {
      await system.delete(applicativeDn);
    } catch (error) {
      if (extractLdapCode(error) !== 32)
        this.logger.error(
          `${this.name}: Failed to roll back applicative account ${applicativeDn}:`,
          error
        );
    }
  }

  /**
   * Whether a principal account holds none of some passwords, or none at all.
   * One that cannot be read may hold them.
   */
  private async withoutPasswords(
    mail: string,
    passwords?: string[]
  ): Promise<boolean> {
    const left = await this.principalPasswords(mail);
    if (!Array.isArray(left)) return left === 'gone';
    return !left.some(value => passwords?.includes(value) ?? true);
  }

  /**
   * Whether the removal of passwords failed because they were gone. No such
   * value, or no such entry, says a concurrent revocation or deletion: believed
   * only once the passwords are seen to be gone.
   */
  private async alreadyGone(
    error: unknown,
    mail: string,
    passwords: string[]
  ): Promise<boolean> {
    return (
      [16, 32].includes(extractLdapCode(error) ?? 0) &&
      (await this.withoutPasswords(mail, passwords))
    );
  }

  /**
   * Derive a uid-safe prefix for app-account uids from the (unique) `:user`
   * value. Characters awkward in a uid/RDN (e.g. `@` and `.` in a mail) are
   * replaced with `_`. Sanitization may be lossy, but app-account uids are made
   * unique across the whole branch at creation time, so this never collides.
   */
  private appUidPrefix(principal: string): string {
    return principal.replace(/[^A-Za-z0-9_-]/g, '_');
  }

  /**
   * Whether a uid already exists anywhere under the applicative branch.
   */
  private async uidExists(uid: string): Promise<boolean> {
    // As the server: a uid is taken or not whoever may read the entry holding it
    const result = await this.server.ldap.system.search(
      {
        scope: 'sub',
        filter: `(uid=${escapeLdapFilter(uid)})`,
        paged: false,
        attributes: ['uid'],
      },
      this.applicativeAccountBase
    );
    return ((result as SearchResult).searchEntries || []).length > 0;
  }

  /**
   * Delete an applicative account
   */
  private async deleteAccount(
    req: Request,
    res: Response,
    revokeUnidentified: boolean
  ): Promise<void> {
    const principal = req.params.user as string;
    const uid = req.params.uid as string;

    try {
      // Judged before the account is looked for, as the server, where every
      // account is created: whether it is there is not for a caller who may
      // not delete it
      await this.server.ldap.authorize('ldapdeleterequest', [
        `uid=${escapeDnValue(uid)},${this.applicativeAccountBase}`,
        req,
      ]);
      // Search for the applicative account.
      // As the server: the delete was judged first (authorize), this only shapes the answer
      const accountResult = await this.server.ldap.system.search(
        {
          scope: 'sub',
          filter: `(uid=${escapeLdapFilter(uid)})`,
          paged: false,
          attributes: ['uid', this.mailAttr],
        },
        this.applicativeAccountBase
      );

      const accountEntry = (accountResult as SearchResult).searchEntries?.[0];
      if (!accountEntry) {
        this.logger.warn(
          `${this.name}: Account ${uid} already deleted or not found`
        );
        // Return success even if not found (idempotent)
        res.json({ uid });
        return;
      }

      // Get mail from account to find principal account
      const mail = accountEntry[this.mailAttr];
      const mailStr = mail
        ? Array.isArray(mail)
          ? String(mail[0])
          : String(mail)
        : null;

      // Ownership: the account's mail must match the principal's mail (the
      // unique owner key — the uid prefix is not, as the same short uid may
      // repeat under different subtrees). When `:user` is itself the mail we
      // compare directly; otherwise we resolve `:user` to the principal entry
      // and read its mail.
      let principalMail = principal;
      if (this.userAttr !== this.mailAttr) {
        const principalEntry = await this.resolvePrincipal(
          principal,
          req,
          res,
          [this.mailAttr]
        );
        if (!principalEntry) return;
        const pm = principalEntry[this.mailAttr];
        const pmStr = pm
          ? Array.isArray(pm)
            ? String(pm[0])
            : String(pm)
          : null;
        if (!pmStr) {
          res
            .status(400)
            .json({ error: `User ${principal} has no mail attribute` });
          return;
        }
        principalMail = pmStr;
      }

      // The principal account itself is no app account
      if (
        !mailStr ||
        mailStr.toLowerCase() !== principalMail.toLowerCase() ||
        this.isPrincipalAccount(accountEntry, mailStr)
      ) {
        res.status(403).json({
          error: `Account ${uid} does not belong to user ${principal}`,
        });
        return;
      }

      await this.serialized(mailStr, () =>
        this.revokeAccount(
          req,
          res,
          accountEntry.dn,
          mailStr,
          revokeUnidentified
        )
      );
    } catch (error) {
      if (answeredRefusal(error, res)) return;
      this.logger.error(
        `${this.name}: Failed to delete account ${uid} for ${principal}:`,
        error
      );
      res.status(500).json({ error: 'Internal server error' });
    }
  }

  /**
   * Remove an app account's password from the principal account, then the app
   * account. Whenever the password may still be there, the app account is
   * kept: deleting it would strand a working credential on the principal with
   * nothing left pointing at it.
   */
  private async revokeAccount(
    req: Request,
    res: Response,
    applicativeDn: string,
    mail: string,
    revokeUnidentified: boolean
  ): Promise<void> {
    const uid = req.params.uid as string;
    const principalDn = this.principalDn(mail);

    // The principal first: an account is created before its password is added
    // there, so the account of every password read is in the list read next.
    const principal = await this.principalPasswords(mail);
    const accounts = await this.appAccountsOf(mail);
    const account = accounts.find(({ dn }) => dn === applicativeDn);
    if (!account) {
      this.logger.warn(`${this.name}: Account ${uid} already deleted`);
      res.json({ uid });
      return;
    }

    if (principal === 'missing') {
      this.logger.error(
        `${this.name}: ${principalDn} is not found though a user holds ${mail}, refusing to delete ${uid}: ` +
          'check that the ACLs of the directory show it to the bind DN, or run sync-app-accounts (--dry-run first) if it is really missing'
      );
      res.status(500).json({
        error: `Cannot revoke account ${uid}: its principal account is not found`,
      });
      return;
    }

    // An unreadable `userPassword` is indistinguishable from an absent one (a
    // bind DN lacking read access on it looks the same), so refuse instead of
    // reporting a revocation that did not happen.
    if (account.passwords.length === 0 || principal === 'unreadable') {
      const [holder, whose] =
        principal === 'unreadable'
          ? [principalDn, 'the passwords of its principal account are']
          : [applicativeDn, 'its password is'];
      this.logger.error(
        `${this.name}: ${holder} has no readable userPassword, refusing to delete ${uid}: ` +
          'the bind DN needs read access on userPassword in the applicative branch'
      );
      res.status(500).json({
        error: `Cannot revoke account ${uid}: ${whose} not readable`,
      });
      return;
    }

    let revoked: string[] = [];
    if (principal !== 'gone') {
      revoked = principal.filter(stored => claims(account, stored));
      let ambiguous = false;
      // An unsalted password is the same on both: absent, it was revoked
      if (
        revoked.length === 0 &&
        account.passwords.some(value => !UNSALTED.test(value))
      ) {
        const unclaimed = principal.filter(
          stored => !accounts.some(other => claims(other, stored))
        );
        // Each is taken to explain one unclaimed password. One whose password
        // is already gone explains none: it can hide that of this account.
        const unmatched = accounts.filter(
          other =>
            other !== account &&
            !principal.some(stored => claims(other, stored))
        ).length;
        if (account.fingerprints.length === 0) {
          // Its password is among those no account claims, or already revoked
          ambiguous =
            unclaimed.length > 1 || (unclaimed.length === 1 && unmatched > 0);
          revoked = unclaimed;
        } else {
          // Already revoked, unless its password was stored again under
          // another salt: more are left than the other accounts explain
          ambiguous = unclaimed.length > unmatched;
          if (ambiguous || revokeUnidentified) revoked = unclaimed;
        }
      }

      // Judged before anything is said of the principal's passwords: a caller
      // who may not change it is refused, whatever it holds
      await this.server.ldap.authorize('ldapmodifyrequest', [
        principalDn,
        {
          delete: {
            // Nothing to remove: the account's own value stands for it, as no
            // value at all would ask for the whole attribute
            userPassword: revoked.length > 0 ? revoked : account.passwords,
          },
        },
        0,
        req,
      ]);

      if (ambiguous && !revokeUnidentified) {
        res.status(409).json({
          error:
            `Cannot tell which password of the principal account is the one of ${uid}: ` +
            'the account records none, or none matches what it records, and some match no account. ' +
            'Nothing was changed. Repeat with revokeUnidentified=true to remove every password ' +
            'no account can be matched with: other devices using one will need a new account',
        });
        return;
      }
      if (
        revokeUnidentified &&
        revoked.some(stored => !claims(account, stored))
      )
        this.logger.warn(
          `${this.name}: Revoking ${uid}: removing ${revoked.length} unidentified password(s) from ${principalDn}, as asked`
        );
    }

    if (revoked.length === 0) {
      // An earlier attempt may have revoked it, then failed to delete the app
      // account: failing here would make the retry loop forever.
      this.logger.warn(
        `${this.name}: No password left on principal account ${principalDn} matches what ${uid} records, resuming deletion`
      );
    } else if (!(await this.removePasswords(req, res, uid, mail, revoked))) {
      return;
    }

    try {
      await this.server.ldap.delete(applicativeDn, req);
    } catch (error) {
      // Deleted meanwhile, its password being gone: what was asked
      if (extractLdapCode(error) !== 32) throw error;
    }

    this.logger.info(
      `${this.name}: Deleted applicative account ${applicativeDn}`
    );

    res.json({ uid });
  }

  /**
   * Remove passwords from the principal account, as the caller. On failure
   * this writes the HTTP error response.
   *
   * @returns whether the passwords are gone
   */
  private async removePasswords(
    req: Request,
    res: Response,
    uid: string,
    mail: string,
    passwords: string[]
  ): Promise<boolean> {
    const principalDn = this.principalDn(mail);
    try {
      await this.server.ldap.modify(
        principalDn,
        { delete: { userPassword: passwords } },
        req
      );
      return true;
    } catch (error) {
      if (
        isAuthzRefusal(error) ||
        (error instanceof HttpError && error.statusCode === 403)
      ) {
        // A caller who may delete the account but not change the principal
        answeredRefusal(error, res);
        return false;
      }
      if (await this.alreadyGone(error, mail, passwords)) return true;
      this.logger.error(
        `${this.name}: Failed to delete password from principal account ${principalDn}:`,
        error
      );
      res.status(500).json({
        error: `Failed to revoke the password of account ${uid}`,
      });
      return false;
    }
  }

  /**
   * Generate a cryptographically secure random account ID
   * Format: c + 8 random digits
   */
  private generateAccountId(): string {
    // Use crypto.randomInt for cryptographically secure random number generation
    const digits = randomInt(0, 100000000).toString().padStart(8, '0');
    return `c${digits}`;
  }

  /**
   * Generate a cryptographically secure random password
   * Format: 6 blocks of 4 characters separated by "-"
   * Example: AbC3@-2xYz!-9pQr@-St4v!-mN8#-pQ5$
   * Length: 29 characters (6*4 + 5 dashes)
   * Ensures: uppercase, lowercase, digit, special char in each block
   *
   * Note: Password is passed in cleartext to LDAP. OpenLDAP automatically hashes it
   * via ppolicy overlay before storage. This is the correct approach - attempting to
   * pre-hash would fail ppolicy validation.
   */
  private generatePassword(): string {
    const upper = 'ABCDEFGHJKMNPQRSTUVWXYZ';
    const lower = 'abcdefghjkmnpqrstuvwxyz';
    const digits = '23456789';
    const special = '@!#$%';

    const blocks: string[] = [];
    for (let i = 0; i < 6; i++) {
      // Ensure each block has at least one uppercase, lowercase, digit, special
      // Use crypto.randomInt for cryptographically secure random selection
      const upIdx = randomInt(0, upper.length);
      const lowIdx = randomInt(0, lower.length);
      const digIdx = randomInt(0, digits.length);
      const specIdx = randomInt(0, special.length);

      const chars = [
        upper[upIdx],
        lower[lowIdx],
        digits[digIdx],
        special[specIdx],
      ];

      // Shuffle the characters in this block using Fisher-Yates with crypto.randomInt
      for (let j = chars.length - 1; j > 0; j--) {
        const k = randomInt(0, j + 1);
        [chars[j], chars[k]] = [chars[k], chars[j]];
      }

      blocks.push(chars.join(''));
    }

    return blocks.join('-');
  }

  /**
   * Expose configuration for configApi
   */
  getConfigApiData(): Record<string, unknown> {
    const apiPrefix = this.config.api_prefix || '/api';

    return {
      enabled: true,
      base: this.applicativeAccountBase,
      maxAccounts: this.maxAppAccounts,
      mailAttribute: this.mailAttr,
      endpoints: {
        list: `${apiPrefix}/v1/users/:user/app-accounts`,
        create: `${apiPrefix}/v1/users/:user/app-accounts`,
        delete: `${apiPrefix}/v1/users/:user/app-accounts/:uid`,
      },
    };
  }
}
