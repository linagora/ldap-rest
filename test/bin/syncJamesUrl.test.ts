/**
 * The `sync-james` catch-up script builds James WebAdmin URLs from `mail` and
 * alias values read from the directory. Spliced raw, `/`, `?`, `#`, `%` and a
 * `..` segment let a tenant administrator redirect the operator's WebAdmin
 * calls (with the global token) to another James user. Every value must stay
 * one encoded path segment.
 */
import { expect } from 'chai';

// @ts-expect-error — the script is plain .mjs with no types
import { webadminUrlFor } from '../../bin/sync-james.mjs';

describe('sync-james WebAdmin URLs built from directory values', () => {
  const base = 'http://james.url.test:8000';

  // Literal expectations: recomputing the encoding here would hide the same
  // mistake on both sides. `@` is a pchar and stays as written.
  const cases: [string, string][] = [
    ['x/../../users/b@test.org', 'x%2F..%2F..%2Fusers%2Fb@test.org'],
    ['a#b@test.org', 'a%23b@test.org'],
    ['a?b@test.org', 'a%3Fb@test.org'],
    ['a%2Fb@test.org', 'a%252Fb@test.org'],
  ];

  for (const [mail, segment] of cases) {
    it(`keeps ${mail} as one quota-URL segment`, () => {
      expect(webadminUrlFor(base, 'quota', 'users', mail, 'size')).to.equal(
        `${base}/quota/users/${segment}/size`
      );
    });

    it(`keeps ${mail} as one alias-URL segment`, () => {
      expect(
        webadminUrlFor(
          base,
          'address',
          'aliases',
          mail,
          'sources',
          'a@test.org'
        )
      ).to.equal(`${base}/address/aliases/${segment}/sources/a@test.org`);
    });
  }

  it('refuses a dot segment instead of sending the call elsewhere', () => {
    expect(() =>
      webadminUrlFor(
        base,
        'address',
        'aliases',
        'victim@test.org',
        'sources',
        '..'
      )
    ).to.throw('dot segment');
  });

  it('refuses an empty segment', () => {
    expect(() => webadminUrlFor(base, 'quota', 'users', '', 'size')).to.throw(
      'empty segment'
    );
  });

  it('does not double the separator when the base ends with a slash', () => {
    expect(webadminUrlFor(`${base}/`, 'quota', 'users', 'a@test.org')).to.equal(
      `${base}/quota/users/a@test.org`
    );
  });
});
