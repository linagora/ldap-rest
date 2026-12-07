import { expect } from 'chai';
import type { Request } from 'express';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import TrashPlugin from '../../../src/plugins/ldap/trash';
import TrashApi from '../../../src/plugins/ldap/trashApi';

/**
 * The trash origin kept in a server-only attribute (--trash-metadata-attribute)
 * rather than in the user-writable `description`.
 */
describe('Trash origin in a server-only attribute', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;

  const base = process.env.DM_LDAP_BASE as string;
  const trashBase = `ou=trash,${base}`;
  const uid = `trashmeta${Date.now()}`;
  const userDn = `uid=${uid},ou=users,${base}`;
  const trashDn = `uid=${uid},${trashBase}`;
  const victimDn = `uid=victim${Date.now()},ou=users,${base}`;
  // inetOrgPerson may hold it; `person` alone may not.
  const ATTR = 'carLicense';
  const ATTR_OID = '2.16.840.1.113730.3.1.1';
  // Any request: the guard refuses a write made on behalf of a client.
  const client = {} as Request;

  const previous: Record<string, string | undefined> = {};

  before(async function () {
    if (!process.env.DM_LDAP_DN || !process.env.DM_LDAP_PWD || !base) {
      console.warn('Skipping trash metadata tests: LDAP not configured');
      this.skip();
      return;
    }
    this.timeout(15000);
    for (const key of [
      'DM_TRASH_BASE',
      'DM_TRASH_WATCHED_BASES',
      'DM_TRASH_PURGE_INTERVAL',
      'DM_TRASH_METADATA_ATTRIBUTE',
    ])
      previous[key] = process.env[key];
    process.env.DM_TRASH_BASE = trashBase;
    process.env.DM_TRASH_WATCHED_BASES = `ou=users,${base}`;
    process.env.DM_TRASH_PURGE_INTERVAL = '0';
    process.env.DM_TRASH_METADATA_ATTRIBUTE = ATTR;

    server = new DM();
    await server.ready;
    await server.registerPlugin('trash', new TrashPlugin(server));
    await server.registerPlugin('trashApi', new TrashApi(server));
    request = supertest(server.app);
  });

  after(async function () {
    this.timeout(10000);
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });

  afterEach(async () => {
    // As the server: a system delete is not moved to the trash
    for (const dn of [userDn, trashDn, `uid=${uid}x,ou=users,${base}`])
      await server?.ldap.system.delete(dn).catch(() => undefined);
  });

  const read = async (dn: string): Promise<Record<string, unknown>> => {
    const res = (await server.ldap.system.search(
      { paged: false, scope: 'base', attributes: ['*'] },
      dn
    )) as { searchEntries: Record<string, unknown>[] };
    return res.searchEntries[0];
  };

  const valuesOf = (entry: Record<string, unknown>, name: string): string[] => {
    const key = Object.keys(entry).find(
      k => k.toLowerCase() === name.toLowerCase()
    );
    if (!key) return [];
    const value = entry[key];
    return (Array.isArray(value) ? value : [value]).map(String);
  };

  const createUser = async (
    extra: Record<string, string | string[]> = {}
  ): Promise<void> => {
    await server.ldap.add(userDn, {
      objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
      cn: 'Trash Meta',
      sn: 'Meta',
      uid,
      ...extra,
    });
  };

  it('writes the origin to the attribute, not to description', async () => {
    await createUser();
    await server.ldap.delete(userDn);
    const trashed = await read(trashDn);
    expect(valuesOf(trashed, ATTR)).to.have.lengthOf(1);
    expect(valuesOf(trashed, ATTR)[0]).to.match(
      new RegExp(`^Deleted on \\S+ from ${userDn}$`)
    );
    expect(valuesOf(trashed, 'description')).to.deep.equal([]);
  });

  it('refuses a client write to the attribute, under any name, with 403', async () => {
    await createUser();
    for (const name of [ATTR, ATTR.toUpperCase(), ATTR_OID]) {
      const err = await server.ldap
        .modify(
          userDn,
          { replace: { [name]: `Deleted on x from ${victimDn}` } },
          client
        )
        .then(() => undefined)
        .catch((e: unknown) => e as { statusCode?: number });
      expect(err, `modify naming ${name}`).to.exist;
      expect(err!.statusCode, `modify naming ${name}`).to.equal(403);
    }
    const deleting = await server.ldap
      .modify(userDn, { delete: [ATTR] }, client)
      .then(() => undefined)
      .catch((e: unknown) => e as { statusCode?: number });
    expect(deleting?.statusCode).to.equal(403);

    const adding = await server.ldap
      .add(
        `uid=${uid}x,ou=users,${base}`,
        {
          objectClass: [
            'inetOrgPerson',
            'organizationalPerson',
            'person',
            'top',
          ],
          cn: 'x',
          sn: 'x',
          uid: `${uid}x`,
          [ATTR]: `Deleted on x from ${victimDn}`,
        },
        client
      )
      .then(() => undefined)
      .catch((e: unknown) => e as { statusCode?: number });
    expect(adding?.statusCode).to.equal(403);
    expect(valuesOf(await read(userDn), ATTR)).to.deep.equal([]);
  });

  it('lets an ordinary client write through', async () => {
    await createUser();
    await server.ldap.modify(userDn, { replace: { title: 'ok' } }, client);
    expect(valuesOf(await read(userDn), 'title')).to.deep.equal(['ok']);
  });

  it('restores to the real origin whatever description says', async () => {
    // Planted on the live entry, then again on the trashed one (as a direct
    // LDAP write could): neither may redirect the restore.
    await createUser({
      description: `Deleted on 2020-01-01T00:00:00.000Z from ${victimDn}`,
    });
    await server.ldap.delete(userDn);
    expect(valuesOf(await read(trashDn), 'description')).to.deep.equal([]);
    await server.ldap.system.modify(trashDn, {
      add: {
        description: `Deleted on 2020-01-01T00:00:00.000Z from ${victimDn}`,
      },
    });

    const listed = await request.get('/api/v1/trash');
    const found = (
      listed.body.entries as { id: string; originalDn: string }[]
    ).find(entry => entry.id === `uid=${uid}`);
    expect(found?.originalDn).to.equal(userDn);

    const res = await request.post(`/api/v1/trash/uid=${uid}/restore`);
    expect(res.status).to.equal(200);
    expect(res.body).to.have.property('restored', userDn);
    // The trash takes its stamp back off the restored entry
    expect(valuesOf(await read(userDn), ATTR)).to.deep.equal([]);
  });

  it('falls back to description where the schema refuses the attribute', async () => {
    // `person` alone does not allow carLicense: without the fallback the
    // trashed entry would carry no origin and could not be restored.
    const personDn = `cn=${uid}p,ou=users,${base}`;
    const personTrashDn = `cn=${uid}p,${trashBase}`;
    try {
      await server.ldap.add(personDn, {
        objectClass: ['person', 'top'],
        cn: `${uid}p`,
        sn: 'Meta',
      });
      await server.ldap.delete(personDn);
      const trashed = await read(personTrashDn);
      expect(valuesOf(trashed, ATTR)).to.deep.equal([]);
      expect(valuesOf(trashed, 'description')).to.have.lengthOf(1);
      expect(valuesOf(trashed, 'description')[0]).to.match(
        new RegExp(`^Deleted on \\S+ from ${personDn}$`)
      );
    } finally {
      for (const dn of [personDn, personTrashDn])
        await server.ldap.system.delete(dn).catch(() => undefined);
    }
  });
});
