/**
 * A move, a delete or a modify expecting the entry read before it: the DN may have been
 * given to another one since. Asked of the directory itself (assertion
 * control, RFC 4528), or read again where it cannot answer.
 */
import { expect } from 'chai';
import { Client, UnavailableCriticalExtensionError } from 'ldapts';

import { DM } from '../../src/bin';
import type {
  AttributesList,
  RemovalOptions,
  SearchResult,
} from '../../src/lib/ldapActions';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../helpers/env';

describe('A write expecting an entry', function () {
  let server: DM;
  let dn: string;
  let target: string;

  const read = async (at: string): Promise<AttributesList | undefined> =>
    (
      (await server.ldap.system
        .search(
          {
            paged: false,
            scope: 'base',
            attributes: ['*', 'entryUUID', 'modifyTimestamp'],
          },
          at
        )
        .catch(() => ({ searchEntries: [] }))) as SearchResult
    ).searchEntries[0];
  const create = (sn: string): Promise<boolean> =>
    server.ldap.system.add(dn, {
      objectClass: ['top', 'person', 'organizationalPerson', 'inetOrgPerson'],
      cn: 'Expected',
      uid: 'expected-entry',
      sn,
    });
  /** Another entry at the same DN */
  const replace = async (): Promise<void> => {
    await server.ldap.system.delete(dn);
    await create('Second');
  };
  const refusal = async (write: Promise<unknown>): Promise<unknown> => {
    try {
      await write;
      return 'written';
    } catch (err) {
      return (err as { statusCode?: number }).statusCode ?? err;
    }
  };
  const clean = async (): Promise<void> => {
    for (const at of [dn, target])
      await server?.ldap.system.delete(at).catch(() => undefined);
  };

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  before(async () => {
    const base = process.env.DM_LDAP_BASE as string;
    dn = `uid=expected-entry,ou=users,${base}`;
    target = `uid=expected-moved,ou=users,${base}`;
    server = new DM();
    await server.ready;
  });

  beforeEach(async () => {
    await clean();
    await create('First');
  });

  after(async () => {
    await clean();
  });

  /** The controls each write was sent with, and whether the directory took them */
  const sent: { controls: number; code: number }[] = [];
  const { modifyDN, del } = Client.prototype;
  const watch = (supported: boolean): void => {
    sent.length = 0;
    const around = <A extends unknown[]>(
      original: (...args: A) => Promise<void>,
      at: number
    ) =>
      async function (this: Client, ...args: A): Promise<void> {
        const controls = ([args[at] ?? []].flat() as unknown[]).length;
        const entry = { controls, code: 0 };
        sent.push(entry);
        try {
          if (controls > 0 && !supported)
            throw new UnavailableCriticalExtensionError();
          await original.apply(this, args);
        } catch (err) {
          entry.code = (err as { code: number }).code;
          throw err;
        }
      };
    Client.prototype.modifyDN = around(modifyDN, 2) as typeof modifyDN;
    Client.prototype.del = around(del, 1) as typeof del;
  };
  afterEach(() => {
    Client.prototype.modifyDN = modifyDN;
    Client.prototype.del = del;
  });

  const take = {
    move: (options: RemovalOptions): Promise<boolean> =>
      server.ldap.system.move(dn, target, undefined, options),
    delete: (options: RemovalOptions): Promise<boolean> =>
      server.ldap.system.delete(dn, undefined, options),
  };

  it('refuses a delete of several DNs expecting one entry, deleting none', async () => {
    const expected = (await read(dn))!;
    for (const options of [{ expected }, { holding: { sn: ['First'] } }])
      expect(
        await refusal(
          server.ldap.system.delete([dn, target], undefined, options)
        )
      ).to.equal(400);
    expect(await read(dn)).to.not.equal(undefined);
  });

  it('modifies the entry expected, and no other', async () => {
    const expected = (await read(dn))!;
    const write = (description: string): Promise<boolean> =>
      server.ldap.system.modify(dn, { replace: { description } }, undefined, {
        expected,
      });
    expect(await refusal(write('mine'))).to.equal('written');
    expect((await read(dn))?.description).to.equal('mine');
    await replace();
    expect(await refusal(write('not mine'))).to.equal(409);
    expect((await read(dn))?.description).to.equal(undefined);
  });

  for (const [name, takeAway] of Object.entries(take)) {
    describe(name, () => {
      const write = (expected: AttributesList): Promise<boolean> =>
        takeAway({ expected });

      it('is made by the directory on the entry expected', async () => {
        const expected = (await read(dn))!;
        expect(expected.entryUUID).to.be.a('string');
        watch(true);
        expect(await refusal(write(expected))).to.equal('written');
        expect(sent).to.deep.equal([{ controls: 1, code: 0 }]);
        expect(await read(dn)).to.equal(undefined);
      });

      it('is refused by the directory on another entry', async () => {
        const expected = (await read(dn))!;
        await replace();
        watch(true);
        expect(await refusal(write(expected))).to.equal(409);
        expect(sent).to.deep.equal([{ controls: 1, code: 122 }]);
        expect((await read(dn))?.sn).to.equal('Second');
        expect(await read(target)).to.equal(undefined);
      });

      it('reads the entry again without the control', async () => {
        const expected = (await read(dn))!;
        watch(false);
        expect(await refusal(write(expected))).to.equal('written');
        expect(sent).to.deep.equal([
          { controls: 1, code: 12 },
          { controls: 0, code: 0 },
        ]);
        expect(await read(dn)).to.equal(undefined);
      });

      it('refuses another entry without the control', async () => {
        const expected = (await read(dn))!;
        await replace();
        watch(false);
        expect(await refusal(write(expected))).to.equal(409);
        expect(sent).to.deep.equal([{ controls: 1, code: 12 }]);
        expect((await read(dn))?.sn).to.equal('Second');
      });

      it('compares what was read without an entryUUID', async () => {
        const expected = { ...(await read(dn))!, entryUUID: [] as string[] };
        await replace();
        watch(true);
        expect(await refusal(write(expected))).to.equal(409);
        expect(sent).to.deep.equal([]);

        const now = { ...(await read(dn))!, entryUUID: [] as string[] };
        // A directory without the attribute answers none
        const { search } = Client.prototype;
        Client.prototype.search = async function (this: Client, ...args) {
          const found = await search.apply(this, args);
          for (const entry of found.searchEntries) entry.entryUUID = [];
          return found;
        };
        try {
          expect(await refusal(write(now))).to.equal('written');
        } finally {
          Client.prototype.search = search;
        }
        expect(sent).to.deep.equal([{ controls: 0, code: 0 }]);
      });

      it('is made by the directory on the values to hold', async () => {
        watch(true);
        const holding = { sn: ['First'], description: [] };
        expect(await refusal(takeAway({ holding }))).to.equal('written');
        expect(sent).to.deep.equal([{ controls: 1, code: 0 }]);
        expect(await read(dn)).to.equal(undefined);
      });

      it('is refused on other values, one missing or one too many', async () => {
        watch(true);
        const others: Record<string, string[]>[] = [
          { sn: ['Second'] },
          { sn: ['First', 'Second'] },
          { sn: ['First'], description: ['any'] },
          { sn: [] },
        ];
        for (const holding of others)
          expect(await refusal(takeAway({ holding }))).to.equal(409);
        expect(sent.map(({ code }) => code)).to.deep.equal([
          122, 122, 122, 122,
        ]);
        expect((await read(dn))?.sn).to.equal('First');
      });

      it('has nothing stand in for the control on the values to hold', async () => {
        watch(false);
        const write = takeAway({ holding: { sn: ['First'] } });
        expect(
          await write.catch((err): number => (err as { code: number }).code)
        ).to.equal(12);
        expect(sent).to.deep.equal([{ controls: 1, code: 12 }]);
        expect((await read(dn))?.sn).to.equal('First');
      });

      it('refuses an entry gone meanwhile without the control', async () => {
        const expected = (await read(dn))!;
        await server.ldap.system.delete(dn);
        watch(false);
        expect(await refusal(write(expected))).to.equal(409);
      });
    });
  }
});
