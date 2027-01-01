import nock from 'nock';
import { expect } from 'chai';

import { DM } from '../../../src/bin';
import ClouderyProvision from '../../../src/plugins/twake/clouderyProvision';
import { BaseResolver } from '../../../src/plugins/scim/baseResolver';
import { escapeDnValue } from '../../../src/lib/utils';
import type { ScimUser } from '../../../src/plugins/scim/types';

const CLOUDERY = 'http://cloudery.test';
const B2B_BRANCH = 'ou=b2b,dc=twake,dc=local';
const USER_BASE = 'ou=users,ou=b2b,dc=twake,dc=local';

interface PublishCall {
  exchange: string;
  routingKey: string;
  message: Record<string, unknown>;
}

class StubRabbitMq {
  name = 'rabbitmq';
  calls: PublishCall[] = [];
  isAvailable(): boolean {
    return true;
  }
  async publish(
    exchange: string,
    routingKey: string,
    message: Record<string, unknown>
  ): Promise<void> {
    this.calls.push({ exchange, routingKey, message });
  }
}

interface ModifyCall {
  dn: string;
  changes: Record<string, unknown>;
  options?: Record<string, unknown>;
}

/** Minimal stand-in for this.server.ldap used by the plugin. */
class StubLdap {
  modifyCalls: ModifyCall[] = [];
  // The server's own operations are the same ones here
  get system(): this {
    return this;
  }
  // entry returned by a base-scope search keyed by dn
  entries: Record<string, Record<string, unknown>> = {};
  // entries a filtered search answers: those holding an address
  holders: Record<string, unknown>[] = [];
  holderLookupFails = false;
  // The address reserved while an instance is built, and taken back, apart
  // from the account's writes
  reservations: ModifyCall[] = [];
  async modify(
    dn: string,
    changes: Record<string, unknown>,
    _req?: unknown,
    options?: Record<string, unknown>
  ): Promise<boolean> {
    const replace = changes.replace as Record<string, unknown> | undefined;
    const reservation =
      changes.delete !== undefined ||
      (replace !== undefined &&
        Object.keys(replace).join() === 'twakeWorkspaceUrl');
    (reservation ? this.reservations : this.modifyCalls).push({
      dn,
      changes,
      options,
    });
    return true;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async search(opts: any, base: string): Promise<any> {
    if (opts?.filter) {
      if (this.holderLookupFails) throw new Error('directory down');
      return { searchEntries: this.holders };
    }
    const entry = this.entries[base];
    return { searchEntries: entry ? [entry] : [] };
  }
}

// Express-like request stub: carries the org id / base headers and the token.
function makeReq(orgId?: string, orgBase?: string, role?: string): unknown {
  const headers: Record<string, string> = {};
  if (orgId) headers['x-cloudery-org-id'] = orgId;
  if (orgBase) headers['x-cloudery-org-base'] = orgBase;
  if (role) headers['x-cloudery-org-role'] = role;
  return {
    user: 'b2b-token',
    headers,
    query: {},
    get(name: string): string | undefined {
      return headers[name.toLowerCase()];
    },
  };
}

function configure(dm: DM): void {
  dm.config.cloudery_manager_url = CLOUDERY;
  dm.config.cloudery_manager_token = 'tok';
  dm.config.cloudery_offer = 'b2b_twake_default';
  dm.config.cloudery_domain = 'twake.app';
  dm.config.cloudery_user_branch = B2B_BRANCH;
  dm.config.cloudery_fqdn_attribute = 'twakeWorkspaceUrl';
  dm.config.cloudery_default_locale = 'en';
  dm.config.cloudery_workflow_poll_interval_ms = 1;
  dm.config.cloudery_workflow_max_attempts = 5;
  dm.config.scim_user_base = USER_BASE;
  dm.config.scim_user_base_header = 'x-cloudery-org-base';
  dm.config.scim_base_header_root = B2B_BRANCH;
  dm.config.scim_user_rdn_attribute = 'uid';
  dm.config.rabbitmq_url = 'amqp://x';
}

describe('ClouderyProvision plugin', () => {
  let dm: DM;
  let plugin: ClouderyProvision;
  let rabbit: StubRabbitMq;
  let ldap: StubLdap;

  before(() => nock.disableNetConnect());
  after(() => {
    nock.cleanAll();
    nock.enableNetConnect();
  });

  beforeEach(async () => {
    dm = new DM();
    configure(dm);
    await dm.ready;
    rabbit = new StubRabbitMq();
    ldap = new StubLdap();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    dm.loadedPlugins['rabbitmq'] = rabbit as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    dm.ldap = ldap as any;
    plugin = new ClouderyProvision(dm);
  });

  afterEach(() => nock.cleanAll());

  // The DN the core hands to the "done" hook: the same base resolution and
  // RDN the pre-hook stashes under.
  function dnFor(user: ScimUser, req: unknown): string {
    const base = new BaseResolver(dm.config).userBase(
      req as Parameters<BaseResolver['userBase']>[0]
    );
    const userName = user.userName ?? user.id ?? '';
    return `uid=${escapeDnValue(userName)},${base}`;
  }

  // Drive a full create: awaited pre-hook then the (normally fire-and-forget)
  // done hook, both awaited here so assertions see the finished work.
  async function create(user: ScimUser, req: unknown): Promise<void> {
    const pre = plugin.hooks?.scimusercreate as unknown as (
      a: [ScimUser, unknown]
    ) => Promise<unknown>;
    await pre([user, req]);
    const done = plugin.hooks?.scimusercreatedone as (
      u: ScimUser,
      dn: string
    ) => Promise<void>;
    await done(user, dnFor(user, req));
  }

  async function remove(id: string, req: unknown): Promise<void> {
    const pre = plugin.hooks?.scimuserdelete as unknown as (
      a: [string, unknown]
    ) => Promise<[string, unknown]>;
    // The core deletes the id the hook returns, not the raw one.
    const [finalId] = await pre([id, req]);
    const done = plugin.hooks?.scimuserdeletedone as (
      i: string,
      dn: string
    ) => Promise<void>;
    const base = new BaseResolver(dm.config).userBase(
      req as Parameters<BaseResolver['userBase']>[0]
    );
    await done(
      finalId as string,
      `uid=${escapeDnValue(finalId as string)},${base}`
    );
  }

  const user: ScimUser = {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
    userName: 'john.doe',
    emails: [{ value: 'john.doe@acme.com', primary: true }],
    phoneNumbers: [{ value: '+33600000000', primary: true }],
    displayName: 'John Doe',
  };

  describe('create', () => {
    it('provisions via Cloudery, writes the fqdn, and publishes user.created', async () => {
      let body: Record<string, unknown> = {};
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances', b => {
          body = b as Record<string, unknown>;
          return true;
        })
        .matchHeader('authorization', 'Bearer tok')
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      await create(user, makeReq('acme123'));

      expect(scope.isDone(), 'cloudery POST + workflow poll').to.equal(true);

      // slug = oidc = normalizeNickname(userName) + orgId (dots stripped)
      expect(body.slug).to.equal('johndoeacme123');
      expect(body.oidc).to.equal('johndoeacme123');
      expect(body.org_id).to.equal('acme123');
      expect(body.org_domain).to.equal('acme.com');
      expect(body.offer).to.equal('b2b_twake_default');
      expect(body.domain).to.equal('twake.app');
      expect(body.email).to.equal('john.doe@acme.com');

      // role/phones are NOT sent to Cloudery; they are stamped on the entry
      expect(body).to.not.have.property('twakeOrganizationRole');
      expect(body).to.not.have.property('twakePhones');

      // fqdn, org id, role (default member) and phones written to the entry for
      // the admin panel to read
      expect(ldap.modifyCalls).to.have.length(1);
      expect(ldap.modifyCalls[0].dn).to.equal(`uid=john.doe,${USER_BASE}`);
      expect(ldap.modifyCalls[0].changes).to.deep.equal({
        replace: {
          twakeWorkspaceUrl: 'johndoeacme123.twake.app',
          twakeOrganizationId: 'acme123',
          twakeOrganizationRole: 'member',
          twakeInvited: 'TRUE',
          cn: 'john.doe',
          twakePhones: JSON.stringify([
            { number: '+33600000000', primary: true },
          ]),
        },
      });

      // published on the same contract as cozyProvision (+ organizationId)
      expect(rabbit.calls).to.have.length(1);
      const call = rabbit.calls[0];
      expect(call.exchange).to.equal('auth');
      expect(call.routingKey).to.equal('user.created');
      expect(call.message).to.deep.equal({
        twakeId: 'john.doe',
        domain: 'acme.com',
        organizationDomain: 'acme.com',
        workplaceFqdn: 'johndoeacme123.twake.app',
        organizationId: 'acme123',
        internalEmail: 'john.doe@acme.com',
        mobile: '+33600000000',
      });
    });

    it('sends no organization domain for an address with several @', async () => {
      let body: Record<string, unknown> = {};
      nock(CLOUDERY)
        .post('/api/v1/instances', b => {
          body = b as Record<string, unknown>;
          return true;
        })
        .reply(200, { id: 'inst-1', fqdn: 'johndoeacme123.twake.app' });

      await create(
        {
          ...user,
          emails: [{ value: 'john.doe@other.com@acme.com', primary: true }],
        },
        makeReq('acme123')
      );

      expect(body.org_id).to.equal('acme123');
      expect(body).to.not.have.property('org_domain');
      expect(rabbit.calls).to.have.length(1);
      expect(rabbit.calls[0].message).to.not.have.property('domain');
      expect(rabbit.calls[0].message).to.not.have.property(
        'organizationDomain'
      );
    });

    it('keeps the context of two creates of one address in two organizations apart', async () => {
      const baseA = `ou=users,ou=a,${B2B_BRANCH}`;
      const baseB = `ou=users,ou=b,${B2B_BRANCH}`;
      const dnA = `uid=john.doe,${baseA}`;
      const dnB = `uid=john.doe,${baseB}`;

      const pre = plugin.hooks?.scimusercreate as unknown as (
        a: [ScimUser, unknown]
      ) => [ScimUser, unknown];
      pre([{ ...user }, makeReq('acme123', baseA)]);
      pre([{ ...user }, makeReq('beta123', baseB)]);

      const done = plugin.hooks?.scimusercreatedone as (
        u: ScimUser,
        dn: string
      ) => Promise<void>;

      const scope = nock(CLOUDERY)
        .post('/api/v1/instances')
        .reply(200, {
          id: 'inst-a',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-a',
        })
        .get('/api/v1/workflows/wf-a')
        .reply(200, { status: 'succeeded' })
        .post('/api/v1/instances')
        .reply(200, {
          id: 'inst-b',
          fqdn: 'johndoebeta123.twake.app',
          workflow: 'wf-b',
        })
        .get('/api/v1/workflows/wf-b')
        .reply(200, { status: 'succeeded' });

      await done({ ...user }, dnA);
      await done({ ...user }, dnB);

      expect(scope.isDone(), 'both instances created').to.equal(true);
      expect(ldap.modifyCalls.map(c => c.dn)).to.have.members([dnA, dnB]);
      expect(
        ldap.modifyCalls.map(
          c => (c.changes.replace as Record<string, unknown>).twakeWorkspaceUrl
        )
      ).to.have.members([
        'johndoeacme123.twake.app',
        'johndoebeta123.twake.app',
      ]);
    });

    it('lowercases an uppercase userName for the uid, slug, cn and twakeId', async () => {
      let body: Record<string, unknown> = {};
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances', b => {
          body = b as Record<string, unknown>;
          return true;
        })
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      const mixedCaseUser: ScimUser = { ...user, userName: 'John.Doe' };
      await create(mixedCaseUser, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      // the hook lowercases userName, so the core builds a lowercase uid
      expect(mixedCaseUser.userName).to.equal('john.doe');
      expect(body.slug).to.equal('johndoeacme123');
      expect(body.oidc).to.equal('johndoeacme123');
      expect(ldap.modifyCalls[0].dn).to.equal(`uid=john.doe,${USER_BASE}`);
      expect(
        (ldap.modifyCalls[0].changes as { replace: Record<string, unknown> })
          .replace.cn
      ).to.equal('john.doe');
      expect(rabbit.calls[0].message.twakeId).to.equal('john.doe');
    });

    it('skips instance creation when an instance for the slug already exists', async () => {
      // Re-import scenario: the LDAP entry was recreated but the Cloudery
      // instance for this slug survived. The plugin must reuse it instead of
      // letting Cloudery mint a numbered duplicate (slug2). Note: no POST
      // /api/v1/instances is registered, so any create attempt fails the test.
      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, { items: [{ _id: 'existing-uuid' }] });

      await create(user, makeReq('acme123'));

      expect(scope.isDone(), 'cloudery existence lookup').to.equal(true);

      // The existing instance's fqdn is written back and the entry announced,
      // so registration can skip its own creation and downstream stays linked.
      expect(ldap.modifyCalls).to.have.length(1);
      expect(ldap.modifyCalls[0].dn).to.equal(`uid=john.doe,${USER_BASE}`);
      const changes = ldap.modifyCalls[0].changes as {
        replace: Record<string, unknown>;
      };
      expect(changes.replace.twakeWorkspaceUrl).to.equal(
        'johndoeacme123.twake.app'
      );
      expect(rabbit.calls).to.have.length(1);
      expect(rabbit.calls[0].message.workplaceFqdn).to.equal(
        'johndoeacme123.twake.app'
      );
    });

    it('reuses an existing instance whose OIDC id is the account’s, whatever its email', async () => {
      // Its own entry may hold the address already: it is not another's
      ldap.holders = [{ dn: `uid=john.doe,${USER_BASE}` }];
      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, {
          items: [
            {
              _id: 'existing-uuid',
              internal_email: 'old.john@acme.com',
              oidc: 'johndoeacme123',
            },
          ],
        });

      await create(user, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      expect(ldap.modifyCalls).to.have.length(1);
      expect(rabbit.calls).to.have.length(1);
      expect(rabbit.calls[0].message.internalEmail).to.equal(
        'john.doe@acme.com'
      );
    });

    it('reduces the slug to what the Cloudery takes', async () => {
      let body: Record<string, unknown> = {};
      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'janedoestgacme123.twake.app')
        .reply(200, { items: [] })
        .post('/api/v1/instances', b => {
          body = b as Record<string, unknown>;
          return true;
        })
        .reply(200, { id: 'inst-2', fqdn: 'janedoestgacme123.twake.app' });

      await create(
        {
          ...user,
          userName: 'Jane.Doe_stg',
          emails: [{ value: 'jane@acme.com', primary: true }],
        },
        makeReq('acme123')
      );

      expect(scope.isDone()).to.equal(true);
      expect(body.slug).to.equal('janedoestgacme123');
      expect(body.oidc).to.equal('janedoestgacme123');
    });

    it('drops every dash from the slug by default, the Cloudery refusing it', async () => {
      let body: Record<string, unknown> = {};
      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'jeanclaudedusseacme123.twake.app')
        .reply(200, { items: [] })
        .post('/api/v1/instances', b => {
          body = b as Record<string, unknown>;
          return true;
        })
        .reply(200, { id: 'inst-3', fqdn: 'jeanclaudedusseacme123.twake.app' });

      await create(
        {
          ...user,
          userName: 'jean-claude.dusse',
          emails: [{ value: 'jean-claude@acme.com', primary: true }],
        },
        makeReq('acme123')
      );

      expect(scope.isDone()).to.equal(true);
      expect(body).to.include({
        slug: 'jeanclaudedusseacme123',
        oidc: 'jeanclaudedusseacme123',
      });
    });

    it('keeps the dashes in the slug under --twake-instance-slug-dashes true, cut to the 30 characters the Cloudery takes', async () => {
      Object.assign(dm.config, { twake_instance_slug_dashes: 'true' });
      plugin = new ClouderyProvision(dm);
      let body: Record<string, unknown> = {};
      const slug = `${'a'.repeat(23)}-bbbbbb`;
      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === `${slug}.twake.app`)
        .reply(200, { items: [] })
        .post('/api/v1/instances', b => {
          body = b as Record<string, unknown>;
          return true;
        })
        .reply(200, { id: 'inst-4', fqdn: `${slug}.twake.app` });

      await create(
        {
          ...user,
          userName: `${'a'.repeat(23)}-bbbbbb`,
          emails: [{ value: 'long@acme.com', primary: true }],
        },
        makeReq('acme123')
      );

      expect(scope.isDone()).to.equal(true);
      expect(body).to.include({ slug, oidc: slug });
    });

    it('refuses an instance whose address another account holds under the same slug', async () => {
      // `john_doe` and `john.doe` reduce to one slug and share the OIDC id:
      // the directory tells them apart. No POST is registered: a create
      // attempt fails the test, as handing the instance over would.
      ldap.holders = [{ dn: `uid=john.doe,${USER_BASE}` }];
      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, {
          items: [
            {
              _id: 'johns-uuid',
              internal_email: 'john.doe@acme.com',
              oidc: 'johndoeacme123',
            },
          ],
        });

      await create(
        {
          ...user,
          userName: 'john_doe',
          emails: [{ value: 'john_doe@acme.com', primary: true }],
        },
        makeReq('acme123')
      );

      expect(scope.isDone()).to.equal(true);
      expect(ldap.modifyCalls).to.have.length(0);
      expect(rabbit.calls).to.have.length(0);
    });

    it('refuses an existing instance when the directory cannot say who holds it', async () => {
      ldap.holderLookupFails = true;
      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, {
          items: [{ _id: 'existing-uuid', oidc: 'johndoeacme123' }],
        });

      await create(user, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      expect(ldap.modifyCalls).to.have.length(0);
      expect(rabbit.calls).to.have.length(0);
    });

    it('refuses an instance whose OIDC id is another account’s', async () => {
      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, {
          items: [
            {
              _id: 'other-uuid',
              internal_email: 'john.doe@acme.com',
              oidc: 'someoneelse',
            },
          ],
        });

      await create(user, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      expect(ldap.modifyCalls).to.have.length(0);
      expect(rabbit.calls).to.have.length(0);
    });

    it('trims whitespace in the email and org id before use', async () => {
      let body: Record<string, unknown> = {};
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances', b => {
          body = b as Record<string, unknown>;
          return true;
        })
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      const spacedUser: ScimUser = {
        ...user,
        emails: [{ value: '  john.doe@acme.com  ', primary: true }],
      };
      await create(spacedUser, makeReq('  acme123  '));

      expect(scope.isDone()).to.equal(true);
      expect(body.email).to.equal('john.doe@acme.com');
      expect(body.internal_email).to.equal('john.doe@acme.com');
      expect(body.org_domain).to.equal('acme.com');
      expect(body.org_id).to.equal('acme123');
      expect(body.slug).to.equal('johndoeacme123');
      expect(ldap.modifyCalls[0].changes).to.deep.equal({
        replace: {
          twakeWorkspaceUrl: 'johndoeacme123.twake.app',
          twakeOrganizationId: 'acme123',
          twakeOrganizationRole: 'member',
          twakeInvited: 'TRUE',
          cn: 'john.doe',
          twakePhones: JSON.stringify([
            { number: '+33600000000', primary: true },
          ]),
        },
      });
    });

    it('marks the user as invited (twakeInvited=TRUE) on the entry', async () => {
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances')
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      await create(user, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      const changes = ldap.modifyCalls[0].changes as {
        replace: Record<string, unknown>;
      };
      expect(changes.replace.twakeInvited).to.equal('TRUE');
    });

    it('declares --user-class on the write, for an entry another tool created', async () => {
      dm.config.user_class = ['top', 'inetOrgPerson', 'twakeAccount'];
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances')
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      await create(user, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      expect(ldap.modifyCalls).to.have.length(1);
      expect(ldap.modifyCalls[0].options).to.deep.equal({
        declaredClasses: ['top', 'inetOrgPerson', 'twakeAccount'],
      });
    });

    it('uses the configured attribute name for the invited flag', async () => {
      dm.config.cloudery_invited_attribute = 'customInvited';
      const p = new ClouderyProvision(dm);
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances')
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      const pre = p.hooks?.scimusercreate as (
        a: [ScimUser, unknown]
      ) => Promise<unknown>;
      await pre([user, makeReq('acme123')]);
      const done = p.hooks?.scimusercreatedone as (
        u: ScimUser,
        dn: string
      ) => Promise<void>;
      await done(user, dnFor(user, makeReq('acme123')));

      expect(scope.isDone()).to.equal(true);
      const changes = ldap.modifyCalls[0].changes as {
        replace: Record<string, unknown>;
      };
      expect(changes.replace.customInvited).to.equal('TRUE');
      expect(changes.replace).to.not.have.property('twakeInvited');
    });

    it('omits twakePhones when the user has no phone numbers', async () => {
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances')
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      const { phoneNumbers: _omitted, ...noPhoneUser } = user;
      await create(noPhoneUser as ScimUser, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      const changes = ldap.modifyCalls[0].changes as {
        replace: Record<string, unknown>;
      };
      expect(changes.replace.twakeOrganizationRole).to.equal('member');
      expect(changes.replace).to.not.have.property('twakePhones');
    });

    it('uses the role from the request header when supplied', async () => {
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances')
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      await create(user, makeReq('acme123', undefined, 'owner'));

      expect(scope.isDone()).to.equal(true);
      const changes = ldap.modifyCalls[0].changes as {
        replace: Record<string, unknown>;
      };
      expect(changes.replace.twakeOrganizationRole).to.equal('owner');
    });

    it('falls back to the default role for an unknown header value', async () => {
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances')
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      await create(user, makeReq('acme123', undefined, 'superuser'));

      expect(scope.isDone()).to.equal(true);
      const changes = ldap.modifyCalls[0].changes as {
        replace: Record<string, unknown>;
      };
      expect(changes.replace.twakeOrganizationRole).to.equal('member');
    });

    it('normalises an invalid configured default role to member', async () => {
      dm.config.cloudery_default_org_role = 'Administrator';
      const p = new ClouderyProvision(dm);
      nock(CLOUDERY)
        .post('/api/v1/instances')
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      const pre = p.hooks?.scimusercreate as (
        a: [ScimUser, unknown]
      ) => Promise<unknown>;
      await pre([user, makeReq('acme123')]);
      const done = p.hooks?.scimusercreatedone as (
        u: ScimUser,
        dn: string
      ) => Promise<void>;
      await done(user, dnFor(user, makeReq('acme123')));

      const changes = ldap.modifyCalls[0].changes as {
        replace: Record<string, unknown>;
      };
      expect(changes.replace.twakeOrganizationRole).to.equal('member');
    });

    it('trims whitespace and casing from a header role and phone numbers', async () => {
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances')
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      const spacedUser: ScimUser = {
        ...user,
        phoneNumbers: [{ value: '  +33600000000  ', primary: true }],
      };
      await create(spacedUser, makeReq('acme123', undefined, '  ADMIN  '));

      expect(scope.isDone()).to.equal(true);
      const changes = ldap.modifyCalls[0].changes as {
        replace: Record<string, unknown>;
      };
      expect(changes.replace.twakeOrganizationRole).to.equal('admin');
      expect(changes.replace.twakePhones).to.equal(
        JSON.stringify([{ number: '+33600000000', primary: true }])
      );
    });

    it('inserts under the org branch supplied by the base header', async () => {
      const orgBase = `ou=users,ou=acme123,${B2B_BRANCH}`;
      nock(CLOUDERY)
        .post('/api/v1/instances')
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      await create(user, makeReq('acme123', orgBase));

      expect(ldap.modifyCalls).to.have.length(1);
      expect(ldap.modifyCalls[0].dn).to.equal(`uid=john.doe,${orgBase}`);
    });

    it('publishes with a configured routing key', async () => {
      dm.config.cozy_user_created_routing_key = 'custom.user.created';
      const p = new ClouderyProvision(dm);
      nock(CLOUDERY)
        .post('/api/v1/instances')
        .reply(200, {
          id: 'inst-1',
          fqdn: 'johndoeacme123.twake.app',
          workflow: 'wf-1',
        })
        .get('/api/v1/workflows/wf-1')
        .reply(200, { status: 'succeeded' });

      const pre = p.hooks?.scimusercreate as (
        a: [ScimUser, unknown]
      ) => Promise<unknown>;
      await pre([user, makeReq('acme123')]);
      const done = p.hooks?.scimusercreatedone as (
        u: ScimUser,
        dn: string
      ) => Promise<void>;
      await done(user, dnFor(user, makeReq('acme123')));

      expect(rabbit.calls).to.have.length(1);
      expect(rabbit.calls[0].exchange).to.equal('auth');
      expect(rabbit.calls[0].routingKey).to.equal('custom.user.created');
    });

    it('is inert for users outside the configured B2B branch', async () => {
      dm.config.scim_user_base = 'ou=users,dc=twake,dc=local'; // not under b2b
      const p = new ClouderyProvision(dm);
      const pre = p.hooks?.scimusercreate as (
        a: [ScimUser, unknown]
      ) => Promise<unknown>;
      await pre([user, makeReq('acme123')]);
      const done = p.hooks?.scimusercreatedone as (
        u: ScimUser,
        dn: string
      ) => Promise<void>;
      await done(user, dnFor(user, makeReq('acme123')));
      // No HTTP intercept registered → a call would throw; none happens.
      expect(rabbit.calls).to.have.length(0);
      expect(ldap.modifyCalls).to.have.length(0);
    });

    it('skips provisioning when the org id header is missing', async () => {
      await create(user, makeReq(undefined));
      expect(rabbit.calls).to.have.length(0);
      expect(ldap.modifyCalls).to.have.length(0);
    });

    it('does not write fqdn or publish when the workflow fails', async () => {
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances')
        .reply(200, { id: 'inst-1', fqdn: 'x.twake.app', workflow: 'wf-2' })
        .get('/api/v1/workflows/wf-2')
        .reply(200, { status: 'failed' });

      await create(user, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      expect(ldap.modifyCalls).to.have.length(0);
      expect(rabbit.calls).to.have.length(0);
      // Its reservation is kept: the Cloudery accepted the instance
      expect(ldap.reservations.map(r => r.changes)).to.deep.equal([
        { replace: { twakeWorkspaceUrl: 'johndoeacme123.twake.app' } },
      ]);
    });

    it('keeps the reservation when the Cloudery cannot be reached', async () => {
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances')
        .replyWithError('socket hang up');

      await create(user, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      expect(ldap.reservations.map(r => r.changes)).to.deep.equal([
        { replace: { twakeWorkspaceUrl: 'johndoeacme123.twake.app' } },
      ]);
      expect(ldap.modifyCalls).to.have.length(0);
      expect(rabbit.calls).to.have.length(0);
    });

    it('reserves again over its own reservation on a re-import', async () => {
      ldap.holders = [{ dn: `uid=john.doe,${USER_BASE}` }];
      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, { items: [] })
        .post('/api/v1/instances')
        .reply(200, { id: 'inst-1', fqdn: 'johndoeacme123.twake.app' });

      await create(user, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      expect(ldap.reservations).to.have.length(1);
      expect(ldap.modifyCalls).to.have.length(1);
      expect(rabbit.calls).to.have.length(1);
    });

    it('reserves the address before asking for the instance', async () => {
      let reserved: ModifyCall[] = [];
      const scope = nock(CLOUDERY)
        .post('/api/v1/instances', () => {
          reserved = [...ldap.reservations];
          return true;
        })
        .reply(200, { id: 'inst-1', fqdn: 'johndoeacme123.twake.app' });

      await create(user, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      expect(reserved).to.deep.equal([
        {
          dn: `uid=john.doe,${USER_BASE}`,
          changes: {
            replace: { twakeWorkspaceUrl: 'johndoeacme123.twake.app' },
          },
          options: { declaredClasses: dm.config.user_class },
        },
      ]);
      expect(ldap.modifyCalls).to.have.length(1);
      expect(rabbit.calls).to.have.length(1);
    });

    it('takes the reservation back when the Cloudery refuses the instance', async () => {
      const scope = nock(CLOUDERY).post('/api/v1/instances').reply(500, 'down');

      await create(user, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      expect(ldap.reservations.map(r => r.changes)).to.deep.equal([
        { replace: { twakeWorkspaceUrl: 'johndoeacme123.twake.app' } },
        { delete: { twakeWorkspaceUrl: 'johndoeacme123.twake.app' } },
      ]);
      expect(ldap.modifyCalls).to.have.length(0);
      expect(rabbit.calls).to.have.length(0);
    });

    it('asks for no instance at an address another entry holds, built or being built', async () => {
      // `john_doe`'s instance is still being built: no instance to find yet,
      // but its entry holds the address
      ldap.holders = [{ dn: `uid=john_doe,${USER_BASE}` }];
      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, { items: [] });
      const asked = nock(CLOUDERY)
        .post('/api/v1/instances')
        .optionally()
        .reply(200, { id: 'inst-1', fqdn: 'johndoeacme123.twake.app' });

      await create(user, makeReq('acme123'));

      expect(scope.isDone()).to.equal(true);
      expect(asked.activeMocks()).to.have.length(1);
      expect(ldap.reservations).to.have.length(0);
      expect(ldap.modifyCalls).to.have.length(0);
      expect(rabbit.calls).to.have.length(0);
    });
  });

  describe('delete', () => {
    // The reasons of the warnings logged, the instance left in place
    let reasons: unknown[];
    let realWarn: typeof plugin.logger.warn;
    beforeEach(() => {
      reasons = [];
      realWarn = plugin.logger.warn;
      plugin.logger.warn = ((m: unknown) => {
        reasons.push((m as { reason?: unknown }).reason);
        return plugin.logger;
      }) as typeof plugin.logger.warn;
    });
    afterEach(() => {
      plugin.logger.warn = realWarn;
    });

    it('deletes the Cloudery instance and publishes domain.user.deleted', async () => {
      const dn = `uid=john.doe,${USER_BASE}`;
      ldap.entries[dn] = {
        twakeWorkspaceUrl: 'johndoeacme123.twake.app',
        mail: 'john.doe@acme.com',
      };

      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, { items: [{ _id: 'uuid-1', oidc: 'johndoeacme123' }] })
        .delete('/api/v1/instances/uuid-1')
        .query(q => q.user_request === 'true')
        .reply(200, { workflow: 'wf-del' });

      await remove('john.doe', makeReq('acme123'));

      expect(scope.isDone(), 'search + delete').to.equal(true);
      expect(rabbit.calls).to.have.length(1);
      const call = rabbit.calls[0];
      expect(call.exchange).to.equal('b2b');
      expect(call.routingKey).to.equal('domain.user.deleted');
      expect(call.message).to.deep.equal({
        workplaceFqdn: 'johndoeacme123.twake.app',
        domain: 'acme.com',
      });
    });

    it('keeps the context of two deletes of one id in two organizations apart', async () => {
      const baseA = `ou=users,ou=a,${B2B_BRANCH}`;
      const baseB = `ou=users,ou=b,${B2B_BRANCH}`;
      const dnA = `uid=john.doe,${baseA}`;
      const dnB = `uid=john.doe,${baseB}`;
      ldap.entries[dnA] = {
        twakeWorkspaceUrl: 'johndoeacme123.twake.app',
        mail: 'john.doe@acme.com',
        twakeOrganizationId: 'acme123',
      };
      ldap.entries[dnB] = {
        twakeWorkspaceUrl: 'johndoebeta123.twake.app',
        mail: 'john.doe@beta.com',
        twakeOrganizationId: 'beta123',
      };
      ldap.holders = [];

      const pre = plugin.hooks?.scimuserdelete as unknown as (
        a: [string, unknown]
      ) => Promise<[string, unknown]>;
      await pre(['john.doe', makeReq('acme123', baseA)]);
      await pre(['john.doe', makeReq('beta123', baseB)]);

      const done = plugin.hooks?.scimuserdeletedone as (
        id: string,
        dn: string
      ) => Promise<void>;

      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, { items: [{ _id: 'uuid-a', oidc: 'johndoeacme123' }] })
        .delete('/api/v1/instances/uuid-a')
        .query(q => q.user_request === 'true')
        .reply(200, { workflow: 'wf-a' })
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoebeta123.twake.app')
        .reply(200, { items: [{ _id: 'uuid-b', oidc: 'johndoebeta123' }] })
        .delete('/api/v1/instances/uuid-b')
        .query(q => q.user_request === 'true')
        .reply(200, { workflow: 'wf-b' });

      await done('john.doe', dnA);
      await done('john.doe', dnB);

      expect(scope.isDone(), 'both instances deleted').to.equal(true);
      expect(rabbit.calls.map(c => c.message.workplaceFqdn)).to.have.members([
        'johndoeacme123.twake.app',
        'johndoebeta123.twake.app',
      ]);
    });

    it('deletes the instance and publishes nothing when the routing key is empty', async () => {
      dm.config.cozy_user_deleted_routing_key = '';
      plugin = new ClouderyProvision(dm);
      const dn = `uid=john.doe,${USER_BASE}`;
      ldap.entries[dn] = {
        twakeWorkspaceUrl: 'johndoeorg1.twake.app',
        mail: 'john.doe@example.com',
      };

      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeorg1.twake.app')
        .reply(200, { items: [{ _id: 'uuid-1', oidc: 'johndoeorg1' }] })
        .delete('/api/v1/instances/uuid-1')
        .query(q => q.user_request === 'true')
        .reply(200, { workflow: 'wf-del' });

      await remove('john.doe', makeReq('org1'));

      expect(scope.isDone(), 'search + delete').to.equal(true);
      expect(rabbit.calls).to.have.length(0);
    });

    it('does not publish when the Cloudery instance is not found', async () => {
      const dn = `uid=john.doe,${USER_BASE}`;
      ldap.entries[dn] = {
        twakeWorkspaceUrl: 'johndoeacme123.twake.app',
        mail: 'john.doe@acme.com',
      };

      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, { items: [] });

      await remove('john.doe', makeReq('acme123'));

      expect(scope.isDone(), 'lookup attempted').to.equal(true);
      // teardown did not happen → downstream must not be told it did
      expect(rabbit.calls).to.have.length(0);
    });

    it('strips a protocol from a stored workspace url before lookup', async () => {
      const dn = `uid=john.doe,${USER_BASE}`;
      ldap.entries[dn] = {
        twakeWorkspaceUrl: 'https://johndoeacme123.twake.app',
        mail: 'john.doe@acme.com',
      };

      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, { items: [{ _id: 'uuid-1', oidc: 'johndoeacme123' }] })
        .delete('/api/v1/instances/uuid-1')
        .query(q => q.user_request === 'true')
        .reply(200, { workflow: 'wf-del' });

      await remove('john.doe', makeReq('acme123'));

      expect(scope.isDone(), 'bare fqdn used for lookup').to.equal(true);
      expect(rabbit.calls[0].message).to.deep.equal({
        workplaceFqdn: 'johndoeacme123.twake.app',
        domain: 'acme.com',
      });
    });

    it('lowercases an uppercase id before resolving and deleting the instance', async () => {
      const dn = `uid=john.doe,${USER_BASE}`;
      ldap.entries[dn] = {
        twakeWorkspaceUrl: 'johndoeacme123.twake.app',
        mail: 'john.doe@acme.com',
      };

      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, { items: [{ _id: 'uuid-1', oidc: 'johndoeacme123' }] })
        .delete('/api/v1/instances/uuid-1')
        .query(q => q.user_request === 'true')
        .reply(200, { workflow: 'wf-del' });

      await remove('John.Doe', makeReq('acme123'));

      expect(scope.isDone(), 'lowercased dn resolved the instance').to.equal(
        true
      );
      expect(rabbit.calls).to.have.length(1);
      expect(rabbit.calls[0].message.workplaceFqdn).to.equal(
        'johndoeacme123.twake.app'
      );
    });

    it('skips when the entry has no stored fqdn (not ours)', async () => {
      await remove('jane.doe', makeReq('acme123'));
      expect(rabbit.calls).to.have.length(0);
    });

    // The Cloudery answering for the instance at any address, and taking
    // its DELETE: a test leaving it alone checks what is still pending
    const cloudery = (oidc?: string): nock.Scope =>
      nock(CLOUDERY)
        .get('/api/v2/instances')
        .optionally()
        .query(true)
        .reply(200, { items: [{ _id: 'uuid-1', ...(oidc ? { oidc } : {}) }] })
        .delete('/api/v1/instances/uuid-1')
        .optionally()
        .query(true)
        .reply(200, {});

    it('leaves alone an instance whose address is not the account’s slug', async () => {
      ldap.entries[`uid=john.doe,${USER_BASE}`] = {
        twakeWorkspaceUrl: 'janedoeacme123.twake.app',
        mail: 'john.doe@acme.com',
      };
      const scope = cloudery();

      await remove('john.doe', makeReq('acme123'));

      expect(scope.activeMocks(), 'no lookup, no DELETE').to.have.length(2);
      expect(rabbit.calls).to.have.length(0);
    });

    it('leaves alone an address outside --cloudery-domain', async () => {
      ldap.entries[`uid=john.doe,${USER_BASE}`] = {
        twakeWorkspaceUrl: 'johndoeacme123.other.example',
        mail: 'john.doe@acme.com',
      };
      const scope = cloudery('johndoeacme123');

      await remove('john.doe', makeReq('acme123'));

      expect(scope.activeMocks(), 'no lookup, no DELETE').to.have.length(2);
      expect(rabbit.calls).to.have.length(0);
    });

    it('leaves alone an instance whose address another entry holds', async () => {
      // `john_doe` reduces to the same slug as `john.doe`
      ldap.entries[`uid=john_doe,${USER_BASE}`] = {
        twakeWorkspaceUrl: 'johndoeacme123.twake.app',
        mail: 'john_doe@acme.com',
      };
      ldap.holders = [{ dn: `uid=john.doe,${USER_BASE}` }];
      const scope = cloudery('johndoeacme123');

      await remove('john_doe', makeReq('acme123'));

      expect(scope.activeMocks(), 'no lookup, no DELETE').to.have.length(2);
      expect(rabbit.calls).to.have.length(0);
      expect(reasons).to.deep.equal(['held_elsewhere']);
    });

    it('leaves the instance alone when the directory cannot say who holds it', async () => {
      ldap.entries[`uid=john.doe,${USER_BASE}`] = {
        twakeWorkspaceUrl: 'johndoeacme123.twake.app',
        mail: 'john.doe@acme.com',
      };
      ldap.holderLookupFails = true;
      const scope = cloudery('johndoeacme123');

      await remove('john.doe', makeReq('acme123'));

      expect(scope.activeMocks(), 'no lookup, no DELETE').to.have.length(2);
      expect(rabbit.calls).to.have.length(0);
      expect(reasons).to.deep.equal(['holder_lookup_failed']);
    });

    it('leaves alone an instance whose OIDC id is another account’s', async () => {
      ldap.entries[`uid=john.doe,${USER_BASE}`] = {
        twakeWorkspaceUrl: 'johndoeacme123.twake.app',
        mail: 'john.doe@acme.com',
      };
      const scope = cloudery('someoneelse');

      await remove('john.doe', makeReq('acme123'));

      expect(scope.activeMocks(), 'lookup, no DELETE').to.deep.equal([
        `DELETE ${CLOUDERY}:80/api/v1/instances/uuid-1`,
      ]);
      expect(rabbit.calls).to.have.length(0);
      expect(reasons).to.deep.equal(['oidc_mismatch']);
    });

    it('leaves alone an instance the Cloudery gives no OIDC id for', async () => {
      ldap.entries[`uid=john.doe,${USER_BASE}`] = {
        twakeWorkspaceUrl: 'johndoeacme123.twake.app',
        mail: 'john.doe@acme.com',
      };
      const scope = cloudery();

      await remove('john.doe', makeReq('acme123'));

      expect(scope.activeMocks(), 'lookup, no DELETE').to.deep.equal([
        `DELETE ${CLOUDERY}:80/api/v1/instances/uuid-1`,
      ]);
      expect(rabbit.calls).to.have.length(0);
      expect(reasons).to.deep.equal(['oidc_unknown']);
    });

    it('leaves the instance alone when no organization id is known', async () => {
      ldap.entries[`uid=john.doe,${USER_BASE}`] = {
        twakeWorkspaceUrl: 'johndoeacme123.twake.app',
        mail: 'john.doe@acme.com',
      };
      const scope = cloudery('johndoeacme123');

      await remove('john.doe', makeReq());

      expect(scope.activeMocks(), 'no lookup, no DELETE').to.have.length(2);
      expect(rabbit.calls).to.have.length(0);
      expect(reasons).to.deep.equal(['missing_org_id']);
    });

    it('publishes the address as stored, looking it up in lower case', async () => {
      ldap.entries[`uid=john.doe,${USER_BASE}`] = {
        twakeWorkspaceUrl: 'JohnDoeAcme123.Twake.App',
        mail: 'john.doe@acme.com',
      };
      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'johndoeacme123.twake.app')
        .reply(200, { items: [{ _id: 'uuid-1', oidc: 'johndoeacme123' }] })
        .delete('/api/v1/instances/uuid-1')
        .query(q => q.user_request === 'true')
        .reply(200, { workflow: 'wf-del' });

      await remove('john.doe', makeReq('acme123'));

      expect(scope.isDone(), 'search + delete').to.equal(true);
      expect(rabbit.calls).to.have.length(1);
      expect(rabbit.calls[0].message.workplaceFqdn).to.equal(
        'JohnDoeAcme123.Twake.App'
      );
    });

    for (const [what, address, req, orgId = 'acme123'] of [
      ['its slug', 'johndoeacme123.twake.app', makeReq('acme123')],
      [
        'a numbered form of its slug',
        'johndoeacme1232.twake.app',
        makeReq('acme123'),
      ],
      [
        'its slug, the org id read off the entry',
        'johndoeacme123.twake.app',
        makeReq(),
      ],
      [
        'its slug, the entry’s org id right and the header’s wrong',
        'johndoeacme123.twake.app',
        makeReq('other456'),
      ],
      [
        'its slug, the header’s org id right and the entry’s missing',
        'johndoeacme123.twake.app',
        makeReq('acme123'),
        null,
      ],
    ] as const)
      it(`deletes the account’s instance at ${what}`, async () => {
        ldap.entries[`uid=john.doe,${USER_BASE}`] = {
          twakeWorkspaceUrl: address,
          ...(orgId === null ? {} : { twakeOrganizationId: orgId }),
          mail: 'john.doe@acme.com',
        };
        const scope = nock(CLOUDERY)
          .get('/api/v2/instances')
          .query(q => q.fqdn === address)
          .reply(200, { items: [{ _id: 'uuid-1', oidc: 'johndoeacme123' }] })
          .delete('/api/v1/instances/uuid-1')
          .query(q => q.user_request === 'true')
          .reply(200, { workflow: 'wf-del' });

        await remove('john.doe', req);

        expect(scope.isDone(), 'search + delete').to.equal(true);
        expect(rabbit.calls).to.have.length(1);
        expect(rabbit.calls[0].message.workplaceFqdn).to.equal(address);
      });

    it('deletes the instance at the slug the other dash setting gives', async () => {
      ldap.entries[`uid=jean-claude,${USER_BASE}`] = {
        twakeWorkspaceUrl: 'jean-claudeacme123.twake.app',
        mail: 'jean-claude@acme.com',
      };
      const scope = nock(CLOUDERY)
        .get('/api/v2/instances')
        .query(q => q.fqdn === 'jean-claudeacme123.twake.app')
        .reply(200, {
          items: [{ _id: 'uuid-1', oidc: 'jean-claudeacme123' }],
        })
        .delete('/api/v1/instances/uuid-1')
        .query(q => q.user_request === 'true')
        .reply(200, { workflow: 'wf-del' });

      await remove('jean-claude', makeReq('acme123'));

      expect(scope.isDone(), 'search + delete').to.equal(true);
      expect(rabbit.calls).to.have.length(1);
    });
  });
});
