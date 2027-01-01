/**
 * @module plugins/auth/llng
 * @group Plugins
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * Lemonldap::NG authentication plugin
 * This plugin enables authentication and authorization using Lemonldap::NG.
 */
import type { Express, Response } from 'express';

import AuthBase, { DmRequest } from '../../lib/auth/base.js';
import { baseAndTrustedOrigins } from '../../lib/auth/crossSite.js';
import type { Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';

import { llngOptions } from './auth.options.js';

/**
 * The part of `lemonldap-ng-handler` this plugin uses. The ambient
 * declaration in src/types/lemonldap-ng-handler.d.ts gives the module the
 * same shape for the build; this interface is what the published declaration
 * names, so a consumer without the package still sees it.
 */
interface LlngHandler {
  init(args: {
    configStorage?: { confFile?: string; [key: string]: unknown };
    type?: string;
  }): Promise<unknown>;
  run(req: DmRequest, res: Response, next: () => void): void;
}

/**
 * `lemonldap-ng-handler` keeps its state at the module level — `init()`
 * writes it, `run()` reads it, and both live in the package, not in any
 * object this plugin holds. `import()` caches the module, so every instance
 * of this plugin that goes through the real `loadHandler()` gets back the
 * very same object. Two instances of this plugin are a supported way to load
 * the same plugin twice, each under its own name and its own `llng_ini`
 * override (`--plugin 'core/auth/llng:llng2:{"llng_ini":"…"}'`, see
 * `DM.registerPlugin`); for this one plugin that pattern cannot work, because
 * the second `init()` would silently overwrite what the first one set, and
 * `authMethod` on either instance would then read whichever configuration
 * was initialized last. Track, per handler object, what it was initialized
 * from, and refuse a second, different one instead of leaving that silent.
 * Keyed on the handler rather than kept as a single module-level value so
 * that tests, which each hand `loadHandler()` a fresh fake object, do not
 * collide with one another.
 */
const initializedFrom = new WeakMap<LlngHandler, string>();

/** A location key, compiled by the handler */
interface LocationKey {
  source: string;
  test(uri: string): boolean;
}

/**
 * The part of the handler `init()` resolves to that this plugin reads: the
 * location rules of each virtual host, compiled, and the virtual host of a
 * request. The package does not declare it; `unfoldableKeys` and
 * `ruleAmbiguity` refuse to guess when it is not there.
 */
interface LlngInstance {
  tsv?: { locationRegexp?: Record<string, LocationKey[]> };
  resolveAlias?(req: DmRequest): string;
}

/**
 * Percent-decode part of a path as `lemonldap-ng-handler` does before matching
 * its location rules: until nothing changes, five times at most, and byte by
 * byte what is not valid UTF-8.
 *
 * @param text the text, as sent
 */
function handlerDecoded(text: string): string {
  for (let pass = 0; pass < 5; pass++) {
    const decoded = text.replace(/(?:%[0-9a-f]{2})+/gi, run => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run.replace(/%(..)/g, (_, hex: string) =>
          String.fromCharCode(parseInt(hex, 16))
        );
      }
    });
    if (decoded === text) break;
    text = decoded;
  }
  return text;
}

/**
 * The URI the handler matches the location rules against, followed, when the
 * path holds an encoded slash, by the same one with each encoded slash read as
 * an ordinary character of its segment, which is how Express routes it.
 * Undefined when the request holds neither a query nor an encoded slash: the
 * rules then have nothing to read differently.
 *
 * The first follows `canonicalUri()` of `lemonldap-ng-handler`: an empty path
 * is `/`, repeated slashes are one, a decoded `?` stays encoded, the query is left as sent.
 * U+FFFD stands for the ordinary character: `[^/]` and `[^?]` match it, a class
 * listing what it accepts (`[\w-]`) does not, as for any unlisted character.
 *
 * @param url the request target given to the handler
 */
function handlerReadings(url: string): string[] | undefined {
  const target = url
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?]*\/?/i, '/')
    .replace(/^(?=\?|$)/, '/');
  const query = target.indexOf('?');
  const path = query === -1 ? target : target.slice(0, query);
  // The handler decodes absolute paths only
  if (!path.startsWith('/')) return query === -1 ? undefined : [target];
  const segments = path.split('/').map(handlerDecoded);
  const slash = segments.some(segment => segment.includes('/'));
  if (!slash && query === -1) return undefined;
  const uri = (parts: string[]): string =>
    parts.join('/').replace(/\/+/g, '/').replace(/\?/g, '%3F') +
    (query === -1 ? '' : target.slice(query));
  if (!slash) return [uri(segments)];
  return [
    uri(segments),
    uri(segments.map(segment => segment.replace(/\//g, '\uFFFD'))),
  ];
}

/**
 * The index of the location rule the handler applies to a URI, or -1 for
 * `default`: the first key matching the URI with its query, or without it.
 *
 * @param keys the location keys of the virtual host, in order
 * @param uri the URI, in the form the handler matches
 */
function appliedRule(keys: LocationKey[], uri: string): number {
  const path = uri.split('?', 1)[0];
  return keys.findIndex(key => key.test(uri) || key.test(path));
}

/**
 * Characters a wildcard matches as well as a `?`: one no class lists, a letter
 * and a digit, and the two neighbours of `?`, which any range holding it has.
 * A sample: a class that lists `?` itself and none of these (`[?;]`) is taken
 * as written to test the query.
 */
const ORDINARY = ['\uFFFD', 'a', '0', '>', '@'];

/** How many parameters of a query `testsQuery` reads, which bounds its cost */
const MAX_PARAMETERS = 32;

/**
 * Whether a location key tests the query on purpose: it matches the path
 * followed by a `?` and part of the query, and no longer does once an ordinary
 * character replaces that `?`. Were it matched by a wildcard (`[^/]+`, `.+`),
 * which takes the query for the end of the path, the key would still match.
 *
 * The query is tried as sent, then without its own `?`, which the key could
 * have matched instead of the separator, from each of its parameters on, for
 * a key such as `[?&]name=`. A key accepted that way is one the same path
 * gets with a query it was written for.
 *
 * @param key the location key
 * @param uri the URI, in the form the handler matches, holding a query
 */
function testsQuery(key: LocationKey, uri: string): boolean {
  const separator = uri.indexOf('?');
  const path = uri.slice(0, separator);
  const query = uri.slice(separator + 1);
  const onPurpose = (text: string): boolean =>
    key.test(`${path}?${text}`) &&
    !ORDINARY.some(character => key.test(path + character + text));
  if (onPurpose(query)) return true;
  let rest = query.replace(/\?/g, '\uFFFD');
  for (let count = 0; count < MAX_PARAMETERS; count++) {
    if (onPurpose(rest)) return true;
    const next = rest.indexOf('&');
    if (next === -1) return false;
    rest = rest.slice(next + 1);
  }
  return false;
}

/**
 * What an escape stands for: the character it encodes, `capital` for a
 * property only capitals have, or undefined for a class or an assertion.
 *
 * @param escape the escape, backslash included, as RE2 accepts it
 */
function escaped(escape: string): string | undefined {
  const hex = /^\\x(?:\{([0-9a-f]{1,6})\}|([0-9a-f]{2}))$/i.exec(escape);
  if (hex)
    return String.fromCodePoint(
      Math.min(parseInt(hex[1] ?? hex[2], 16), 0x10ffff)
    );
  if (/^\\[0-7]{1,3}$/.test(escape))
    return String.fromCharCode(parseInt(escape.slice(1), 8));
  if (
    /^\\p\{(?:Lu|Lt|Upper|Uppercase|Uppercase_Letter|Titlecase_Letter)\}$/.test(
      escape
    )
  )
    return 'capital';
  if (/^\\[^a-zA-Z0-9]$/.test(escape)) return escape[1];
  return undefined;
}

/** An escape at the start of `rest`, `\Q…\E` included */
const ESCAPE =
  /^\\(?:x\{[0-9a-fA-F]{1,6}\}|x[0-9a-fA-F]{2}|[0-7]{1,3}|[pP]\{[^}]*\}|Q[^]*?(?:\\E|$)|[^])/;

const isCapital = (c: string | undefined): boolean =>
  c === 'capital' || (c !== undefined && /^[\p{Lu}\p{Lt}]$/u.test(c));

/** Whether every character from `first` to `last` is a capital */
function capitalsOnly(first: string, last: string): boolean {
  const from = first.codePointAt(0);
  const to = last.codePointAt(0);
  if (from === undefined || to === undefined || to - from > 0xffff)
    return false;
  for (let code = from; code <= to; code++)
    if (!isCapital(String.fromCodePoint(code))) return false;
  return true;
}

/**
 * The first capital letter a compiled location key requires outside a part
 * that ignores case, or undefined when it has none.
 *
 * It errs on the side of refusing: an optional capital (`U?`), an
 * alternative (`(U|u)`) or a class of capitals only (`[A-Z]`) count, while
 * `[Uu]`, `(?i)`, `(?i:…)` and escapes that do not encode a capital do not.
 * The hexadecimal digits of a `%XX` do not either: such a key is refused
 * for its encoding (see `encodedCharacter`), not for its digits.
 *
 * @param source the key as RE2 compiled it
 */
function requiredCapital(source: string): string | undefined {
  const ignoring = [false];
  for (let i = 0; i < source.length; i++) {
    const folded = ignoring[ignoring.length - 1];
    const rest = source.slice(i);
    if (rest[0] === '(') {
      const flags = /^\(\?([imsU]*)(?:-([imsU]*))?([:)])/.exec(rest);
      let inner = folded;
      if (flags) {
        if (flags[1].includes('i')) inner = true;
        if (flags[2]?.includes('i')) inner = false;
        i += flags[0].length - 1;
        if (flags[3] === ')') {
          ignoring[ignoring.length - 1] = inner;
          continue;
        }
      } else {
        i += (/^\(\?P?<[^>]*>/.exec(rest)?.[0].length ?? 1) - 1;
      }
      ignoring.push(inner);
      continue;
    }
    if (rest[0] === ')') {
      if (ignoring.length > 1) ignoring.pop();
      continue;
    }
    if (rest[0] === '[') {
      const negated = rest[1] === '^';
      let j = negated ? 2 : 1;
      let onlyCapitals = true;
      let first = true;
      while (j < rest.length && (rest[j] !== ']' || first)) {
        first = false;
        let member: string | undefined;
        const posix = /^\[:(\^?)([a-z]+):\]/.exec(rest.slice(j));
        const escape = rest[j] === '\\' ? ESCAPE.exec(rest.slice(j)) : null;
        if (posix) {
          member = posix[1] === '' && posix[2] === 'upper' ? 'capital' : '';
          j += posix[0].length;
        } else if (escape) {
          member = escaped(escape[0]) ?? '';
          j += escape[0].length;
        } else {
          member = rest[j];
          j++;
        }
        if (rest[j] === '-' && rest[j + 1] !== ']' && j + 1 < rest.length) {
          const end =
            rest[j + 1] === '\\' ? ESCAPE.exec(rest.slice(j + 1)) : null;
          const last = end ? (escaped(end[0]) ?? '') : rest[j + 1];
          j += end ? end[0].length + 1 : 2;
          if (!capitalsOnly(member, last)) onlyCapitals = false;
          continue;
        }
        if (!isCapital(member)) onlyCapitals = false;
      }
      const klass = rest.slice(0, j + 1);
      i += j;
      if (!folded && !negated && onlyCapitals && !first) return klass;
      continue;
    }
    let literal: string | undefined = rest[0];
    if (rest[0] === '\\') {
      const escape = ESCAPE.exec(rest);
      if (!escape) break;
      i += escape[0].length - 1;
      if (escape[0][1] === 'Q') {
        const quoted = /[\p{Lu}\p{Lt}]/u.exec(
          escape[0].slice(2).replace(/\\E$/, '')
        );
        if (!folded && quoted) return escape[0];
        continue;
      }
      literal = escaped(escape[0]);
      if (!folded && isCapital(literal)) return escape[0];
      continue;
    }
    if (rest[0] === '%' && /^%[0-9a-fA-F]{2}/.test(rest)) {
      i += 2;
      continue;
    }
    if (!folded && isCapital(literal)) return literal;
  }
  return undefined;
}

/**
 * The first percent-encoded character a compiled location key holds in the
 * path it matches, or undefined when it has none.
 *
 * `lemonldap-ng-handler` (0.10.1 and later) matches the keys against the
 * path decoded until it is stable: `%C3%A9quipe` reaches it as `équipe`, and
 * a key written `%C3%A9quipe` matches nothing, so the paths it names fall to
 * `default`. Only `%3F` stays encoded in that path (a decoded `?` would read
 * as the query). The query string is left as sent, so what follows a
 * literal `?` in a branch of the key (written `\?`, `[?]`, `\x3F`, `\77`…)
 * is not examined; an alternative (`|`) starts over from the state its group
 * started in, and a group's end restores it.
 *
 * @param source the key as RE2 compiled it
 */
function encodedCharacter(source: string): string | undefined {
  const groups: boolean[] = [];
  let inQuery = false;
  /** The first `%XX` other than `%3F` in a literal run, before any `?` */
  const scan = (text: string): string | undefined => {
    for (let j = 0; j < text.length && !inQuery; j++) {
      if (text[j] === '?') inQuery = true;
      const encoded = /^%[0-9a-fA-F]{2}/.exec(text.slice(j));
      if (encoded && encoded[0].toUpperCase() !== '%3F') return encoded[0];
    }
    return undefined;
  };
  for (let i = 0; i < source.length; i++) {
    const rest = source.slice(i);
    if (rest[0] === '(') {
      groups.push(inQuery);
      i += (/^\(\?(?:P?<[^>]*>|[imsU-]*:?)/.exec(rest)?.[0].length ?? 1) - 1;
      continue;
    }
    if (rest[0] === ')') {
      inQuery = groups.pop() ?? false;
      continue;
    }
    if (rest[0] === '|') {
      inQuery = groups.length ? groups[groups.length - 1] : false;
      continue;
    }
    if (rest[0] === '[') {
      const klass = /^\[(?:\\.|[^\]\\])+\]/.exec(rest);
      if (!klass) break;
      // A class matching only a `?` is one
      if (/^\[(?:\?|\\\?|\\x3[fF]|\\x\{3[fF]\}|\\77)\]$/.test(klass[0]))
        inQuery = true;
      i += klass[0].length - 1;
      continue;
    }
    if (rest[0] === '\\') {
      const escape = ESCAPE.exec(rest);
      if (!escape) break;
      i += escape[0].length - 1;
      if (escape[0][1] === 'Q') {
        const found = scan(escape[0].slice(2).replace(/\\E$/, ''));
        if (found) return found;
      } else if (escaped(escape[0]) === '?') inQuery = true;
      continue;
    }
    if (inQuery) continue;
    const encoded = /^%[0-9a-fA-F]{2}/.exec(rest);
    if (encoded && encoded[0].toUpperCase() !== '%3F') return encoded[0];
  }
  return undefined;
}

export default class AuthLLNG extends AuthBase {
  static optionDefinitions = llngOptions;

  name = 'authLemonldapNg';
  roles: Role[] = ['auth'] as const;

  private handler?: LlngHandler;
  private instance?: LlngInstance;
  /** How many keys of each list of location rules were found foldable */
  private readonly foldable = new WeakMap<object, number>();

  /** `--base-url`'s origin when it is set, and `--auth-trusted-origin` */
  private readonly origins: readonly string[];

  constructor(server: DM) {
    super(server);
    this.origins = baseAndTrustedOrigins(this.config, this.name);
  }

  protected trustedOrigins(): readonly string[] {
    return this.origins;
  }

  /**
   * Load the optional `lemonldap-ng-handler` dependency before the server
   * starts serving requests, rather than importing it statically.
   *
   * A static import would throw the moment this file is loaded — as soon as
   * this plugin is configured — with Node's own opaque "Cannot find
   * package" error. Loading it here instead means a server that never
   * configures this plugin never touches the package at all, and one that
   * does configure it gets a clear failure naming both the plugin and the
   * missing dependency, at startup, instead of on the first request an auth
   * plugin that cannot run must not pretend to succeed.
   */
  // AuthBase declares api() as returning void; DmPlugin's own api?() field
  // already allows MaybePromise<void>, and the caller in bin/index.ts always
  // awaits it — this override just uses the async result that permits.
  // eslint-disable-next-line @typescript-eslint/no-misused-promises
  async api(app: Express): Promise<void> {
    let handler: LlngHandler;
    try {
      handler = await this.loadHandler();
    } catch (err) {
      throw new Error(
        `${this.name}: requires the optional dependency "lemonldap-ng-handler", ` +
          'which is not installed. Install it to use this plugin, or remove ' +
          `it from the configuration. (${
            err instanceof Error ? err.message : String(err)
          })`
      );
    }
    // The handler knows nothing until it is initialized: which virtual hosts
    // it protects, where the configuration and the sessions live. `run()`
    // before `init()` reads an instance that does not exist yet and throws on
    // every request, so the plugin used to answer 500 to all of them while
    // `--llng-ini` was parsed and never read.
    // `--llng-ini` defaults to `/etc/lemonldap-ng/lemonldap-ng.ini`
    // (auth.options.ts), so it names a real path in every deployment — there
    // is no "default configuration" case distinct from a confFile to report.
    const confFile = this.options(llngOptions).llng_ini;
    const previouslyFrom = initializedFrom.get(handler);
    if (previouslyFrom !== undefined && previouslyFrom !== confFile) {
      throw new Error(
        `${this.name}: lemonldap-ng-handler is already initialized from ` +
          `"${previouslyFrom}"; it keeps its state at the module level, so ` +
          `a second instance of this plugin cannot also use "${confFile}". ` +
          'Load one instance of this plugin, or point every instance at the ' +
          'same lemonldap-ng.ini.'
      );
    }
    try {
      this.instance = (await handler.init({
        configStorage: { confFile },
      })) as LlngInstance;
    } catch (err) {
      throw new Error(
        `${this.name}: cannot initialize the LemonLDAP::NG handler from ` +
          `${confFile}. Check that the file exists, that its [configuration] ` +
          'section is reachable and that [node-handler] lists this server ' +
          `in nodeVhosts. (${err instanceof Error ? err.message : String(err)})`
      );
    }
    const unfoldable = this.unfoldableKeys();
    if (unfoldable)
      throw new Error(`${this.name}: ${unfoldable} (in ${confFile})`);
    initializedFrom.set(handler, confFile);
    this.handler = handler;
    super.api(app);
  }

  /**
   * Load the handler. Split out so tests can override it to simulate the
   * dependency being absent, without actually uninstalling it.
   */
  protected async loadHandler(): Promise<LlngHandler> {
    return import('lemonldap-ng-handler');
  }

  /**
   * The header the handler writes the identity to.
   *
   * `lemonldap-ng-handler` 3.x assigns it with that exact spelling —
   * `req.headers["Lm-Remote-User"] = session[this.tsv.whatToTrace]` in its
   * `sendHeaders` — while Node lower-cases every header that arrives on the
   * wire. The two never collide, which is what keeps a client from
   * supplying its own identity, and nothing in either project promises that
   * spelling: `dropForgedIdentity` below removes what a client sent, so the
   * plugin can then read whatever case the handler used.
   */
  private static readonly USER_HEADER = 'lm-remote-user';

  /**
   * Remove any identity header the request arrived with.
   *
   * Only the handler may name the caller. A client sending
   * `Lm-Remote-User: admin` reaches this plugin as `lm-remote-user`, and the
   * read below is case-insensitive, so without this it would be read as an
   * identity the handler never vouched for.
   *
   * @param req incoming request, whose headers are pruned in place
   */
  private static dropForgedIdentity(req: DmRequest, header?: string): void {
    const name = header ?? AuthLLNG.USER_HEADER;
    for (const key of Object.keys(req.headers))
      if (key.toLowerCase() === name) delete req.headers[key];
  }

  /**
   * A header's value, whatever case it was written in.
   *
   * @param req request the handler has just passed on
   * @param lowercased the header's name, already lower-cased
   * @returns its value, or undefined when it is not there
   */
  private static headerValue(
    req: DmRequest,
    lowercased: string
  ): string | undefined {
    for (const [key, value] of Object.entries(req.headers))
      if (key.toLowerCase() === lowercased && typeof value === 'string')
        return value;
    return undefined;
  }

  /**
   * The identity the handler vouched for, whatever case it wrote it in.
   *
   * @param req request the handler has just passed on
   * @returns the identity, or undefined when the handler named nobody
   */
  private static vouchedIdentity(req: DmRequest): string | undefined {
    return AuthLLNG.headerValue(req, AuthLLNG.USER_HEADER);
  }

  /**
   * The request as the handler must see it: its path in lower case, the
   * characters it sends percent-encoded included.
   *
   * Express routes this server ignoring case, while the handler matches its
   * location rules case-sensitively: `/API/V1/LDAP/USERS` reaches the routes
   * of `/api/v1/ldap/users` without matching `^/api/v1/ldap/users`, and would
   * be judged by `default`. The handler also decodes the path before
   * matching, so an encoded capital (`/users/%42ob`, `%C3%89` for `É`) is
   * folded too, and left encoded for the handler to decode.
   *
   * The handler writes the headers it exports into `req.headers`; the copy
   * shares that object with the request, and nothing else is changed on it.
   *
   * @param req incoming request
   * @returns the request itself when its path is already folded
   */
  private static foldedPath(req: DmRequest): DmRequest {
    const url = req.url;
    if (typeof url !== 'string') return req;
    const query = url.indexOf('?');
    const path = query === -1 ? url : url.slice(0, query);
    const folded = path.toLowerCase().replace(/(?:%[0-9a-f]{2})+/g, run => {
      let text: string;
      try {
        text = decodeURIComponent(run);
      } catch {
        return run;
      }
      return Array.from(text.toLowerCase(), c =>
        /^[a-z0-9]$/.test(c) ? c : encodeURIComponent(c)
      ).join('');
    });
    if (folded === path) return req;
    return Object.create(req, {
      url: {
        value: query === -1 ? folded : folded + url.slice(query),
        writable: true,
        configurable: true,
        enumerable: true,
      },
    }) as DmRequest;
  }

  /**
   * Find a location key that can never match the path the handler is given,
   * which would let the paths it names fall to `default`: one that may need a
   * capital letter, which the folded path never has (see `requiredCapital`),
   * or one holding a percent-encoded character, which the decoded path never
   * has (see `encodedCharacter`). The handler compiles the keys again whenever its
   * configuration reloads, so this runs on every request; a list already
   * read is not read again.
   *
   * @returns what is wrong, or undefined when every key can match
   */
  private unfoldableKeys(): string | undefined {
    const rules = this.instance?.tsv?.locationRegexp;
    if (!rules || typeof rules !== 'object')
      return (
        'cannot read the location rules of lemonldap-ng-handler, which this ' +
        'plugin checks: this version of the package is not supported'
      );
    for (const [vhost, list] of Object.entries(rules)) {
      if (!Array.isArray(list)) continue;
      const checked = this.foldable.get(list) ?? 0;
      for (const { source } of list.slice(checked)) {
        const encoded =
          typeof source === 'string' ? encodedCharacter(source) : undefined;
        if (encoded)
          return (
            `the location rule ${source} of ${vhost} holds a percent-encoded ` +
            `character (${encoded}), and the handler matches the decoded ` +
            'path. Write the character itself in the key (équipe, not ' +
            '%C3%A9quipe)'
          );
        const capital =
          typeof source === 'string' ? requiredCapital(source) : undefined;
        if (capital)
          return (
            `the location rule ${source} of ${vhost} may need a capital ` +
            `letter (${capital}), and the handler is given the path in ` +
            'lower case. Write the key in lower case, or start it with (?i)'
          );
      }
      this.foldable.set(list, list.length);
    }
    return undefined;
  }

  protected identitySource(): string {
    const header = this.options(llngOptions).llng_username_header;
    return (
      "req.user: LemonLDAP::NG's whatToTrace, via Lm-Remote-User; " +
      (header
        ? `req.userName: the ${header} header LLNG exports`
        : 'req.userName: the same value, until --llng-username-header names ' +
          'an exported header')
    );
  }

  /** The path of a request, before any query string. */
  private static pathOf(req: DmRequest): string {
    const url = typeof req.url === 'string' ? req.url : '';
    const query = url.indexOf('?');
    return query === -1 ? url : url.slice(0, query);
  }

  /**
   * Why the handler could judge another request than the one Express routes,
   * or undefined when both read the same one.
   *
   * The handler reads `req.url` as it was sent, Express reads `req.path`,
   * which goes through the legacy `url.parse` for some request targets. The
   * two paths must be the same. Three spellings are refused in any case,
   * since URL parsers do not read them alike:
   *
   * - a `.` or `..` segment, percent-encoded or not. The bound on the
   *   quantifier keeps this linear in the path length;
   * - a literal `\` in the path;
   * - a `#`, in the query too, which a location rule may test.
   *
   * RFC 3986 allows neither of the last two in a request target: a client
   * sends `%5C` and `%23`, which are accepted.
   *
   * @param req incoming request
   */
  private static ambiguity(req: DmRequest): string | undefined {
    const path = AuthLLNG.pathOf(req);
    if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path))
      return 'a "." or ".." segment';
    if (path.includes('\\')) return 'a backslash';
    if (typeof req.url === 'string' && req.url.includes('#')) return 'a "#"';
    // The origin of an absolute request target, as the handler removes it
    const judged = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\/?/i, '/');
    // `url.parse` encodes these characters, the fast path of Express does not
    const encoded = (text: string): string =>
      text.replace(/["'<>^`{|}]/g, c => `%${c.charCodeAt(0).toString(16)}`);
    if (encoded(judged).toLowerCase() !== encoded(req.path ?? '').toLowerCase())
      return 'a path the router reads differently';
    return undefined;
  }

  /**
   * Why the location rule the handler applies could be another one than the
   * rule written for the route, or undefined when it is that one.
   *
   * The handler decodes `%2F` to a separator, Express keeps it inside one
   * route parameter: `/groups/a%2Fb/members` reaches `/groups/:cn/members`
   * without matching `^/groups/[^/]+/members`. The rule must be the same under
   * both readings.
   *
   * The handler also matches the keys against the path and the query as one
   * text, where a wildcard can run past the `?`. The rule must be the one the
   * path alone selects, or hold a key testing the query on purpose.
   *
   * The handler replaces its keys when its configuration reloads, so they are
   * read on every request.
   *
   * @param req the request as the handler is given it
   */
  private ruleAmbiguity(req: DmRequest): string | undefined {
    const readings =
      typeof req.url === 'string' ? handlerReadings(req.url) : undefined;
    if (!readings) return undefined;
    const vhost = this.instance?.resolveAlias?.(req);
    const keys =
      vhost === undefined
        ? undefined
        : this.instance?.tsv?.locationRegexp?.[vhost];
    if (!Array.isArray(keys))
      return (
        `${readings.length > 1 ? 'an encoded slash' : 'a query'}, for a ` +
        'virtual host whose location rules cannot be read'
      );
    const name = (index: number): string => keys[index]?.source ?? 'default';
    const [separator, character = separator] = readings.map(uri =>
      appliedRule(keys, uri)
    );
    if (separator !== character)
      return (
        'an encoded slash, which selects the location rule ' +
        `${name(separator)} as a separator and ${name(character)} as a ` +
        `character of a name (virtual host ${vhost}). To serve it, write a key ` +
        'matching both, such as [^?]+ instead of [^/]+'
      );
    // No key matches, with the query or without it
    if (separator === -1) return undefined;
    const key = keys[separator];
    for (const uri of readings) {
      const path = uri.split('?', 1)[0];
      if (path === uri || key.test(path) || testsQuery(key, uri)) continue;
      return (
        `a query, which selects the location rule ${name(separator)} while ` +
        `the path alone selects ${name(appliedRule(keys, path))} (virtual ` +
        `host ${vhost}). To serve it, start the key with ^ and write [^/?]+ ` +
        'instead of [^/]+, [^?]+ instead of .+, and \\? where it tests the query'
      );
    }
    return undefined;
  }

  authMethod(req: DmRequest, res: Response, next: () => void): void {
    // api() runs before any request reaches here and would already have
    // thrown if the dependency were missing, so this only guards against
    // authMethod being called out of order.
    if (!this.handler) {
      throw new Error(`${this.name}: lemonldap-ng-handler is not loaded`);
    }
    // Refused before the handler judges it: the location rules must be matched
    // against the path Express routes.
    const ambiguity = AuthLLNG.ambiguity(req);
    if (ambiguity) {
      this.logger.warn(
        `${this.name}: refusing a request target with ${ambiguity}: ${req.url}`
      );
      res.status(400).json({ error: 'Bad Request' });
      return;
    }
    // Both names the client could supply, before the handler runs. The
    // second one matters as much as the first: `--llng-username-header`
    // names what `req.userName` is read from, an authorization rule can be
    // keyed on it (`--authz-identity req.userName`) and the SCIM base map
    // reads the same value — so a client sending `x-login: root` would take
    // over the identity a rule names. The handler writes the header under
    // the spelling LLNG's configuration gives it, and a lower-cased key
    // from the wire is a *different* key sitting earlier in the object,
    // which is the one a case-insensitive read finds first.
    const usernameHeader =
      this.options(llngOptions).llng_username_header.toLowerCase();
    const unfoldable = this.unfoldableKeys();
    if (unfoldable) {
      this.logger.error(`${this.name}: ${unfoldable}`);
      res.status(503).json({ error: 'Service Unavailable' });
      return;
    }
    const folded = AuthLLNG.foldedPath(req);
    const rule = this.ruleAmbiguity(folded);
    if (rule) {
      this.logger.warn(
        `${this.name}: refusing a request target with ${rule}: ${req.url}`
      );
      res.status(400).json({ error: 'Bad Request' });
      return;
    }
    AuthLLNG.dropForgedIdentity(req);
    if (usernameHeader) AuthLLNG.dropForgedIdentity(req, usernameHeader);
    this.handler.run(folded, res, () => {
      const user = AuthLLNG.vouchedIdentity(req);
      if (!user) {
        // The handler let the request through without naming anyone. Its
        // `skip` rules do exactly that — `run()` returns `next()` at once,
        // no session read, no header written — and publishing `undefined`
        // made every authorization plugin treat the request as anonymous
        // and skip its check, which reads as "authenticated but unscoped"
        // and is not.
        this.logger.warn(
          `${this.name}: the handler passed a request on without naming a ` +
            'user, which a `skip` rule does. Refusing rather than serving ' +
            'it with no identity'
        );
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      // A second header, when the deployment exports one: `whatToTrace` is
      // often a mail or a display name, and a rule written on logins needs
      // the login. Absent, both values are what the handler traced.
      const named = usernameHeader
        ? AuthLLNG.headerValue(req, usernameHeader)
        : undefined;
      this.publishIdentity(req, user, named);
      next();
    });
  }
}
