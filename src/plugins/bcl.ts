/**
 * @module plugins/bcl
 *
 * Back-Channel Logout: what a provider tells us is dead, and what we do with
 * it on the next request.
 *
 * Nothing here stores a session. `core/auth/openidconnect` keeps that in its
 * cookie; a logout token only leaves a **tombstone** saying that one `sid`, or
 * every session of one `sub`, is dead, and each request asks whether such a
 * mark exists. Recording only what is dead is what keeps the sessions
 * stateless and the storage small.
 *
 * Where the marks live is `core/storage`'s business, not this plugin's. What
 * stays here is the policy: which keys a token kills, how long a mark is kept,
 * and how a "log out everywhere" tells a session that predates it from one a
 * later login created.
 *
 * @group Plugins
 */
import DmPlugin from '../abstract/plugin.js';
import type { DM } from '../bin/index.js';
import type { OidcLogoutToken, OidcSessionClaims } from '../hooks.js';
import type Store from '../lib/storage/store.js';
import type { StoredRecord } from '../lib/storage/store.js';

import type Storage from './storage.js';
import { bclOptions } from './bcl.options.js';

/** One namespace, so nothing else in the store can answer for a logout. */
const NAMESPACE = 'bcl';

export default class Bcl extends DmPlugin {
  static optionDefinitions = bclOptions;

  name = 'bcl';
  dependencies = { storage: 'core/storage' };
  private storage?: Storage;
  /** How long a tombstone is kept, in milliseconds. */
  private retention: number;
  /** When this process built the plugin, in epoch seconds. */
  private readonly processStart: number;

  constructor(server: DM) {
    super(server);
    this.processStart = Math.floor(Date.now() / 1000);
    this.retention = this.options(bclOptions).bcl_retention * 1000;
  }

  /**
   * Say that a session was refused because of a mark. The kind and the issuer
   * only: the `sub` and `sid` identify a person and a session, and the
   * mark's key already holds them where an operator can look.
   */
  private refused(
    kind: string,
    claims: OidcSessionClaims,
    legacy: boolean
  ): void {
    this.logger.info(
      `${this.name}: session refused by a ${kind} logout mark (iss=${claims.iss}${legacy ? ', legacy mark' : ''})`
    );
  }

  /**
   * Take hold of the store.
   *
   * Deliberately not the constructor. A plugin is built before
   * `registerPlugin` reads its `dependencies` and loads what they name, so a
   * constructor asking for the store answers for the order of two `--plugin`
   * arguments rather than for the configuration: `core/bcl` listed first
   * would be refused for a storage that is right there, and the declaration
   * above — the thing meant to make order irrelevant — would have loaded it
   * a moment later. `api()` runs after that loop, which is where
   * `requirePlugin`'s own promise starts holding.
   */
  api(): void {
    const storage = this.requirePlugin<Storage>('storage');
    if (!storage) {
      // `requirePlugin` warns and answers null, which is right for a feature
      // that can be skipped. This one cannot: skipping it means every
      // session survives the logout that closed it, silently. A refusal to
      // start is the honest failure.
      throw new Error(
        'bcl: needs core/storage loaded, and --storage-backend set. Without ' +
          'somewhere to keep what a logout killed, every session would ' +
          'outlive the logout that closed it and nothing would say so.'
      );
    }
    this.storage = storage;
  }

  /**
   * The store, once `api()` has taken hold of it.
   *
   * `registerPlugin` calls `api()` before it subscribes anything, so a hook
   * running without one means a plugin built by hand and never registered —
   * a test, in practice. Saying so beats reading `undefined` as "nothing is
   * recorded", which is the fail-open this plugin exists to prevent.
   */
  private get store(): Store {
    if (!this.storage)
      throw new Error(
        'bcl: the store was asked for before api() took hold of it. A ' +
          'plugin built outside registerPlugin has to call api() as it does.'
      );
    return this.storage.store;
  }

  /**
   * The keys a token kills, each with what naming it stands for.
   *
   * A provider sends `sid`, or `sub`, or both: `sid` ends one session, `sub`
   * ends every session of that person. `/logout` sends `session`, the id
   * this server gave the one session it ends. Only `sub` is weighed against
   * a session's age; `sid` and `session` name one session and end it outright.
   */
  private static keys(
    claims: OidcSessionClaims
  ): { kind: 'sid' | 'sub' | 'session'; key: string }[] {
    const out: { kind: 'sid' | 'sub' | 'session'; key: string }[] = [];
    if (claims.sid)
      out.push({ kind: 'sid', key: `${claims.iss}|sid|${claims.sid}` });
    if (claims.sub)
      out.push({ kind: 'sub', key: `${claims.iss}|sub|${claims.sub}` });
    if (claims.session)
      out.push({
        kind: 'session',
        key: `${claims.iss}|session|${claims.session}`,
      });
    return out;
  }

  /**
   * When a logout happened, in epoch seconds: the logout token's own `iat`,
   * or now for a token that carries none. A `sub` mark keeps this so that a
   * session issued before it is ended and one issued after it is not.
   */
  private static logoutTime(token: OidcLogoutToken): number {
    return token.iat ?? Math.floor(Date.now() / 1000);
  }

  /**
   * The `sub` mark to keep once a logout issued at `since` is known: the
   * later logout and the later deadline, whatever order the tokens come in.
   *
   * A legacy mark (see `oidcsessionvalid`) says only that its logout is past:
   * it is dated now, so no session it ended comes back. A mark nothing can be
   * read from ends every session, and keeps doing so.
   */
  private static laterMark(
    kept: StoredRecord | null,
    since: number,
    deadline: number
  ): StoredRecord {
    if (!kept) return { value: String(since), deadline };
    const logout =
      kept.value === '1' ? Math.floor(Date.now() / 1000) : Number(kept.value);
    return {
      value: Number.isFinite(logout)
        ? String(Math.max(logout, since))
        : kept.value,
      deadline: Math.max(kept.deadline, deadline),
    };
  }

  hooks = {
    oidclogouttoken: async (token: OidcLogoutToken): Promise<void> => {
      const keys = Bcl.keys(token);
      if (keys.length === 0) {
        // The specification requires one of the two, and the library refuses
        // a token without them, so this is a provider doing something odd.
        this.logger.warn(`${this.name}: a logout token carried no sid nor sub`);
        return;
      }
      const deadline = Date.now() + this.retention;
      // The mark records when the logout happened, so a `sub` mark can tell a
      // session that predates it from one that a later login created. A `sid`
      // or `session` mark names one session and ignores the value.
      //
      // Failures are not swallowed: `openidconnect` turns them into the 400
      // that makes a provider retry, rather than a 204 about a logout
      // nothing kept.
      const since = Bcl.logoutTime(token);
      await Promise.all(
        keys.map(({ kind, key }) =>
          kind === 'sub'
            ? this.store.update(NAMESPACE, key, kept =>
                Bcl.laterMark(kept, since, deadline)
              )
            : this.store.set(NAMESPACE, key, String(since), deadline)
        )
      );
    },

    oidcsessionvalid: async ([claims, valid]: [
      OidcSessionClaims,
      boolean,
    ]): Promise<[OidcSessionClaims, boolean]> => {
      // A verdict already given stands: a refusal is never turned back into
      // an acceptance by a later subscriber.
      if (!valid) return [claims, valid];
      for (const { kind, key } of Bcl.keys(claims)) {
        // The store answers null for a mark past its deadline, whatever its
        // sweeper has done — so a sweeper running late never keeps out
        // someone who has since logged in again.
        let found: StoredRecord | null;
        try {
          found = await this.store.getRecord(NAMESPACE, key);
        } catch (err) {
          // A read that could not be answered is no proof the session is
          // alive: refuse it, the fail-closed this plugin exists for.
          this.logger.warn(
            `${this.name}: cannot check a logout mark, the session is refused: ${String(err)}`
          );
          return [claims, false];
        }
        if (found === null) continue;
        const { value: mark, deadline } = found;
        if (kind !== 'sub') {
          this.refused(kind, claims, false);
          return [claims, false];
        }
        // A `sub` mark ends every session of that person that existed when
        // the logout was issued. A session issued at or after it survives, so
        // a later login stands; one issued before it, or one that carries no
        // issued-at to compare, is ended.
        //
        // A `sub` mark a release before 2.9.0 wrote holds the constant
        // `'1'` rather than a time. Refusing every session of that person
        // until it expires would also refuse the ones a fresh login created
        // after the upgrade — a redirect loop with the provider — so it is
        // read as a logout at an estimated time, and weighed like a dated
        // mark: only the sessions that predate it are ended.
        //
        // The estimate errs late, so it lets no older session through as
        // long as the retention was not raised since the write: the later of
        // the mark's deadline minus the retention (a mark an old instance
        // wrote during a rolling upgrade) and this process's start (a
        // pre-2.9.0 mark predates it). A raised retention moves the first
        // before the write, which the second covers only when the mark
        // predates this process. A restart therefore re-dates
        // the logout, for at most `--bcl-retention` after the upgrade, as
        // '1' marks are only written by older releases. An estimate in the
        // future (a retention lowered since) is ignored: it would refuse
        // every fresh login until then.
        const legacy = mark === '1';
        const nowSeconds = Math.floor(Date.now() / 1000);
        const estimate = Math.floor((deadline - this.retention) / 1000);
        const since = legacy
          ? Math.max(
              estimate <= nowSeconds ? estimate : -Infinity,
              this.processStart
            )
          : Number(mark);
        if (
          !Number.isFinite(since) ||
          claims.iat === undefined ||
          claims.iat < since
        ) {
          this.refused(kind, claims, legacy);
          return [claims, false];
        }
      }
      return [claims, true];
    },
  };
}
