import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect } from 'chai';
import type { Request } from 'express';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import type {
  AttributesList,
  SearchResult,
} from '../../../src/lib/ldapActions';
import LdapGroups from '../../../src/plugins/ldap/groups';
import OnLdapChange from '../../../src/plugins/ldap/onChange';
import Scim from '../../../src/plugins/scim/scim';
import TwakeLifecycleEvents from '../../../src/plugins/twake/lifecycleEvents';
import TwakeInstances from '../../../src/plugins/twake/instances';
import TwakeTombstone from '../../../src/plugins/twake/tombstone';
import { waitFor } from '../../helpers/waitFor';

const LDAP_BASE = process.env.DM_LDAP_BASE as string;
const USERS = `ou=users,${LDAP_BASE}`;
const ORG = `ou=ts-org,${USERS}`;
const GROUPS = process.env.DM_LDAP_GROUP_BASE as string;

class StubRabbitMq {
  name = 'rabbitmq';
  published: { routingKey: string; message: Record<string, string> }[] = [];
  async getRawClient(): Promise<object> {
    return {};
  }
  async publish(
    _exchange: string,
    routingKey: string,
    message: Record<string, string>
  ): Promise<void> {
    this.published.push({ routingKey, message });
  }
}

describe('Twake tombstone plugin', function () {
  let dm: DM;
  let plugin: TwakeTombstone;
  let groups: LdapGroups;
  let rabbit: StubRabbitMq;
  let raw: DM;
  let handled: { dn: string; done: Promise<unknown>; args: unknown[] }[] = [];
  /** What ldapaddafter subscribers are handed, as core/twake/instances is */
  let added: { dn: string; entry: AttributesList }[] = [];

  const flat = (name: string): string => `uid=${name},${USERS}`;
  const nested = (name: string): string => `uid=${name},${ORG}`;

  const count = (dn: string): number =>
    handled.filter(h => h.dn.toLowerCase() === dn.toLowerCase()).length;

  /**
   * Wait until the events plugin has handled `n` changes of `dn` since the
   * test began, and finished publishing for them.
   */
  async function seen(dn: string, n = 1): Promise<void> {
    await waitFor(() => count(dn) >= n, { what: `${n} change(s) of ${dn}` });
    await Promise.all(
      handled
        .filter(h => h.dn.toLowerCase() === dn.toLowerCase())
        .map(h => h.done)
    );
  }

  async function add(
    dn: string,
    extra: Record<string, string> = {}
  ): Promise<void> {
    const uid = dn.split(',')[0].slice(4);
    await dm.ldap.add(dn, {
      objectClass: ['top', 'inetOrgPerson', 'organizationalPerson', 'person'],
      cn: uid,
      sn: uid,
      uid,
      mail: `${uid}@example.org`,
      mobile: '+33600000000',
      ...extra,
    });
  }

  async function read(dn: string): Promise<AttributesList | undefined> {
    try {
      const res = (await dm.ldap.search(
        { scope: 'base', paged: false, attributes: ['*', 'carLicense'] },
        dn
      )) as SearchResult;
      return res.searchEntries[0] as AttributesList;
    } catch {
      return undefined;
    }
  }

  async function members(): Promise<string[]> {
    const group = (await groups.searchGroupsByName('ts-group'))['ts-group'];
    return ([] as string[]).concat((group?.member as string[]) || []);
  }

  before(async () => {
    dm = new DM();
    Object.assign(dm.config, {
      twake_lifecycle_lock_attribute: 'carLicense',
      twake_lifecycle_lock_value: 'L',
      twake_lifecycle_deleted_attribute: 'employeeType',
      twake_lifecycle_deleted_value: 'deleted',
      twake_lifecycle_deleted_at_attribute: 'roomNumber',
      twake_lifecycle_reason_attribute: 'businessCategory',
      twake_lifecycle_rules: JSON.stringify([
        {
          dn: `^uid=(?<id>[^,]+),(?:ou=(?<org>ts-org),)?${USERS}$`,
          exchange: 'accounts',
          payload: {
            id: '$dn.id',
            org: '$dn.org',
            reason: '$businessCategory',
            deletedAt: '$roomNumber',
          },
          events: { created: 'created', deleted: 'deleted' },
        },
      ]),
      twake_tombstone_dn: [
        `^uid=ts-[^,]+,${USERS}$`,
        `^uid=[^,]+,${ORG}$`,
        `^uid=ts-[^,]+,ou=A\\\\2CB,${LDAP_BASE}$`,
      ],
      twake_tombstone_reasons: ['deleted', 'user_request', 'violation'],
      twake_tombstone_clear_attributes: ['mobile', 'telephoneNumber'],
      twake_tombstone_erase_min_age: 3600,
      rabbitmq_url: 'amqp://stub',
      scim_user_base: USERS,
      scim_user_lock_attribute: 'carLicense',
      scim_user_lock_value: 'L',
      group_schema: '',
    });
    await dm.ready;
    raw = new DM();
    await raw.ready;
    await dm.ldap
      .add(ORG, { objectClass: ['top', 'organizationalUnit'], ou: 'ts-org' })
      .catch(() => undefined);
    rabbit = new StubRabbitMq();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    dm.loadedPlugins['rabbitmq'] = rabbit as any;
    await dm.registerPlugin('core/ldap/onChange', new OnLdapChange(dm));
    const events = new TwakeLifecycleEvents(dm);
    // Count the events plugin's work, so a test waits for it rather than for
    // a guessed delay.
    const entryChange = events.hooks.onLdapEntryChange!;
    events.hooks.onLdapEntryChange = (dn, ...args) => {
      const done = Promise.resolve(entryChange(dn, ...args));
      handled.push({ dn, done, args });
      return done;
    };
    const replay = events.hooks.twakedeletionreplay!;
    events.hooks.twakedeletionreplay = (dn, ...args) => {
      const done = Promise.resolve(replay(dn, ...args));
      handled.push({ dn, done, args });
      return done;
    };
    await dm.registerPlugin('core/twake/lifecycleEvents', events);
    plugin = new TwakeTombstone(dm);
    await dm.registerPlugin('core/twake/tombstone', plugin);
    // Registered after the tombstone on purpose: afterLoad has to put the
    // tombstone back at the end of the delete chain.
    groups = new LdapGroups(dm);
    await dm.registerPlugin('core/ldap/groups', groups);
    await dm.registerPlugin('core/scim', new Scim(dm));
    plugin.afterLoad();
    dm.hookBus.subscribe('ldapaddafter', (dn, entry) => {
      added.push({ dn, entry });
    });
  });

  beforeEach(() => {
    rabbit.published = [];
    handled = [];
    added = [];
  });

  // Cleanup through a server that loads no plugin: it deletes for real and
  // nothing hears it.
  const cleanup = async (...dns: string[]): Promise<void> => {
    for (const dn of dns) await raw.ldap.delete(dn).catch(() => undefined);
  };

  afterEach(async () => {
    await cleanup(
      `cn=ts-group,${GROUPS}`,
      flat('ts-alice'),
      flat('ts-dave'),
      flat('plain-bob'),
      nested('carol')
    );
  });

  after(async () => {
    await cleanup(ORG);
  });

  describe('delete', () => {
    for (const [layout, dnOf] of [
      ['flat', () => flat('ts-alice')],
      ['nested', () => nested('carol')],
    ] as const) {
      it(`writes a tombstone for a ${layout} entry`, async () => {
        const dn = dnOf();
        await add(dn);
        await dm.ldap.delete(dn);
        const entry = await read(dn);
        expect(entry).to.include({
          employeeType: 'deleted',
          businessCategory: 'deleted',
          carLicense: 'L',
        });
        expect(entry).not.to.have.property('mobile');
        const at = Date.parse(entry?.roomNumber as string);
        expect(Date.now() - at).to.be.below(60000);
      });
    }

    it('writes a tombstone whatever spelling of the DN the delete gives', async () => {
      const stored = flat('ts-alice');
      // The directory names one entry; the expression was written for one
      // spelling of it
      const spellings = [
        stored,
        stored.toUpperCase(),
        stored.replace(/,/g, ', '),
        stored.replace(/,/g, ' , '),
        stored.replace('ts-alice', 't\\73-alice'),
        stored.replace('uid=', 'uid = '),
      ];
      try {
        for (const dn of spellings) {
          await add(stored);
          await dm.ldap.delete(dn);
          expect(await read(stored), dn).to.include({
            employeeType: 'deleted',
          });
          await cleanup(stored);
        }
      } finally {
        await cleanup(stored);
      }
    });

    it('keeps a tombstone when deleted under another spelling', async () => {
      const dn = flat('ts-alice');
      await add(dn);
      await dm.ldap.delete(dn);
      const tombstone = await read(dn);
      expect(tombstone).to.include({ employeeType: 'deleted' });
      await dm.ldap.delete(dn.replace(/,/g, ' , '));
      expect(await read(dn)).to.include({
        employeeType: 'deleted',
        roomNumber: tombstone?.roomNumber,
      });
    });

    it('writes a tombstone for an expression written with \\2C under spaced RDNs', async () => {
      // The expression matches the stored spelling only; the client writes
      // spaces around the commas, which normalizeDn folds but turns \2C into \,
      const branch = `ou=A\\2CB,${LDAP_BASE}`;
      const dn = `uid=ts-carol,${branch}`;
      try {
        await dm.ldap.add(branch, {
          objectClass: ['top', 'organizationalUnit'],
          ou: 'A,B',
        });
        await add(dn);
        await dm.ldap.delete(
          `uid=ts-carol , ou=A\\2CB , ${LDAP_BASE.replace(/,/g, ' , ')}`
        );
        expect(await read(dn)).to.include({ employeeType: 'deleted' });
      } finally {
        await cleanup(dn, branch);
      }
    });

    it('answers 400 for a DN the directory cannot parse', async () => {
      let error: unknown;
      await dm.ldap.delete(`uid=pl\\qain,${USERS}`).catch(e => (error = e));
      expect(error).to.have.property('statusCode', 400);
    });

    it('deletes an entry no pattern matches', async () => {
      await add(flat('plain-bob'));
      await dm.ldap.delete(flat('plain-bob'));
      expect(await read(flat('plain-bob'))).to.equal(undefined);
    });

    it('records the reason given in the header', async () => {
      await add(flat('ts-alice'));
      await dm.ldap.delete(flat('ts-alice'), {
        headers: { 'x-deletion-reason': 'violation' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      expect(await read(flat('ts-alice'))).to.have.property(
        'businessCategory',
        'violation'
      );
    });

    it('refuses a reason it does not know', async () => {
      await add(flat('ts-alice'));
      let error: unknown;
      await dm.ldap
        .delete(flat('ts-alice'), {
          headers: { 'x-deletion-reason': 'boredom' },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any)
        .catch(e => (error = e));
      expect(error).to.have.property('statusCode', 400);
      expect(await read(flat('ts-alice'))).not.to.have.property('employeeType');
    });

    it('records the reason given to tombstone()', async () => {
      await add(flat('ts-alice'));
      await plugin.tombstone(flat('ts-alice'), 'user_request');
      expect(await read(flat('ts-alice'))).to.have.property(
        'businessCategory',
        'user_request'
      );
    });

    it('publishes deleted once, and again on a second delete with the same date', async () => {
      const dn = flat('ts-alice');
      await add(dn);
      await seen(dn);
      rabbit.published = [];
      await dm.ldap.delete(dn);
      await seen(dn, 2);
      const first = (await read(dn))?.roomNumber;
      await dm.ldap.delete(dn);
      await seen(dn, 3);
      expect(rabbit.published.map(p => p.routingKey)).to.deep.equal([
        'deleted',
        'deleted',
      ]);
      expect(rabbit.published[1].message).to.deep.equal({
        id: 'ts-alice',
        reason: 'deleted',
        deletedAt: new Date(first as string).toISOString(),
      });
      expect(rabbit.published[1].message).to.deep.equal(
        rabbit.published[0].message
      );
      expect((await read(dn))?.roomNumber).to.equal(first);
    });

    it('announces the tombstone as the request that deleted it', async () => {
      const dn = flat('ts-alice');
      await add(dn);
      await seen(dn);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await dm.ldap.delete(dn, { user: 'jdoe', headers: {} } as any);
      await seen(dn, 2);
      const [, , context] = handled[handled.length - 1].args;
      expect(context).to.include({ actor: 'jdoe' });
    });

    it('keeps the tombstone in its groups', async () => {
      await add(flat('ts-alice'));
      await add(flat('plain-bob'));
      await groups.addGroup('ts-group', [flat('ts-alice'), flat('plain-bob')]);
      await dm.ldap.delete(flat('ts-alice'));
      await seen(flat('ts-alice'), 2);
      expect(await members()).to.include(flat('ts-alice'));
    });

    it('does not tombstone a delete another plugin refuses', async () => {
      await add(flat('ts-alice'));
      const refuse = async (): Promise<never> => {
        throw new Error('refused');
      };
      dm.hookBus.insert('ldapdeleterequest', refuse, 0);
      try {
        await dm.ldap.delete(flat('ts-alice')).catch(() => undefined);
      } finally {
        dm.hookBus.unsubscribe('ldapdeleterequest', refuse);
      }
      expect(await read(flat('ts-alice'))).not.to.have.property('employeeType');
    });
  });

  describe('modify', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const caller = { user: 'jdoe', headers: {} } as any as Request;

    const refused = async (write: Promise<unknown>): Promise<void> => {
      let error: unknown;
      await write.catch((err: unknown) => (error = err));
      expect(error).to.have.property('statusCode', 403);
    };

    it("refuses a caller's modify that marks an entry deleted", async () => {
      await add(flat('ts-alice'));
      await refused(
        dm.ldap.modify(
          flat('ts-alice'),
          { replace: { employeeType: 'deleted' } },
          caller
        )
      );
      await refused(
        dm.ldap.modify(
          flat('ts-alice'),
          { add: { 'EmployeeType;binary': ['deleted'] } },
          caller
        )
      );
      expect(await read(flat('ts-alice'))).not.to.have.property('employeeType');
    });

    it('lets a caller write these attributes on a live account', async () => {
      await add(flat('ts-alice'));
      await dm.ldap.modify(
        flat('ts-alice'),
        { replace: { employeeType: 'contractor', roomNumber: 'B12' } },
        caller
      );
      expect(await read(flat('ts-alice'))).to.include({
        employeeType: 'contractor',
        roomNumber: 'B12',
      });
    });

    it("refuses a caller's modify that revives a tombstone", async () => {
      await add(flat('ts-alice'));
      await dm.ldap.delete(flat('ts-alice'), caller);
      await refused(
        dm.ldap.modify(flat('ts-alice'), { delete: ['EmployeeType'] }, caller)
      );
      await refused(
        dm.ldap.modify(
          flat('ts-alice'),
          { delete: ['employeeType;binary'] },
          caller
        )
      );
      await refused(
        dm.ldap.modify(
          flat('ts-alice'),
          { delete: { businessCategory: 'deleted' } },
          caller
        )
      );
      await refused(
        dm.ldap.modify(
          flat('ts-alice'),
          { replace: { roomNumber: '2020-01-01T00:00:00.000Z' } },
          caller
        )
      );
      expect(await read(flat('ts-alice'))).to.include({
        employeeType: 'deleted',
        businessCategory: 'deleted',
      });
    });

    it('lets a caller lock an account and write its other attributes', async () => {
      await add(flat('ts-alice'));
      await dm.ldap.modify(
        flat('ts-alice'),
        { replace: { carLicense: 'L', sn: 'Locked' } },
        caller
      );
      expect(await read(flat('ts-alice'))).to.include({
        carLicense: 'L',
        sn: 'Locked',
      });
    });

    it('leaves an entry no pattern matches alone', async () => {
      await add(flat('plain-bob'));
      await dm.ldap.modify(
        flat('plain-bob'),
        { replace: { employeeType: 'deleted' } },
        caller
      );
      expect(await read(flat('plain-bob'))).to.include({
        employeeType: 'deleted',
      });
    });
  });

  describe('rename', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const caller = { user: 'jdoe', headers: {} } as any as Request;

    const refused = async (write: Promise<unknown>): Promise<void> => {
      let error: unknown;
      await write.catch((err: unknown) => (error = err));
      expect(error).to.have.property('statusCode', 403);
    };

    it('refuses to rename a tombstone, in or out of the expressions', async () => {
      await add(flat('ts-alice'));
      await dm.ldap.delete(flat('ts-alice'), caller);
      // Out of the expressions, a plain modify would revive it unguarded
      await refused(
        dm.ldap.rename(flat('ts-alice'), flat('plain-bob'), caller)
      );
      await refused(dm.ldap.rename(flat('ts-alice'), flat('ts-dave'), caller));
      expect(await read(flat('ts-alice'))).to.include({
        employeeType: 'deleted',
      });
      expect(await read(flat('plain-bob'))).to.equal(undefined);
    });

    it('refuses to bring the deleted value into the expressions', async () => {
      await add(flat('plain-bob'));
      await dm.ldap.modify(
        flat('plain-bob'),
        { replace: { employeeType: 'deleted' } },
        caller
      );
      await refused(dm.ldap.rename(flat('plain-bob'), flat('ts-dave'), caller));
      expect(await read(flat('ts-dave'))).to.equal(undefined);
      expect(await read(flat('plain-bob'))).to.include({
        employeeType: 'deleted',
      });
    });

    it('lets a caller rename a live account', async () => {
      await add(flat('ts-alice'), { employeeType: 'contractor' });
      await dm.ldap.rename(flat('ts-alice'), flat('ts-dave'), caller);
      expect(await read(flat('ts-dave'))).to.include({
        employeeType: 'contractor',
      });
      expect(await read(flat('ts-alice'))).to.equal(undefined);
    });
  });

  describe('erase', () => {
    beforeEach(async () => {
      await add(flat('ts-alice'));
      await add(flat('plain-bob'));
      await groups.addGroup('ts-group', [flat('ts-alice'), flat('plain-bob')]);
      await dm.ldap.delete(flat('ts-alice'));
      await seen(flat('ts-alice'), 2);
      rabbit.published = [];
    });

    it('refuses a recent deletion unless forced', async () => {
      let error: unknown;
      await plugin.erase(flat('ts-alice')).catch(e => (error = e));
      expect(error).to.have.property('statusCode', 409);
      expect(await read(flat('ts-alice'))).to.not.equal(undefined);
    });

    it('refuses a deletion date it cannot read unless forced', async () => {
      // `new Date()` reads `foo 1` as 2001-01-01, and a zone-less Unix
      // timestamp reads as a year: both older than the minimum age
      for (const value of ['foo 1', '1712011200']) {
        await dm.ldap.modify(flat('ts-alice'), {
          replace: { roomNumber: value },
        });
        let error: unknown;
        await plugin.erase(flat('ts-alice')).catch(e => (error = e));
        expect(error, value).to.have.property('statusCode', 409);
        expect((error as Error).message).to.match(/no readable deletion date/);
        expect(await read(flat('ts-alice'))).to.not.equal(undefined);
      }
      await plugin.erase(flat('ts-alice'), { force: true });
      expect(await read(flat('ts-alice'))).to.equal(undefined);
    });

    it('erases an old enough deletion, with its memberships, publishing nothing', async () => {
      await dm.ldap.modify(flat('ts-alice'), {
        replace: { roomNumber: '2020-01-01T00:00:00.000Z' },
      });
      await plugin.erase(flat('ts-alice'));
      await seen(flat('ts-alice'), 4);
      expect(await read(flat('ts-alice'))).to.equal(undefined);
      expect(await members()).to.deep.equal([flat('plain-bob')]);
      expect(rabbit.published).to.deep.equal([]);
    });

    it('erases the last member of a group, leaving the placeholder', async () => {
      const solo = `cn=ts-solo,${GROUPS}`;
      await dm.ldap.add(solo, {
        objectClass: ['top', 'groupOfNames'],
        cn: 'ts-solo',
        member: flat('ts-alice'),
      });
      try {
        await plugin.erase(flat('ts-alice'), { force: true });
        expect(await read(flat('ts-alice'))).to.equal(undefined);
        expect((await read(solo))?.member).to.equal(dm.config.group_dummy_user);
      } finally {
        await dm.ldap.delete(solo).catch(() => undefined);
      }
    });

    it('erases through the API when forced', async () => {
      await supertest(dm.app)
        .post('/api/v1/twake/tombstones/erase')
        .send({ dn: flat('ts-alice') })
        .expect(409);
      await supertest(dm.app)
        .post('/api/v1/twake/tombstones/erase')
        .send({ dn: flat('ts-alice'), force: true })
        .expect(200);
      await seen(flat('ts-alice'), 3);
      expect(await read(flat('ts-alice'))).to.equal(undefined);
      expect(rabbit.published).to.deep.equal([]);
    });

    it('answers 404 for an entry that is not a tombstone', async () => {
      await supertest(dm.app)
        .post('/api/v1/twake/tombstones/erase')
        .send({ dn: flat('plain-bob'), force: true })
        .expect(404);
    });

    it('refuses a body whose fields are not of the declared types', async () => {
      const erase = () =>
        supertest(dm.app).post('/api/v1/twake/tombstones/erase');

      const dn = await erase().send({ dn: 5, force: true }).expect(400);
      expect(dn.body.error).to.equal(
        'Invalid request: body.dn: Expected string'
      );

      const force = await erase()
        .send({ dn: flat('plain-bob'), force: 'yes' })
        .expect(400);
      expect(force.body.error).to.equal(
        'Invalid request: body.force: Expected boolean'
      );
    });
  });

  describe('SCIM', () => {
    beforeEach(async () => {
      await add(flat('ts-alice'));
      await dm.ldap.delete(flat('ts-alice'));
      await seen(flat('ts-alice'), 2);
      rabbit.published = [];
    });

    it('writes a tombstone on delete', async () => {
      await add(flat('ts-dave'));
      await supertest(dm.app).delete('/scim/v2/Users/ts-dave').expect(204);
      expect(await read(flat('ts-dave'))).to.include({
        employeeType: 'deleted',
        businessCategory: 'deleted',
      });
    });

    it('answers 404 for a tombstone', async () => {
      await supertest(dm.app).get('/scim/v2/Users/ts-alice').expect(404);
    });

    it('answers 404 for a tombstone whatever the case of the path', async () => {
      await supertest(dm.app).get('/SCIM/v2/Users/ts-alice').expect(404);
    });

    it('answers 404 for a tombstone asked by an absolute URL', async () => {
      const server = dm.app.listen(0);
      try {
        const { port } = server.address() as AddressInfo;
        const status = await new Promise<number | undefined>(
          (resolve, reject) =>
            http
              .get(
                {
                  port,
                  path: `http://localhost:${port}/scim/v2/Users/ts-alice`,
                },
                res => resolve(res.resume().statusCode)
              )
              .on('error', reject)
        );
        expect(status).to.equal(404);
      } finally {
        server.close();
      }
    });

    it('leaves a tombstone out of lists', async () => {
      const res = await supertest(dm.app)
        .get('/scim/v2/Users')
        .query({ filter: 'userName sw "ts-"' })
        .expect(200);
      expect(res.body.totalResults).to.equal(0);
    });

    it('replaces a tombstone with a new entry on create', async () => {
      await supertest(dm.app)
        .post('/scim/v2/Users')
        .set('Content-Type', 'application/scim+json')
        .send({
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
          userName: 'ts-alice',
          name: { familyName: 'Alice' },
        })
        .expect(201);
      // add, tombstone, erase, new entry
      await seen(flat('ts-alice'), 4);
      const entry = await read(flat('ts-alice'));
      expect(entry).not.to.have.property('employeeType');
      expect(entry).not.to.have.property('roomNumber');
      expect(rabbit.published.map(p => p.routingKey)).to.deep.equal([
        'created',
      ]);
    });

    it('puts the tombstone and its memberships back when the directory refuses the create', async () => {
      await add(flat('plain-bob'));
      await groups.addGroup('ts-group', [flat('ts-alice'), flat('plain-bob')]);
      await seen(flat('plain-bob'));
      rabbit.published = [];
      const before = (await read(flat('ts-alice')))?.roomNumber;
      const res = await supertest(dm.app)
        .post('/scim/v2/Users')
        .set('Content-Type', 'application/scim+json')
        .send({
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
          userName: 'ts-alice',
          name: { familyName: 'Alice' },
          // Not IA5: the directory refuses the mail
          emails: [{ value: 'aliçe@example.org', primary: true }],
        });
      expect(res.status).to.be.at.least(400);
      await waitFor(
        async () => (await read(flat('ts-alice')))?.employeeType === 'deleted',
        { what: 'the tombstone to be put back' }
      );
      expect((await read(flat('ts-alice')))?.roomNumber).to.equal(before);
      await waitFor(async () => (await members()).includes(flat('ts-alice')), {
        what: 'the memberships to be put back',
      });
      expect(rabbit.published).to.deep.equal([]);
      // core/twake/instances gives no instance to the tombstone put back
      const restored = added.filter(a => a.dn === flat('ts-alice')).pop();
      const instances = new TwakeInstances(
        Object.assign(Object.create(dm) as DM, {
          config: {
            ...dm.config,
            twake_instance_dn: [`^uid=ts-[^,]+,${USERS}$`],
            twake_instance_provider: 'cloudery',
            twake_instance_cloudery_url: 'http://cloudery.invalid',
            twake_instance_cloudery_domain: 'example.org',
          },
        })
      ) as unknown as {
        account: (dn: string, entry: AttributesList) => unknown;
      };
      expect(restored?.entry).to.include({ employeeType: 'deleted' });
      expect(instances.account(flat('ts-alice'), restored!.entry)).to.equal(
        undefined
      );
      const { employeeType: _, ...alive } = restored!.entry;
      expect(instances.account(flat('ts-alice'), alive)).not.to.equal(
        undefined
      );
    });

    it('takes the placeholder out of a group the tombstone is put back in', async () => {
      const solo = `cn=ts-solo,${GROUPS}`;
      await dm.ldap.add(solo, {
        objectClass: ['top', 'groupOfNames'],
        cn: 'ts-solo',
        member: flat('ts-alice'),
      });
      try {
        const res = await supertest(dm.app)
          .post('/scim/v2/Users')
          .set('Content-Type', 'application/scim+json')
          .send({
            schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
            userName: 'ts-alice',
            name: { familyName: 'Alice' },
            emails: [{ value: 'aliçe@example.org', primary: true }],
          });
        expect(res.status).to.be.at.least(400);
        await waitFor(
          async () => (await read(solo))?.member === flat('ts-alice'),
          { what: 'the membership alone to be put back' }
        );
      } finally {
        await dm.ldap.delete(solo).catch(() => undefined);
      }
    });

    it('waits for the response to end, not for the client to leave', async () => {
      // Time for a restore to run, if anything started one
      const pause = (): Promise<void> =>
        new Promise(resolve => setTimeout(resolve, 200));
      const res = new EventEmitter() as EventEmitter & { end: () => void };
      let ended = 0;
      res.end = () => {
        ended++;
      };
      const req = {
        path: '/scim/v2/Users',
        headers: {},
        res,
      } as unknown as Request;
      await plugin.hooks.ldapaddrequest!([flat('ts-alice'), {}, req]);
      expect(await read(flat('ts-alice'))).to.equal(undefined);
      // The client goes away before the add is issued
      res.emit('close');
      await pause();
      await add(flat('ts-alice'));
      res.end();
      expect(ended).to.equal(1);
      await pause();
      const entry = await read(flat('ts-alice'));
      expect(entry).to.have.property('uid', 'ts-alice');
      expect(entry).not.to.have.property('employeeType');
    });
  });

  describe('lock', () => {
    const withLock = (
      settings: Record<string, string>,
      check: () => void
    ): void => {
      const saved = { ...dm.config };
      Object.assign(dm.config, settings);
      try {
        check();
      } finally {
        Object.assign(dm.config, saved);
      }
    };

    it('refuses a lock attribute other than the ppolicy one without its value', () => {
      withLock(
        {
          twake_lifecycle_lock_attribute: 'nsAccountLock',
          twake_lifecycle_lock_value: '',
          scim_user_lock_attribute: '',
          scim_user_lock_value: '',
        },
        () =>
          expect(() => new TwakeTombstone(dm)).to.throw(
            /--twake-lifecycle-lock-value must say what marks an account locked/
          )
      );
    });

    it('warns that tombstones are undated without a deletion date attribute', () => {
      const warned: string[] = [];
      withLock({ twake_lifecycle_deleted_at_attribute: '' }, () => {
        const { warn } = dm.logger;
        dm.logger.warn = ((m: string) => {
          warned.push(m);
          return dm.logger;
        }) as typeof warn;
        try {
          new TwakeTombstone(dm);
        } finally {
          dm.logger.warn = warn;
        }
      });
      expect(warned.join('\n')).to.match(
        /--twake-lifecycle-deleted-at-attribute is empty, tombstones are not dated/
      );
    });

    it("does not borrow SCIM's lock value for another attribute", () => {
      withLock(
        {
          twake_lifecycle_lock_attribute: 'nsAccountLock',
          twake_lifecycle_lock_value: '',
          scim_user_lock_attribute: 'carLicense',
          scim_user_lock_value: 'L',
        },
        () => expect(() => new TwakeTombstone(dm)).to.throw(/nsAccountLock/)
      );
    });
  });

  describe('with core/ldap/trash', () => {
    const composed = (watched: string): TwakeTombstone => {
      dm.config.trash_watched_bases = watched;
      return new TwakeTombstone(dm);
    };

    beforeEach(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      dm.loadedPlugins['trash'] = { name: 'trash' } as any;
    });

    afterEach(() => {
      delete dm.loadedPlugins['trash'];
      delete dm.config.trash_watched_bases;
    });

    it('refuses to start when the trash watches a tombstone branch', () => {
      expect(() => composed(USERS).assertComposition()).to.throw(
        /core\/ldap\/trash watches the branch/
      );
    });

    it('refuses to start when the trash watches everything', () => {
      expect(() => composed('').assertComposition()).to.throw(
        /core\/ldap\/trash watches the branch/
      );
    });

    it('starts when the trash watches other branches', () => {
      expect(() =>
        composed(
          'ou=elsewhere,dc=example,dc=com;ou=groups,dc=example,dc=com'
        ).assertComposition()
      ).not.to.throw();
    });

    it('refuses to start when one of the watched bases is a tombstone branch', () => {
      expect(() =>
        composed(`ou=elsewhere,dc=example,dc=com;${USERS}`).assertComposition()
      ).to.throw(/core\/ldap\/trash watches the branch/);
    });

    it('refuses to start when a watched base differs from a tombstone branch in case or spacing only', () => {
      expect(() =>
        composed(USERS.toUpperCase().replace(/,/g, ', ')).assertComposition()
      ).to.throw(/core\/ldap\/trash watches the branch/);
    });

    it('refuses to start when the trash watches a branch under a tombstone branch', () => {
      const patterns = dm.config.twake_tombstone_dn;
      dm.config.twake_tombstone_dn = [`${USERS}$`];
      try {
        expect(() => composed(`ou=sub,${USERS}`).assertComposition()).to.throw(
          /core\/ldap\/trash watches the branch/
        );
      } finally {
        dm.config.twake_tombstone_dn = patterns;
      }
    });
  });
});

describe('Twake tombstone with a GeneralizedTime deletion date', function () {
  let dm: DM;
  let raw: DM;
  let rabbit: StubRabbitMq;
  let handled: Promise<unknown>[] = [];
  const dn = `uid=tsg-alice,${USERS}`;

  before(async () => {
    dm = new DM();
    Object.assign(dm.config, {
      twake_lifecycle_lock_attribute: 'pwdAccountLockedTime',
      twake_lifecycle_lock_value: '000001010000Z',
      twake_lifecycle_deleted_attribute: 'employeeNumber',
      twake_lifecycle_deleted_value: 'deleted',
      twake_lifecycle_deleted_at_attribute: 'twakeDeletionDate',
      twake_lifecycle_deleted_at_format: 'generalizedTime',
      twake_lifecycle_reason_attribute: '',
      twake_lifecycle_rules: JSON.stringify([
        {
          dn: `^uid=(?<id>tsg-[^,]+),${USERS}$`,
          exchange: 'accounts',
          payload: { id: '$dn.id', deletedAt: '$deletedAt' },
          events: { deleted: 'deleted' },
        },
      ]),
      twake_tombstone_dn: [`^uid=tsg-[^,]+,${USERS}$`],
      rabbitmq_url: 'amqp://stub',
    });
    await dm.ready;
    raw = new DM();
    await raw.ready;
    rabbit = new StubRabbitMq();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    dm.loadedPlugins['rabbitmq'] = rabbit as any;
    await dm.registerPlugin('core/ldap/onChange', new OnLdapChange(dm));
    const events = new TwakeLifecycleEvents(dm);
    for (const name of ['onLdapEntryChange', 'twakedeletionreplay'] as const) {
      const hook = events.hooks[name] as (...a: unknown[]) => unknown;
      (events.hooks as Record<string, unknown>)[name] = (
        ...args: unknown[]
      ): Promise<unknown> => {
        const done = Promise.resolve(hook(...args));
        handled.push(done);
        return done;
      };
    }
    await dm.registerPlugin('core/twake/lifecycleEvents', events);
    const tombstone = new TwakeTombstone(dm);
    await dm.registerPlugin('core/twake/tombstone', tombstone);
    tombstone.afterLoad();
  });

  beforeEach(async () => {
    await raw.ldap.delete(dn).catch(() => undefined);
    await raw.ldap.add(dn, {
      objectClass: ['top', 'twakeAccount'],
      uid: 'tsg-alice',
      mail: 'tsg-alice@example.org',
    });
    rabbit.published = [];
    handled = [];
  });

  after(async () => {
    await raw.ldap.delete(dn).catch(() => undefined);
  });

  /** Wait for `n` deleted events, and for every handler to be done. */
  async function published(n: number): Promise<void> {
    await waitFor(() => rabbit.published.length >= n, {
      what: `${n} deleted event(s)`,
    });
    await Promise.all(handled);
  }

  it('writes the date to the millisecond, and replays it unchanged', async () => {
    await dm.ldap.delete(dn);
    await published(1);
    const res = (await raw.ldap.search(
      { scope: 'base', paged: false, attributes: ['twakeDeletionDate'] },
      dn
    )) as SearchResult;
    const stored = res.searchEntries[0]?.twakeDeletionDate as string;
    expect(stored).to.match(/^\d{14}\.\d{3}Z$/);
    const iso = `${stored.slice(0, 4)}-${stored.slice(4, 6)}-${stored.slice(
      6,
      8
    )}T${stored.slice(8, 10)}:${stored.slice(10, 12)}:${stored.slice(12)}`;
    expect(rabbit.published[0].message).to.deep.equal({
      id: 'tsg-alice',
      deletedAt: iso,
    });
    await dm.ldap.delete(dn);
    await published(2);
    expect(rabbit.published[1].message).to.deep.equal(
      rabbit.published[0].message
    );
  });

  it('warns when the password policy does not enforce the lock', async () => {
    const policy = `cn=tsg-policy,${process.env.DM_LDAP_BASE}`;
    const { logger } = dm;
    const warn = logger.warn;
    const lines: string[] = [];
    await raw.ldap.add(policy, {
      objectClass: ['top', 'person', 'pwdPolicy'],
      cn: 'tsg-policy',
      sn: 'policy',
      pwdAttribute: 'userPassword',
      pwdLockout: 'FALSE',
    });
    dm.config.ppolicy_default_dn = policy;
    logger.warn = ((line: unknown) => {
      lines.push(String(line));
      return logger;
    }) as typeof logger.warn;
    try {
      await dm.ldap.delete(dn);
    } finally {
      logger.warn = warn;
      dm.config.ppolicy_default_dn = '';
      await raw.ldap.delete(policy);
    }
    expect(lines.join('\n')).to.include(`${dn} is locked`).and.include(policy);
  });

  it('reads the deletion date by name, as it would an operational one', async () => {
    const asked: unknown[] = [];
    const { search } = dm.ldap.system;
    dm.ldap.system.search = ((
      opts: { attributes?: string[] },
      ...rest: unknown[]
    ) => {
      asked.push(opts.attributes);
      return (search as (...a: unknown[]) => unknown).call(
        dm.ldap.system,
        opts,
        ...rest
      );
    }) as typeof search;
    try {
      await dm.ldap.delete(dn);
    } finally {
      dm.ldap.system.search = search;
    }
    await published(1);
    expect(asked).to.deep.include([
      '*',
      'pwdAccountLockedTime',
      'twakeDeletionDate',
    ]);
  });
});
