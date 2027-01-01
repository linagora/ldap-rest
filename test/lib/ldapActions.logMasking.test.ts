import { expect } from 'chai';

import { DM } from '../../src/bin';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../helpers/env';

/**
 * A write refused by the directory is logged so an operator can see what was
 * sent — but not the password in it. The entry dump of a failed creation is
 * masked in `LdapFlat`; the change dump of a failed modify is masked here, in
 * `LdapActions`. This drives a real refusal and reads the line back, so the
 * mask is proven at the call site, not only in the helper
 * (GHSA-6wcq-3p3f-jq5r).
 */
describe('Credential masking in the refused-write log', function () {
  let server: DM;
  let base: string;
  const lines: string[] = [];

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  before(async () => {
    base = process.env.DM_LDAP_BASE as string;
    server = new DM();
    await server.ready;
    // The plugin logs through whatever `logger` holds; swap in one that keeps
    // every line it is given, arguments serialised as the transports would.
    const capture =
      (level: string) =>
      (...args: unknown[]): void => {
        lines.push(
          `${level} ${args
            .map(a => (typeof a === 'string' ? a : JSON.stringify(a)))
            .join(' ')}`
        );
      };
    (server.ldap as unknown as { logger: Record<string, unknown> }).logger =
      new Proxy(
        {},
        {
          get:
            (_t, level: string): ((...args: unknown[]) => void) =>
            (...args) =>
              capture(level)(...args),
        }
      ) as Record<string, unknown>;
  });

  it('masks userPassword in the changes of a refused modify', async () => {
    lines.length = 0;
    // No such entry: the modify reaches the directory and is refused, so the
    // catch that logs the changes runs with a password among them.
    let threw = false;
    try {
      await server.ldap.modify(`uid=nobody-here,ou=users,${base}`, {
        replace: { userPassword: 'cleartext-secret' },
      });
    } catch {
      threw = true;
    }
    expect(threw, 'a modify of a missing entry is refused').to.equal(true);

    const failed = lines.find(l => l.includes('Changes that failed'));
    expect(failed, 'the refusal is logged').to.be.a('string');
    expect(failed).to.not.include('cleartext-secret');
    expect(failed).to.include('***');
  });

  it('logs no change of a refusal its caller expects, and only of that one', async () => {
    const missing = `uid=nobody-here,ou=users,${base}`;
    const refusedWith = async (expectedCodes: number[]): Promise<unknown> => {
      lines.length = 0;
      try {
        await server.ldap.modify(
          missing,
          { replace: { description: 'who-it-is' } },
          undefined,
          { expectedCodes }
        );
      } catch (err) {
        return (err as { code?: number }).code;
      }
      return undefined;
    };
    expect(await refusedWith([16, 32]), 'still thrown').to.equal(32);
    expect(lines.filter(l => /^(warn|error|info) /.test(l))).to.deep.equal([]);
    expect(lines.join('\n')).to.not.match(/who-it-is|nobody-here/);

    expect(await refusedWith([16])).to.equal(32);
    expect(
      lines.some(l => l.startsWith('warn Changes that failed')),
      'a refusal with another code is a failure'
    ).to.equal(true);
  });

  it('masks a password a directory echoes back in its error', async () => {
    // The suite's OpenLDAP does not echo submitted values; some directories do
    // (a ppolicy diagnostic, say). The refused write's error is what the error
    // middleware logs and the handler returns, so the value must be masked out
    // of it at the source. Make the connection raise such an error.
    const pool = (
      server.ldap as unknown as { pool: { withConnection: unknown } }
    ).pool;
    const original = pool.withConnection;
    pool.withConnection = (): Promise<never> =>
      Promise.reject(
        new Error("constraintViolation: value 'cleartext-secret' is too weak")
      );
    let message = '';
    try {
      await server.ldap.modify(`uid=someone,ou=users,${base}`, {
        replace: { userPassword: 'cleartext-secret' },
      });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    } finally {
      pool.withConnection = original;
    }
    expect(message, 'the write is refused').to.not.equal('');
    expect(
      message,
      'the echoed password is masked in the thrown error'
    ).to.not.include('cleartext-secret');
    expect(message).to.include('***');
  });
});
