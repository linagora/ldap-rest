import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import LdapGroups from '../../../src/plugins/ldap/groups';
import Storage from '../../../src/plugins/storage';
import TrashPlugin from '../../../src/plugins/ldap/trash';
import TrashApi from '../../../src/plugins/ldap/trashApi';
import DmPlugin, { type Role } from '../../../src/abstract/plugin';
import type { Hooks } from '../../../src/hooks';
import type { SearchResult } from '../../../src/lib/ldapActions';
import { AuthzRefusedError } from '../../../src/lib/errors';
import { trashDnFor, trashSlotId } from '../../../src/lib/trashSlot';
import {
  TRASH_SNAPSHOT_NAMESPACE,
  type TrashReference,
  decodeSnapshot,
  encodeSnapshot,
  encodeTrashMetadata,
} from '../../../src/lib/trashSnapshot';
import { normalizeDn } from '../../../src/lib/utils';

describe('Trash API (list, restore, purge)', function () {
  let server: DM;
  let storage: Storage;
  let request: ReturnType<typeof supertest>;
  let dir: string;

  const base = process.env.DM_LDAP_BASE as string;
  const groupBase = process.env.DM_LDAP_GROUP_BASE as string;
  const trashBase = `ou=trash,${base}`;
  const uid = `trashapi${Date.now()}`;
  const userDn = `uid=${uid},ou=users,${base}`;
  const trashDn = trashDnFor(userDn, trashBase);
  const trashId = trashSlotId(trashDn, trashBase)!;
  const groupCn = `trashapigrp${Date.now()}`;
  const groupDn = `cn=${groupCn},${groupBase}`;

  const previous: Record<string, string | undefined> = {};

  before(async function () {
    if (!process.env.DM_LDAP_DN || !process.env.DM_LDAP_PWD || !base) {
      console.warn('Skipping Trash API tests: LDAP not configured');
      this.skip();
      return;
    }
    this.timeout(15000);

    dir = mkdtempSync(join(tmpdir(), 'trashapi-'));
    for (const key of [
      'DM_STORAGE_BACKEND',
      'DM_STORAGE_FILE_DIRECTORY',
      'DM_STORAGE_SWEEP_INTERVAL',
      'DM_TRASH_BASE',
      'DM_TRASH_WATCHED_BASES',
      'DM_TRASH_PURGE_INTERVAL',
    ])
      previous[key] = process.env[key];
    process.env.DM_STORAGE_BACKEND = 'file';
    process.env.DM_STORAGE_FILE_DIRECTORY = dir;
    process.env.DM_STORAGE_SWEEP_INTERVAL = '0';
    process.env.DM_TRASH_BASE = trashBase;
    process.env.DM_TRASH_WATCHED_BASES = `ou=users,${base}`;
    // No periodic purge during the test: it is exercised through the endpoint
    process.env.DM_TRASH_PURGE_INTERVAL = '0';

    server = new DM();
    await server.ready;

    storage = new Storage(server);
    await server.registerPlugin('storage', storage);
    await server.registerPlugin('ldapGroups', new LdapGroups(server));
    await server.registerPlugin('trash', new TrashPlugin(server));
    await server.registerPlugin('trashApi', new TrashApi(server));

    request = supertest(server.app);
  });

  after(async function () {
    this.timeout(10000);
    for (const dn of [userDn, trashDn, groupDn])
      await server?.ldap.delete(dn).catch(() => undefined);
    await storage?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });

  const createUser = async (): Promise<void> => {
    await server.ldap.add(userDn, {
      objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
      cn: 'Trash API User',
      sn: 'User',
      uid,
      mail: `${uid}@test.org`,
    });
  };

  afterEach(async () => {
    for (const dn of [userDn, trashDn])
      await server?.ldap.delete(dn).catch(() => undefined);
  });

  it('advertises the trash base and the watched bases in its config', () => {
    const data = (
      server.loadedPlugins.trashApi as TrashApi
    ).getConfigApiData() as { base: string; watchedBases: string[] };
    expect(data.base).to.equal(trashBase);
    expect(data.watchedBases).to.deep.equal([`ou=users,${base}`]);
  });

  it('lists a trashed entry with its original DN and records who deleted it', async () => {
    await createUser();
    await server.ldap.delete(userDn);

    const res = await request.get('/api/v1/trash');
    expect(res.status).to.equal(200);
    const found = (
      res.body.entries as { id: string; originalDn: string }[]
    ).find(entry => entry.id === trashId);
    expect(found, 'the trashed entry is listed').to.exist;
    expect(found!.originalDn).to.equal(userDn);
  });

  it('restores a trashed entry to its original place', async () => {
    await createUser();
    await server.ldap.delete(userDn);

    const res = await request.post(`/api/v1/trash/${trashId}/restore`);
    expect(res.status).to.equal(200);
    expect(res.body).to.have.property('restored', userDn);

    const back = await server.ldap.search({ paged: false }, userDn);
    // @ts-expect-error the search result is typed as a full entry
    expect(back.searchEntries).to.have.lengthOf(1);
    const gone = await server.ldap
      .search({ paged: false }, trashDn)
      .then(() => true)
      .catch(() => false);
    expect(gone, 'the entry left the trash').to.equal(false);
  });

  it('puts the group memberships back on restore', async function () {
    if (!groupBase) this.skip();
    await createUser();
    await server.ldap.add(groupDn, {
      objectClass: ['groupOfNames', 'top'],
      cn: groupCn,
      member: [userDn, `uid=john.doe,ou=users,${base}`],
    });

    await server.ldap.delete(userDn);
    // The group plugin strips the member when the entry is trashed
    const stripped = await server.ldap.search(
      { paged: false, scope: 'base', attributes: ['member'] },
      groupDn
    );
    // @ts-expect-error the search result is typed as a full entry
    const members = ([] as string[]).concat(stripped.searchEntries[0].member);
    expect(members).to.not.include(userDn);

    const res = await request.post(`/api/v1/trash/${trashId}/restore`);
    expect(res.status).to.equal(200);

    const after = await server.ldap.search(
      { paged: false, scope: 'base', attributes: ['member'] },
      groupDn
    );
    // @ts-expect-error the search result is typed as a full entry
    const restored = ([] as string[]).concat(after.searchEntries[0].member);
    expect(restored).to.include(userDn);
  });

  it('leaves out the memberships a plugin computes (#952)', async function () {
    if (!groupBase) this.skip();
    await createUser();
    const staticDn = `cn=${groupCn}s,${groupBase}`;
    const computedDn = `cn=${groupCn}c,${groupBase}`;
    for (const dn of [staticDn, computedDn])
      await server.ldap.add(dn, {
        objectClass: ['groupOfNames', 'top'],
        cn: dn.slice(3, dn.indexOf(',')),
        member: [userDn, `uid=john.doe,ou=users,${base}`],
      });
    // The members of the second group are computed by a plugin
    const computing = {
      computesReference: async (holder: string, attribute: string) =>
        holder === computedDn && attribute === 'member',
    } as unknown as DmPlugin;
    server.loadedPlugins.computing = computing;
    const membersOf = async (dn: string): Promise<string[]> => {
      const found = await server.ldap.search(
        { paged: false, scope: 'base', attributes: ['member'] },
        dn
      );
      // @ts-expect-error the search result is typed as a full entry
      return ([] as string[]).concat(found.searchEntries[0].member);
    };
    // Late, as on a slow runner: the refint overlay renames the members to
    // the trash DN first
    const groups = server.loadedPlugins.ldapGroups as LdapGroups;
    const strip = groups.deleteMemberFromAll.bind(groups);
    groups.deleteMemberFromAll = async (...dns: [string, ...string[]]) => {
      await new Promise(resolve => setTimeout(resolve, 1000));
      return strip(...dns);
    };
    try {
      await server.ldap.delete(userDn);
      // The group plugin strips the member from both once the entry is
      // trashed, in a hook the delete does not wait for
      await server.hookBus.settled();
      for (const dn of [staticDn, computedDn]) {
        const members = (await membersOf(dn)).map(m => m.toLowerCase());
        expect(members).to.not.include(userDn.toLowerCase());
        expect(members).to.not.include(trashDn.toLowerCase());
      }

      const res = await request.post(`/api/v1/trash/${trashId}/restore`);
      expect(res.status).to.equal(200);
      await server.hookBus.settled();

      expect(await membersOf(staticDn)).to.include(userDn);
      expect(await membersOf(computedDn)).to.not.include(userDn);
    } finally {
      groups.deleteMemberFromAll = strip;
      delete server.loadedPlugins.computing;
      await server.ldap.delete(computedDn).catch(() => undefined);
      await server.ldap.delete(staticDn).catch(() => undefined);
    }
  });

  it('purges a trashed entry through the endpoint', async () => {
    await createUser();
    await server.ldap.delete(userDn);

    const res = await request.delete(`/api/v1/trash/${trashId}`);
    expect(res.status).to.equal(200);
    expect(res.body).to.have.property('purged', trashDn);

    const gone = await server.ldap
      .search({ paged: false }, trashDn)
      .then(() => true)
      .catch(() => false);
    expect(gone, 'the entry left the trash').to.equal(false);
  });

  it('keeps apart, and restores each to its place, entries sharing an RDN', async () => {
    const sub = `ou=${uid}sub,ou=users,${base}`;
    const twins = [`uid=${uid}twin,ou=users,${base}`, `uid=${uid}twin,${sub}`];
    await server.ldap.add(sub, {
      objectClass: ['top', 'organizationalUnit'],
      ou: `${uid}sub`,
    });
    try {
      for (const [i, dn] of twins.entries())
        await server.ldap.add(dn, {
          objectClass: ['inetOrgPerson', 'organizationalPerson', 'person'],
          cn: 'Twin',
          sn: 'Twin',
          uid: `${uid}twin`,
          mail: `${uid}twin${i}@test.org`,
        });
      for (const dn of twins) await server.ldap.delete(dn);

      const listed = (
        (await request.get('/api/v1/trash')).body.entries as {
          id: string;
          originalDn: string;
        }[]
      ).filter(entry => twins.includes(entry.originalDn));
      expect(listed, 'both copies are kept').to.have.lengthOf(2);
      expect(listed[0].id).to.not.equal(listed[1].id);

      for (const entry of listed) {
        const res = await request.post(`/api/v1/trash/${entry.id}/restore`);
        expect(res.status).to.equal(200);
        expect(res.body).to.have.property('restored', entry.originalDn);
      }
    } finally {
      for (const dn of twins) {
        await server.ldap.system.delete(dn).catch(() => undefined);
        await server.ldap.system
          .delete(trashDnFor(dn, trashBase))
          .catch(() => undefined);
      }
      await server.ldap.system.delete(sub).catch(() => undefined);
    }
  });

  it('still serves an entry filed directly under the trash base', async () => {
    const flat = `uid=${uid},${trashBase}`;
    await server.ldap.system.add(flat, {
      objectClass: ['inetOrgPerson', 'organizationalPerson', 'person'],
      cn: 'Flat',
      sn: 'Flat',
      uid,
      description: encodeTrashMetadata(userDn, new Date()),
    });
    try {
      const listed = (
        (await request.get('/api/v1/trash')).body.entries as {
          id: string;
          originalDn: string;
        }[]
      ).find(entry => entry.originalDn === userDn);
      expect(listed?.id).to.equal(`uid=${uid}`);
      const res = await request.post(`/api/v1/trash/uid=${uid}/restore`);
      expect(res.status).to.equal(200);
      expect(res.body).to.have.property('restored', userDn);
    } finally {
      await server.ldap.system.delete(flat).catch(() => undefined);
    }
  });

  describe('links whose holder changed while it was in the trash', () => {
    const heldCn = `${groupCn}held`;
    const heldDn = `cn=${heldCn},${groupBase}`;
    const renamedDn = `cn=${heldCn}-renamed,${groupBase}`;
    const other = `uid=john.doe,ou=users,${base}`;

    beforeEach(function () {
      if (!groupBase) this.skip();
    });
    afterEach(async () => {
      for (const dn of [heldDn, renamedDn])
        await server?.ldap.system.delete(dn).catch(() => undefined);
    });

    const createGroup = (member: string[]): Promise<boolean> =>
      server.ldap.system.add(heldDn, {
        objectClass: ['groupOfNames', 'top'],
        cn: heldCn,
        member,
      });
    const rename = (): Promise<boolean> =>
      server.ldap.system.move(heldDn, renamedDn);
    const membersOf = async (dn: string): Promise<string[]> => {
      const found = (await server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['member'] },
        dn
      )) as SearchResult;
      return [found.searchEntries[0].member as string | string[]].flat();
    };
    /** Trash the account, a member of the group */
    const trashMember = async (groupAge = 0): Promise<void> => {
      await createUser();
      await createGroup([userDn, other]);
      await new Promise(resolve => setTimeout(resolve, groupAge));
      await server.ldap.delete(userDn);
      await server.hookBus.settled();
    };
    /** Write the snapshot anew, its reference changed */
    const rewrite = async (
      change: (reference: TrashReference) => TrashReference
    ): Promise<void> => {
      const record = [TRASH_SNAPSHOT_NAMESPACE, normalizeDn(trashDn)] as const;
      const snapshot = decodeSnapshot(await storage.store.get(...record))!;
      expect(snapshot.references).to.have.length(1);
      snapshot.references = snapshot.references.map(change);
      await storage.store.set(
        ...record,
        encodeSnapshot(snapshot),
        Date.now() + 60_000
      );
    };
    /** The snapshot as written without the identifier of the holders */
    const forgetIds = (): Promise<void> =>
      rewrite(({ dn, attribute }) => ({ dn, attribute }));
    const restore = async (): Promise<unknown> => {
      const res = await request.post(`/api/v1/trash/${trashId}/restore`);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      return res.body;
    };
    const missing = {
      restored: userDn,
      missingReferences: [{ attribute: 'member', dn: heldDn }],
    };

    it('follow a renamed group', async () => {
      await trashMember();
      await rename();
      expect(await restore()).to.deep.equal({ restored: userDn });
      expect(await membersOf(renamedDn)).to.include(userDn);
    });

    it('follow the group, not its name', async () => {
      await trashMember();
      await rename();
      await createGroup([other]);
      expect(await restore()).to.deep.equal({ restored: userDn });
      expect(await membersOf(heldDn)).to.deep.equal([other]);
      expect(await membersOf(renamedDn)).to.include(userDn);
    });

    it('are reported when the group is gone', async () => {
      await trashMember();
      await server.ldap.system.delete(heldDn);
      expect(await restore()).to.deep.equal(missing);
    });

    it('are reported when another group replaced it', async () => {
      await trashMember();
      await server.ldap.system.delete(heldDn);
      await createGroup([other]);
      expect(await restore()).to.deep.equal(missing);
      expect(await membersOf(heldDn)).to.deep.equal([other]);
    });

    it('are reported when another group replaces it during the restore', async () => {
      await trashMember();
      const ldap = server.ldap;
      const move = ldap.move;
      ldap.move = async (...args) => {
        ldap.move = move;
        await rename();
        await createGroup([other]);
        return move.apply(ldap, args);
      };
      try {
        expect(await restore()).to.deep.equal(missing);
      } finally {
        ldap.move = move;
      }
      expect(await membersOf(heldDn)).to.deep.equal([other]);
      expect(await membersOf(renamedDn)).to.deep.equal([other]);
    });

    it('are put back by DN when recorded without an identifier', async () => {
      // The directory dates to the second
      await trashMember(1100);
      await forgetIds();
      expect(await restore()).to.deep.equal({ restored: userDn });
      expect(await membersOf(heldDn)).to.include(userDn);
    });

    it('recorded without one, skip a group created after the delete', async () => {
      await trashMember();
      await forgetIds();
      await server.ldap.system.delete(heldDn);
      // At once: the same second as the delete tells nothing
      await createGroup([other]);
      // A later write to the trashed entry does not change when it was deleted
      await new Promise(resolve => setTimeout(resolve, 1100));
      await server.ldap.system.modify(trashDn, { replace: { sn: 'Later' } });
      expect(await restore()).to.deep.equal(missing);
      expect(await membersOf(heldDn)).to.deep.equal([other]);
    });

    it('recorded without one, leave alone a group in the trash', async () => {
      await trashMember();
      const trashed = `cn=${heldCn},${trashBase}`;
      await server.ldap.system.move(heldDn, trashed);
      try {
        await rewrite(({ attribute }) => ({ attribute, dn: trashed }));
        expect(await restore()).to.deep.equal({
          restored: userDn,
          missingReferences: [{ attribute: 'member', dn: trashed }],
        });
        expect(await membersOf(trashed)).to.deep.equal([other]);
      } finally {
        await server.ldap.system.delete(trashed);
      }
    });

    it('do not prevent a restore when they cannot be looked up', async () => {
      await trashMember();
      const search = server.ldap.system.search;
      server.ldap.system.search = ((options, at) =>
        at === heldDn || String(options.filter).includes('entryUUID')
          ? Promise.reject(new Error('directory unavailable'))
          : search(options, at)) as typeof search;
      try {
        const res = await request.post(`/api/v1/trash/${trashId}/restore`);
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        // Counted: whether the caller may read the group is not known either
        expect(res.body).to.deep.equal({
          restored: userDn,
          otherMissingReferences: 1,
        });
      } finally {
        server.ldap.system.search = search;
      }
    });
  });

  describe('a slot another delete took since it was judged', () => {
    /** Another entry with the same DN, filed there as a delete would */
    const occupy = async (remove: () => Promise<unknown>): Promise<void> => {
      await remove();
      await server.ldap.system.add(trashDn, {
        objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
        cn: 'Another organization’s',
        sn: 'Occupant',
        uid,
        description: encodeTrashMetadata(userDn, new Date()),
      });
    };
    const occupant = async (): Promise<unknown> =>
      (
        (await server.ldap.system.search(
          { paged: false, scope: 'base', attributes: ['sn'] },
          trashDn
        )) as SearchResult
      ).searchEntries[0]?.sn;

    /** Run `between` right before the API's next write of this kind */
    const before = async (
      method: 'move' | 'delete',
      between: (remove: () => Promise<unknown>) => Promise<void>,
      run: () => Promise<void>
    ): Promise<void> => {
      const ldap = server.ldap as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >;
      const original = ldap[method];
      const remove = server.ldap.delete.bind(server.ldap);
      ldap[method] = async (...args) => {
        ldap[method] = original;
        await between(() => remove(trashDn));
        return original.apply(server.ldap, args);
      };
      try {
        await run();
      } finally {
        ldap[method] = original;
      }
    };

    it('is not restored: 409, and nothing moves', async () => {
      await createUser();
      await server.ldap.delete(userDn);
      await before('move', occupy, async () => {
        const res = await request.post(`/api/v1/trash/${trashId}/restore`);
        expect(res.status, JSON.stringify(res.body)).to.equal(409);
      });
      expect(await occupant()).to.equal('Occupant');
      const back = await server.ldap
        .search({ paged: false }, userDn)
        .then(() => true)
        .catch(() => false);
      expect(back, 'nothing at the original DN').to.equal(false);
    });

    it('is not purged: 409, and nothing is deleted', async () => {
      await createUser();
      await server.ldap.delete(userDn);
      await before('delete', occupy, async () => {
        const res = await request.delete(`/api/v1/trash/${trashId}`);
        expect(res.status, JSON.stringify(res.body)).to.equal(409);
      });
      expect(await occupant()).to.equal('Occupant');
    });

    it('is not purged by the retention of the entry it replaced', async () => {
      await createUser();
      await server.ldap.delete(userDn);
      await withRetention(-60_000, () =>
        before('delete', occupy, () =>
          (server.loadedPlugins.trash as TrashPlugin).purgeExpired()
        )
      );
      expect(await occupant()).to.equal('Occupant');
    });
  });

  it('touches nothing whose recorded links cannot be read', async () => {
    await createUser();
    await server.ldap.delete(userDn);
    const get = storage.store.get.bind(storage.store);
    storage.store.get = () => Promise.reject(new Error('store unavailable'));
    try {
      const res = await request.get('/api/v1/trash');
      expect(res.status).to.equal(200);
      expect(
        (res.body.entries as { id: string }[]).map(entry => entry.id)
      ).to.not.include(trashId);
      const restore = await request.post(`/api/v1/trash/${trashId}/restore`);
      expect(restore.status).to.equal(503);
      const purge = await request.delete(`/api/v1/trash/${trashId}`);
      expect(purge.status).to.equal(503);
    } finally {
      storage.store.get = get;
    }
    expect(await inTrash()).to.equal(true);
  });

  it('touches nothing whose recorded links are corrupt', async () => {
    await createUser();
    await server.ldap.delete(userDn);
    await storage.store.set(
      TRASH_SNAPSHOT_NAMESPACE,
      normalizeDn(trashDn),
      '{"references":',
      Date.now() + 60_000
    );
    const restore = await request.post(`/api/v1/trash/${trashId}/restore`);
    expect(restore.status).to.equal(503);
    const purge = await request.delete(`/api/v1/trash/${trashId}`);
    expect(purge.status).to.equal(503);
    expect(await inTrash()).to.equal(true);
  });

  it('warns once about an entry it cannot judge, however often it is listed', async () => {
    await createUser();
    await server.ldap.delete(userDn);
    const record = [TRASH_SNAPSHOT_NAMESPACE, normalizeDn(trashDn)] as const;
    const kept = (await storage.store.get(...record))!;
    const warn = server.logger.warn;
    const said: string[] = [];
    server.logger.warn = ((message: string) => {
      if (message.includes(trashDn)) said.push(message);
      return server.logger;
    }) as typeof warn;
    const listWith = async (value: string): Promise<void> => {
      await storage.store.set(...record, value, Date.now() + 60_000);
      for (let i = 0; i < 3; i++) await request.get('/api/v1/trash');
    };
    try {
      // Judged first: the tests before may have warned about this slot
      await listWith(kept);
      await listWith('{');
      expect(said).to.have.length(1);
      // Readable again, then not: a new failure
      await listWith(kept);
      await listWith('{');
      expect(said).to.have.length(2);
    } finally {
      server.logger.warn = warn;
    }
  });

  it('refuses an id naming anything but an entry of the trash', async () => {
    const res = await request.delete(`/api/v1/trash/uid=${uid},ou=users`);
    expect(res.status).to.equal(400);
  });

  const inTrash = (): Promise<boolean> =>
    server.ldap
      .search({ paged: false }, trashDn)
      .then(() => true)
      .catch(() => false);

  const withRetention = async (
    ms: number,
    run: () => Promise<void>
  ): Promise<void> => {
    const trash = server.loadedPlugins.trash as unknown as {
      retentionMs: number;
    };
    const kept = trash.retentionMs;
    trash.retentionMs = ms;
    try {
      await run();
    } finally {
      trash.retentionMs = kept;
    }
  };

  it('purges, past its retention, an entry filed under its container', async () => {
    await createUser();
    await server.ldap.delete(userDn);
    await withRetention(-60_000, () =>
      (server.loadedPlugins.trash as TrashPlugin).purgeExpired()
    );
    expect(await inTrash(), 'the expired entry is purged').to.equal(false);
  });

  it('keeps, within its retention, an entry carrying a planted old date', async () => {
    await createUser();
    await server.ldap.modify(userDn, {
      add: { description: encodeTrashMetadata(userDn, new Date('2000-01-01')) },
    });
    await server.ldap.delete(userDn);
    await (server.loadedPlugins.trash as TrashPlugin).purgeExpired();
    expect(await inTrash(), 'the planted date is not believed').to.equal(true);

    const listed = (
      (await request.get('/api/v1/trash')).body.entries as {
        id: string;
        deletedAt?: string;
      }[]
    ).find(entry => entry.id === trashId);
    expect(
      Date.now() - Date.parse(listed!.deletedAt!),
      'deletedAt is when the entry entered the trash'
    ).to.be.below(5 * 60_000);
  });

  it('restores to where the entry was, not where a planted line says', async () => {
    const elsewhere = `uid=${uid},ou=planted,${base}`;
    await createUser();
    await server.ldap.modify(userDn, {
      add: { description: encodeTrashMetadata(elsewhere, new Date()) },
    });
    await server.ldap.delete(userDn);

    const listed = (
      (await request.get('/api/v1/trash')).body.entries as {
        id: string;
        originalDn: string;
      }[]
    ).find(entry => entry.id === trashId);
    expect(listed?.originalDn).to.equal(userDn);
    const res = await request.post(`/api/v1/trash/${trashId}/restore`);
    expect(res.status).to.equal(200);
    expect(res.body).to.have.property('restored', userDn);
  });

  it('serves no origin from a planted line alone', async () => {
    const trash = server.loadedPlugins.trash as unknown as {
      addMetadata: boolean;
    };
    trash.addMetadata = false;
    try {
      await createUser();
      await server.ldap.modify(userDn, {
        add: {
          description: encodeTrashMetadata(
            `uid=${uid},ou=planted,${base}`,
            new Date()
          ),
        },
      });
      await server.ldap.delete(userDn);
    } finally {
      trash.addMetadata = true;
    }
    expect(await inTrash()).to.equal(true);
    const ids = (
      (await request.get('/api/v1/trash')).body.entries as { id: string }[]
    ).map(entry => entry.id);
    expect(ids).to.not.include(trashId);
    const res = await request.post(`/api/v1/trash/${trashId}/restore`);
    expect(res.status).to.equal(404);
  });

  it('lists what it restores, under a judge refusing operational attributes', async () => {
    class OperationalGuard extends DmPlugin {
      name = 'operationalGuard';
      roles: Role[] = ['authz'];
      hooks: Hooks = {
        ldapaddrequest: ([dn, entry, req]) => {
          if (
            Object.keys(entry).some(k =>
              /^(modifytimestamp|entryuuid|hassubordinates)$/i.test(k)
            )
          )
            throw new AuthzRefusedError('operational attribute');
          return [dn, entry, req];
        },
      };
    }
    await createUser();
    await server.ldap.delete(userDn);
    await server.registerPlugin(
      'operationalGuard',
      new OperationalGuard(server)
    );
    const ids = (
      (await request.get('/api/v1/trash')).body.entries as { id: string }[]
    ).map(entry => entry.id);
    expect(ids).to.include(trashId);
    const res = await request.post(`/api/v1/trash/${trashId}/restore`);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
  });

  it('answers 404 for an unknown trashed entry', async () => {
    const restore = await request.post('/api/v1/trash/uid=nobody-here/restore');
    expect(restore.status).to.equal(404);
    const purge = await request.delete('/api/v1/trash/uid=nobody-here');
    expect(purge.status).to.equal(404);
  });

  it('refuses a restore when the identifier is already taken, naming the field', async () => {
    await createUser();
    await server.ldap.delete(userDn);
    // Recreate an entry at the original DN behind the trash's back
    await createUser();

    const res = await request.post(`/api/v1/trash/${trashId}/restore`);
    expect(res.status).to.equal(409);
    expect(res.body).to.include({
      code: 'unique',
      attribute: 'uid',
      value: uid,
    });
  });

  it("restores the entry's own description, not the trash metadata", async () => {
    await server.ldap.add(userDn, {
      objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
      cn: 'Trash API User',
      sn: 'User',
      uid,
      mail: `${uid}@test.org`,
      description: 'An ordinary note',
    });
    await server.ldap.delete(userDn);

    const res = await request.post(`/api/v1/trash/${trashId}/restore`);
    expect(res.status).to.equal(200);
    const back = await server.ldap.search(
      { paged: false, scope: 'base', attributes: ['description'] },
      userDn
    );
    // @ts-expect-error the search result is typed as a full entry
    const description = back.searchEntries[0].description;
    expect(String(description)).to.equal('An ordinary note');
  });

  it('lists the display name, kind and mail', async () => {
    await server.ldap.add(userDn, {
      objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
      cn: 'Trash API User',
      sn: 'User',
      uid,
      displayName: 'Jane Doe',
      mail: `${uid}@test.org`,
    });
    await server.ldap.delete(userDn);

    const res = await request.get('/api/v1/trash');
    expect(res.status).to.equal(200);
    const found = (
      res.body.entries as {
        id: string;
        kind?: string;
        displayName?: string;
        mail?: string;
        deletedAt?: string;
      }[]
    ).find(entry => entry.id === trashId);
    expect(found, 'the trashed entry is listed').to.exist;
    expect(found!.kind).to.equal('account');
    expect(found!.displayName).to.equal('Jane Doe');
    expect(found!.mail).to.equal(`${uid}@test.org`);
    expect(found!.deletedAt, 'deletedAt comes from the metadata').to.be.a(
      'string'
    );
  });
});
