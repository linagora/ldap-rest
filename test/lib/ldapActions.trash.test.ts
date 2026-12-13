import { expect } from 'chai';

import { DM } from '../../src/bin';
import type { SearchResult } from '../../src/lib/ldapActions';

/**
 * A trashed entry is no one: a search whose base lies above the trash drops
 * it, decided once in `ldapActions.search` rather than by each lookup.
 */
describe('ldapActions: the trash left out of searches', function () {
  let dm: DM;
  let previous: string | undefined;
  const base = (): string => process.env.DM_LDAP_BASE as string;
  const stamp = Date.now();
  const trash = (): string => `ou=trash-search-${stamp},${base()}`;
  const live = (): string => `uid=trash-twin-${stamp},${base()}`;
  const trashed = (): string => `uid=trash-twin-${stamp},${trash()}`;
  const filter = `(uid=trash-twin-${stamp})`;
  const person = {
    objectClass: ['top', 'inetOrgPerson'],
    uid: `trash-twin-${stamp}`,
    cn: 'Twin',
    sn: 'Twin',
  };

  const dns = async (
    options: Record<string, unknown>,
    from: string = base()
  ): Promise<string[]> => {
    const res = await dm.ldap.search({ attributes: ['1.1'], ...options }, from);
    const entries: string[] = [];
    if (Symbol.asyncIterator in res)
      for await (const page of res)
        entries.push(...page.searchEntries.map(e => e.dn));
    else entries.push(...(res as SearchResult).searchEntries.map(e => e.dn));
    return entries.sort();
  };

  before(async () => {
    dm = new DM();
    await dm.ready;
    previous = dm.config.trash_base;
    dm.config.trash_base = trash();
    await dm.ldap.add(trash(), {
      objectClass: ['top', 'organizationalUnit'],
      ou: `trash-search-${stamp}`,
    });
    await dm.ldap.add(trashed(), person);
    await dm.ldap.add(live(), person);
  });

  after(async () => {
    await dm.ldap.delete(live()).catch(() => undefined);
    await dm.ldap.delete(trashed()).catch(() => undefined);
    await dm.ldap.delete(trash()).catch(() => undefined);
    dm.config.trash_base = previous;
  });

  it('drops the trash from a search above it, paged or not', async () => {
    expect(await dns({ filter, paged: false })).to.deep.equal([live()]);
    expect(await dns({ filter, paged: { pageSize: 1 } })).to.deep.equal([
      live(),
    ]);
  });

  it('drops the trash branch itself from a one-level search', async () => {
    const children = await dns({ scope: 'one', paged: false });
    expect(children.map(dn => dn.toLowerCase())).not.to.include(
      trash().toLowerCase()
    );
    expect(children.map(dn => dn.toLowerCase())).to.include(
      live().toLowerCase()
    );
  });

  it('sees the trash in a search of the trash itself', async () => {
    expect(await dns({ filter, paged: false }, trash())).to.deep.equal([
      trashed(),
    ]);
    expect(await dns({ scope: 'base', paged: false }, trashed())).to.deep.equal(
      [trashed()]
    );
  });

  it('sees the trash when the search asks for it', async () => {
    expect(
      await dns({ filter, paged: false, includeTrash: true })
    ).to.deep.equal([live(), trashed()].sort());
  });

  it('sees everything when there is no trash', async () => {
    dm.config.trash_base = '';
    try {
      expect(await dns({ filter, paged: false })).to.deep.equal(
        [live(), trashed()].sort()
      );
    } finally {
      dm.config.trash_base = trash();
    }
  });

  it('hands the result hooks no trashed entry', async () => {
    const seen: string[] = [];
    // Handed the driver's value unawaited, as `ldapActions.search` says
    const hook = async (result: unknown): Promise<unknown> => {
      const resolved = (await Promise.resolve(result)) as
        SearchResult | AsyncGenerator<SearchResult>;
      if (!(Symbol.asyncIterator in resolved))
        seen.push(...resolved.searchEntries.map(e => e.dn));
      return resolved;
    };
    dm.hookBus.subscribe('ldapsearchresult', hook as never);
    try {
      await dns({ filter, paged: false });
    } finally {
      dm.hookBus.unsubscribe('ldapsearchresult', hook as never);
    }
    expect(seen).to.deep.equal([live()]);
  });

  it('drops a trash nested under an entity base, from every ancestor', async () => {
    const groups = process.env.DM_LDAP_GROUP_BASE as string;
    const nested = `ou=trash-nested-${stamp},${groups}`;
    const slot = `ou=slot,${nested}`;
    const kept = `cn=trash-nested-${stamp},${slot}`;
    const byName = `(cn=trash-nested-${stamp})`;
    dm.config.trash_base = nested;
    await dm.ldap.add(nested, {
      objectClass: ['top', 'organizationalUnit'],
      ou: `trash-nested-${stamp}`,
    });
    await dm.ldap.add(slot, {
      objectClass: ['top', 'organizationalUnit'],
      ou: 'slot',
    });
    await dm.ldap.add(kept, {
      objectClass: ['top', 'groupOfNames'],
      cn: `trash-nested-${stamp}`,
      member: [live()],
    });
    try {
      for (const from of [base(), groups]) {
        expect(await dns({ filter: byName, paged: false }, from)).to.deep.equal(
          []
        );
        const all = await dns({ paged: { pageSize: 50 } }, from);
        expect(all.filter(dn => /trash-nested/i.test(dn))).to.deep.equal([]);
      }
      expect(await dns({ filter: byName, paged: false }, nested)).to.deep.equal(
        [kept]
      );
    } finally {
      dm.config.trash_base = trash();
      await dm.ldap.delete(kept).catch(() => undefined);
      await dm.ldap.delete(slot).catch(() => undefined);
      await dm.ldap.delete(nested).catch(() => undefined);
    }
  });

  it('reads includeTrash as the caller gave it, whatever the hooks do', async () => {
    const seen: unknown[] = [];
    const hook = (opts: Record<string, unknown>): Record<string, unknown> => {
      seen.push(opts.includeTrash);
      // A hook trying both ways: neither widens nor narrows the search
      return { ...opts, includeTrash: !opts.includeTrash };
    };
    dm.hookBus.subscribe('ldapsearchopts', hook as never);
    try {
      expect(await dns({ filter, paged: false })).to.deep.equal([live()]);
      expect(
        await dns({ filter, paged: false, includeTrash: true })
      ).to.deep.equal([live(), trashed()].sort());
    } finally {
      dm.hookBus.unsubscribe('ldapsearchopts', hook as never);
    }
    // The hooks are not told of it either
    expect(seen).to.deep.equal([undefined, undefined]);
  });

  it('refuses to start with a trash base that is no DN', () => {
    const saved = process.env.DM_TRASH_BASE;
    process.env.DM_TRASH_BASE = 'not a dn';
    try {
      expect(() => new DM()).to.throw(/--trash-base "not a dn" is not a DN/);
    } finally {
      if (saved === undefined) delete process.env.DM_TRASH_BASE;
      else process.env.DM_TRASH_BASE = saved;
    }
  });
});
