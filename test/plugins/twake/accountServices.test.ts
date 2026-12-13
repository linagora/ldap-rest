import { expect } from 'chai';
import type { Request } from 'express';
import nock from 'nock';
import supertest from 'supertest';

import DmPlugin, { type Role } from '../../../src/abstract/plugin';
import { TwakePlugin } from '../../../src/abstract/twakePlugin';
import { DM } from '../../../src/bin';
import type { Hooks } from '../../../src/hooks';
import { AuthzRefusedError, NotFoundError } from '../../../src/lib/errors';
import type {
  AttributesList,
  SearchResult,
} from '../../../src/lib/ldapActions';
import ConfigApi from '../../../src/plugins/configApi';
import LdapGroups from '../../../src/plugins/ldap/groups';
import OnLdapChange from '../../../src/plugins/ldap/onChange';
import AccountServices, {
  type AccountServiceProvider,
} from '../../../src/plugins/twake/accountServices';
import Calendar from '../../../src/plugins/twake/calendar';
import TwakeInstances from '../../../src/plugins/twake/instances';
import James from '../../../src/plugins/twake/james';
import { answerAfter } from '../../helpers/nock';

const USERS = `ou=users,${process.env.DM_LDAP_BASE}`;
const JAMES = 'http://james.services.test';
const CALENDAR = 'http://calendar.services.test';
const CLOUDERY = 'http://cloudery.services.test';

const dnOf = (uid: string): string => `uid=${uid},${USERS}`;

const features = async (dm: DM): Promise<Record<string, unknown>> =>
  (await supertest(dm.app).get('/api/v1/config').expect(200)).body.features;

const account = (uid: string, extra: Record<string, unknown> = {}) => ({
  objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
  uid,
  cn: `${uid} User`,
  givenName: uid,
  sn: 'User',
  mail: `${uid}@services.test`,
  ...extra,
});

/** Refuses a caller's writes, or its reads, as an authorization plugin */
class Judge extends DmPlugin {
  name = 'servicesJudge';
  roles: Role[] = ['authz'];
  hooks: Hooks = {
    ldapmodifyrequest: args => {
      if (args[3]?.headers?.['x-test'] === 'read-only')
        throw new AuthzRefusedError('read only');
      return args;
    },
    ldapsearchfilter: ([result, req, opts]) => [
      req?.headers?.['x-test'] === 'denied'
        ? ({ ...result, searchEntries: [] } as SearchResult)
        : result,
      req,
      opts,
    ],
  };
}

describe('Account services', function () {
  before(() => {
    nock.disableNetConnect();
    nock.enableNetConnect('127.0.0.1');
  });
  after(() => nock.enableNetConnect());
  afterEach(() => nock.cleanAll());

  describe('without an integration', () => {
    let dm: DM;

    before(async () => {
      dm = new DM();
      await dm.ready;
      await dm.registerPlugin(
        'core/twake/accountServices',
        new AccountServices(dm)
      );
      await dm.registerPlugin('core/configApi', new ConfigApi(dm));
    });

    it('is not advertised, and lists nothing', async () => {
      await dm.ldap.add(dnOf('svc-nobody'), account('svc-nobody'));
      try {
        expect(await features(dm)).not.to.have.property('accountServices');
        const list = await supertest(dm.app)
          .get('/api/v1/users/svc-nobody/services')
          .expect(200);
        expect(list.body).to.deep.equal([]);
        await supertest(dm.app)
          .post('/api/v1/users/svc-nobody/services/mail/setup')
          .expect(404);
      } finally {
        await dm.ldap.delete(dnOf('svc-nobody')).catch(() => undefined);
      }
    });
  });

  describe('with providers that fail', () => {
    let dm: DM;
    const mail: AccountServiceProvider = {
      service: 'mail',
      concerns: () => true,
      check: () => Promise.resolve({ state: 'ready' }),
      setup: () => Promise.resolve(),
    };
    const calendar: AccountServiceProvider = {
      service: 'calendar',
      concerns: () => {
        throw new Error('calendar cannot tell');
      },
      check: () => Promise.resolve({ state: 'ready' }),
      setup: () => Promise.resolve(),
    };

    before(async () => {
      dm = new DM();
      await dm.ready;
      const services = new AccountServices(dm);
      await dm.registerPlugin('core/twake/accountServices', services);
      services.register(mail);
      services.register(calendar);
    });

    beforeEach(() => dm.ldap.add(dnOf('svc-fail'), account('svc-fail')));
    afterEach(() => dm.ldap.delete(dnOf('svc-fail')).catch(() => undefined));

    it('reads a provider that cannot tell whether it concerns the account as an error', async () => {
      const res = await supertest(dm.app)
        .get('/api/v1/users/svc-fail/services')
        .expect(200);
      expect(res.body).to.deep.equal([
        { service: 'mail', state: 'ready' },
        {
          service: 'calendar',
          state: 'error',
          message: 'calendar cannot tell',
        },
      ]);
      const setup = await supertest(dm.app)
        .post('/api/v1/users/svc-fail/services/calendar/setup')
        .expect(200);
      expect(setup.body).to.deep.equal({
        service: 'calendar',
        state: 'error',
        message: 'calendar cannot tell',
      });
    });

    it('reads an entry gone after the setup as an error, not as it was', async () => {
      mail.setup = async ({ dn }): Promise<void> => {
        await dm.ldap.delete(dn);
      };
      try {
        const res = await supertest(dm.app)
          .post('/api/v1/users/svc-fail/services/mail/setup')
          .expect(200);
        expect(res.body).to.deep.equal({
          service: 'mail',
          state: 'error',
          message: `${dnOf('svc-fail')} could not be read after the setup`,
        });
      } finally {
        mail.setup = (): Promise<void> => Promise.resolve();
      }
    });

    it('answers a service that does not know the user as an error, not as a 404', async () => {
      mail.setup = (): Promise<void> =>
        Promise.reject(new NotFoundError('No such user in James'));
      try {
        const res = await supertest(dm.app)
          .post('/api/v1/users/svc-fail/services/mail/setup')
          .expect(200);
        expect(res.body).to.deep.equal({
          service: 'mail',
          state: 'error',
          message: 'No such user in James',
        });
        // The account itself gone: the 404 is the caller's
        mail.setup = async ({ dn }): Promise<void> => {
          await dm.ldap.delete(dn);
          throw new NotFoundError(`No entry at ${dn}`);
        };
        await supertest(dm.app)
          .post('/api/v1/users/svc-fail/services/mail/setup')
          .expect(404);
      } finally {
        mail.setup = (): Promise<void> => Promise.resolve();
      }
    });
  });

  describe('with a trashed account holding the same uid', () => {
    let dm: DM;
    let trashBase: string;
    let previousTrash: string | undefined;
    let lookup: SampleTwake;
    const trashedDn = (): string => `uid=svc-twin,${trashBase}`;
    const seen: string[] = [];
    const mail: AccountServiceProvider = {
      service: 'mail',
      concerns: () => true,
      check: ({ dn }) => Promise.resolve({ state: 'ready', message: dn }),
      setup: ({ dn }) => {
        seen.push(dn);
        return Promise.resolve();
      },
    };

    /** The lookup `quota-usage` and the migration status share */
    class SampleTwake extends TwakePlugin {
      name = 'sampleTwake';
      roles: Role[] = [];
      find(uid: string, req: Request): Promise<AttributesList | null> {
        return this.findReadableUser(uid, req, ['uid']);
      }
    }

    before(async () => {
      dm = new DM();
      await dm.ready;
      const services = new AccountServices(dm);
      await dm.registerPlugin('core/twake/accountServices', services);
      services.register(mail);
      lookup = new SampleTwake(dm, {
        url: 'http://sample.services.test',
        token: 'token',
        concurrency: 1,
        urlOption: 'url',
        tokenOption: 'token',
        concurrencyOption: 'concurrency',
      });
      trashBase = `ou=trash-svc-${Date.now()},${process.env.DM_LDAP_BASE}`;
      previousTrash = dm.config.trash_base;
      dm.config.trash_base = trashBase;
      await dm.ldap.add(trashBase, {
        objectClass: ['top', 'organizationalUnit'],
        ou: trashBase.split(',')[0].slice(3),
      });
    });

    after(async () => {
      dm.config.trash_base = previousTrash;
      await dm.ldap.delete(trashedDn()).catch(() => undefined);
      await dm.ldap.delete(dnOf('svc-twin')).catch(() => undefined);
      await dm.ldap.delete(trashBase).catch(() => undefined);
    });

    beforeEach(() => {
      seen.length = 0;
    });

    it('answers and sets up the live account, never the trashed one', async () => {
      // Trashed first: the directory lists it first
      await dm.ldap.add(trashedDn(), account('svc-twin'));
      await dm.ldap.add(dnOf('svc-twin'), account('svc-twin'));
      try {
        const list = await supertest(dm.app)
          .get('/api/v1/users/svc-twin/services')
          .expect(200);
        expect(list.body).to.deep.equal([
          { service: 'mail', state: 'ready', message: dnOf('svc-twin') },
        ]);
        await supertest(dm.app)
          .post('/api/v1/users/svc-twin/services/mail/setup')
          .expect(200);
        expect(seen).to.deep.equal([dnOf('svc-twin')]);
        const found = await lookup.find('svc-twin', {} as Request);
        expect(found?.dn).to.equal(dnOf('svc-twin'));
      } finally {
        await dm.ldap.delete(dnOf('svc-twin')).catch(() => undefined);
      }
    });

    it('answers a uid only the trash holds as no account', async () => {
      await dm.ldap.add(trashedDn(), account('svc-twin')).catch(() => true);
      await supertest(dm.app)
        .get('/api/v1/users/svc-twin/services')
        .expect(404);
      await supertest(dm.app)
        .post('/api/v1/users/svc-twin/services/mail/setup')
        .expect(404);
      expect(seen).to.deep.equal([]);
      expect(await lookup.find('svc-twin', {} as Request)).to.equal(null);
    });
  });

  describe('with Twake Mail and Calendar', () => {
    let dm: DM;

    before(async () => {
      dm = new DM();
      Object.assign(dm.config, {
        james_webadmin_url: JAMES,
        james_init_delay: 0,
        james_retry_attempts: 1,
        calendar_webadmin_url: CALENDAR,
        twake_account_services_timeout: 300,
      });
      await dm.ready;
      // Written before the integrations load: their creation hooks stay out
      await dm.ldap.add(
        dnOf('svc-alice'),
        account('svc-alice', {
          mailQuotaSize: '1000',
          mailAlternateAddress: 'alias-alice@services.test',
        })
      );
      const { givenName: _, ...noname } = account('svc-noname');
      await dm.ldap.add(dnOf('svc-noname'), noname);
      await dm.registerPlugin(
        'core/twake/accountServices',
        new AccountServices(dm)
      );
      await dm.registerPlugin('onLdapChange', new OnLdapChange(dm));
      await dm.registerPlugin('ldapGroups', new LdapGroups(dm));
      await dm.registerPlugin('core/twake/james', new James(dm));
      await dm.registerPlugin('core/twake/calendar', new Calendar(dm));
      await dm.registerPlugin('servicesJudge', new Judge(dm));
      await dm.registerPlugin('core/configApi', new ConfigApi(dm));
    });

    after(async () => {
      for (const uid of ['svc-alice', 'svc-noname'])
        await dm.ldap.delete(dnOf(uid)).catch(() => undefined);
    });

    const mailReady = (mail = 'svc-alice@services.test') =>
      nock(JAMES)
        .head(`/users/${mail}`)
        .reply(200)
        .get(`/quota/users/${mail}/size`)
        .reply(200, '1000')
        .get(`/address/aliases/${mail}`)
        .reply(200, [{ source: 'Alias-Alice@services.test' }]);

    const registered = (mail = 'svc-alice@services.test') =>
      nock(CALENDAR)
        .get('/registeredUsers')
        .query({ email: mail })
        .reply(200, { id: 'c1', email: mail });

    it('is advertised with the services loaded', async () => {
      expect((await features(dm)).accountServices).to.deep.equal({
        enabled: true,
        services: ['mail', 'calendar'],
        endpoints: {
          list: '/api/v1/users/:id/services',
          setup: '/api/v1/users/:id/services/:service/setup',
        },
      });
    });

    it('reads each service ready', async () => {
      const mail = mailReady();
      const calendar = registered();
      const res = await supertest(dm.app)
        .get('/api/v1/users/svc-alice/services')
        .expect(200);
      expect(res.body).to.deep.equal([
        { service: 'mail', state: 'ready' },
        { service: 'calendar', state: 'ready' },
      ]);
      expect(mail.isDone() && calendar.isDone()).to.equal(true);
    });

    it('reads what James lacks as an error', async () => {
      nock(JAMES)
        .head('/users/svc-alice@services.test')
        .reply(200)
        .get('/quota/users/svc-alice@services.test/size')
        .reply(204)
        .get('/address/aliases/svc-alice@services.test')
        .reply(200, []);
      nock(CALENDAR)
        .get('/registeredUsers')
        .query({ email: 'svc-alice@services.test' })
        .reply(404);
      const res = await supertest(dm.app)
        .get('/api/v1/users/svc-alice/services')
        .expect(200);
      expect(res.body).to.deep.equal([
        {
          service: 'mail',
          state: 'error',
          message:
            'In James, the quota is unset instead of 1000; alias-alice@services.test missing from the aliases',
        },
        { service: 'calendar', state: 'missing' },
      ]);
    });

    it('reads an address James does not see yet as pending', async () => {
      nock(JAMES).head('/users/svc-alice@services.test').reply(404);
      registered();
      const res = await supertest(dm.app)
        .get('/api/v1/users/svc-alice/services')
        .expect(200);
      expect(res.body[0]).to.deep.equal({
        service: 'mail',
        state: 'pending',
        message: 'James does not see svc-alice@services.test yet',
      });
    });

    it('answers the others when one service does not answer in time', async () => {
      nock(JAMES)
        .head('/users/svc-alice@services.test')
        .reply(answerAfter(1000, 200));
      registered();
      const started = Date.now();
      const res = await supertest(dm.app)
        .get('/api/v1/users/svc-alice/services')
        .expect(200);
      expect(Date.now() - started).to.be.below(900);
      expect(res.body).to.deep.equal([
        {
          service: 'mail',
          state: 'error',
          message: 'mail did not answer within 300 ms',
        },
        { service: 'calendar', state: 'ready' },
      ]);
    });

    it('reads a service that fails as an error, the others answered', async () => {
      mailReady();
      nock(CALENDAR)
        .get('/registeredUsers')
        .query({ email: 'svc-alice@services.test' })
        .replyWithError('connection refused');
      const res = await supertest(dm.app)
        .get('/api/v1/users/svc-alice/services')
        .expect(200);
      expect(res.body[0]).to.deep.equal({ service: 'mail', state: 'ready' });
      expect(res.body[1].state).to.equal('error');
      expect(res.body[1].message).to.be.a('string').and.not.be.empty;
    });

    it('sets the mailbox up again, keeping the user’s forwards', async () => {
      const setup = nock(JAMES)
        .put('/quota/users/svc-alice@services.test/size', '1000')
        .reply(204)
        .put(
          '/address/aliases/svc-alice@services.test/sources/alias-alice@services.test'
        )
        .reply(204)
        .get('/users/svc-alice@services.test/identities')
        .query({ default: 'true' })
        .times(2)
        .reply(200, [
          {
            id: 'i1',
            email: 'svc-alice@services.test',
            textSignature: 'Alice',
          },
        ])
        .put('/users/svc-alice@services.test/identities/i1', body => {
          expect(body).to.deep.include({
            name: 'svc-alice User',
            textSignature: 'Alice',
          });
          return true;
        })
        .reply(200);
      // What the creation reads to drop the forwards left on an address
      const forwards = nock(JAMES)
        .get(/^\/address\/forwards\//)
        .reply(200, [{ mailAddress: 'elsewhere@services.test' }]);
      mailReady();
      const res = await supertest(dm.app)
        .post('/api/v1/users/svc-alice/services/mail/setup')
        .expect(200);
      expect(res.body).to.deep.equal({ service: 'mail', state: 'ready' });
      expect(setup.pendingMocks()).to.deep.equal([]);
      expect(forwards.isDone()).to.equal(false);
    });

    it('registers the account in Calendar', async () => {
      const post = nock(CALENDAR)
        .post('/registeredUsers', {
          email: 'svc-alice@services.test',
          firstname: 'svc-alice',
          lastname: 'User',
        })
        .reply(201);
      registered();
      const res = await supertest(dm.app)
        .post('/api/v1/users/svc-alice/services/calendar/setup')
        .expect(200);
      expect(res.body).to.deep.equal({ service: 'calendar', state: 'ready' });
      expect(post.isDone()).to.equal(true);
    });

    it('answers a setup that fails as an error with its reason', async () => {
      const res = await supertest(dm.app)
        .post('/api/v1/users/svc-noname/services/calendar/setup')
        .expect(200);
      expect(res.body).to.deep.equal({
        service: 'calendar',
        state: 'error',
        message: `${dnOf('svc-noname')} needs a givenName and a sn to be registered in Calendar`,
      });
    });

    it('reads with the caller’s read and sets up with its write', async () => {
      const call = (who: string, setup = false) =>
        (setup
          ? supertest(dm.app).post(
              '/api/v1/users/svc-alice/services/calendar/setup'
            )
          : supertest(dm.app).get('/api/v1/users/svc-alice/services')
        ).set('x-test', who);
      await call('denied').expect(404);
      await call('denied', true).expect(404);
      // No Calendar mock: reaching it would answer an error state
      await call('read-only', true).expect(403);
      mailReady();
      registered();
      await call('read-only').expect(200);
    });

    it('refuses an unknown account, and a service unknown or not loaded', async () => {
      await supertest(dm.app)
        .get('/api/v1/users/svc-nobody/services')
        .expect(404);
      await supertest(dm.app)
        .post('/api/v1/users/svc-alice/services/drive/setup')
        .expect(400);
      await supertest(dm.app)
        .post('/api/v1/users/svc-alice/services/workplace/setup')
        .expect(404);
    });
  });

  describe('with Workplace instances', () => {
    let dm: DM;

    class StubRabbitMq {
      name = 'rabbitmq';
      published: string[] = [];
      async getRawClient(): Promise<unknown> {
        return {};
      }
      async subscribe(): Promise<void> {}
      async publish(_exchange: string, key: string): Promise<void> {
        this.published.push(key);
      }
    }

    before(async () => {
      dm = new DM();
      Object.assign(dm.config, {
        twake_instance_dn: [`^uid=svc-[^,]+,${USERS}$`],
        twake_instance_fqdn_attribute: 'description',
        twake_instance_sent_attribute: 'businessCategory',
        twake_instance_slug_dashes: 'true',
        twake_instance_provider: 'cloudery',
        twake_instance_cloudery_url: CLOUDERY,
        twake_instance_cloudery_token: 'tok',
        twake_instance_cloudery_domain: 'services.test',
        twake_instance_cloudery_offer: 'standard',
      });
      await dm.ready;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      dm.loadedPlugins['rabbitmq'] = new StubRabbitMq() as any;
      await dm.registerPlugin(
        'core/twake/accountServices',
        new AccountServices(dm)
      );
      await dm.registerPlugin('core/twake/instances', new TwakeInstances(dm));
    });

    afterEach(async () => {
      for (const uid of ['svc-wp', 'out-wp'])
        await dm.ldap.delete(dnOf(uid)).catch(() => undefined);
    });

    const person = (uid: string) => ({
      ...account(uid),
      objectClass: ['top', 'inetOrgPerson', 'organizationalPerson', 'person'],
    });

    const workplace = async (uid: string): Promise<unknown> =>
      (await supertest(dm.app).get(`/api/v1/users/${uid}/services`).expect(200))
        .body;

    it('reads the instance from what the directory records', async () => {
      // Refused: no reservation is kept
      nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(true)
        .reply(200, { items: [] })
        .post('/api/v1/instances')
        .reply(500, 'down');
      await dm.ldap.add(dnOf('svc-wp'), person('svc-wp'));
      expect(await workplace('svc-wp')).to.deep.equal([
        { service: 'workplace', state: 'missing' },
      ]);
      await dm.ldap.modify(dnOf('svc-wp'), {
        replace: { description: 'svc-wp.services.test' },
      });
      expect(await workplace('svc-wp')).to.deep.equal([
        {
          service: 'workplace',
          state: 'pending',
          message:
            'svc-wp.services.test is being built, or waits for its organization',
        },
      ]);
      await dm.ldap.system.modify(dnOf('svc-wp'), {
        replace: { businessCategory: '2026-12-12T00:00:00.000Z' },
      });
      expect(await workplace('svc-wp')).to.deep.equal([
        {
          service: 'workplace',
          state: 'ready',
          url: 'https://svc-wp.services.test',
        },
      ]);
    });

    it('asks for the instance again', async () => {
      nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(true)
        .reply(200, { items: [] })
        .post('/api/v1/instances')
        .reply(500, 'down');
      await dm.ldap.add(dnOf('svc-wp'), person('svc-wp'));
      const create = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query({ fqdn: 'svc-wp.services.test', limit: '1' })
        .reply(200, { items: [] })
        .post('/api/v1/instances')
        .reply(202, {});
      const res = await supertest(dm.app)
        .post('/api/v1/users/svc-wp/services/workplace/setup')
        .expect(200);
      expect(res.body).to.deep.equal({
        service: 'workplace',
        state: 'pending',
        message:
          'svc-wp.services.test is being built, or waits for its organization',
      });
      expect(create.isDone()).to.equal(true);
    });

    it('leaves out an account that gets no instance', async () => {
      await dm.ldap.add(dnOf('out-wp'), person('out-wp'));
      expect(await workplace('out-wp')).to.deep.equal([]);
      await supertest(dm.app)
        .post('/api/v1/users/out-wp/services/workplace/setup')
        .expect(400);
    });
  });
});
