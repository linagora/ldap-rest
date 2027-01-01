/**
 * `GET /authz/delegations`: who holds a role on the organizations, in one
 * request, read through the caller's own filter.
 */
import { expect } from 'chai';
import supertest from 'supertest';
import type { Response } from 'express';

import { DM } from '../../../src/bin';
import type { AttributesList } from '../../../src/lib/ldapActions';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type { Role } from '../../../src/abstract/plugin';
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import AuthzScope from '../../../src/plugins/auth/authzScope';
import LdapGroups from '../../../src/plugins/ldap/groups';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import { skipIfMissingEnvVars } from '../../helpers/env';

class TestAuthPlugin extends AuthBase {
  name = 'testAuth';
  roles: Role[] = ['auth'] as const;
  authMethod(req: DmRequest, res: Response, next: () => void): void {
    const user = req.headers['x-test-user'];
    if (typeof user === 'string' && user) {
      req.user = user;
      return next();
    }
    res.status(401).json({ error: 'Unauthorized' });
  }
}

interface Organization {
  dn: string;
  path?: string;
  admins: string[];
  helpdesk: string[];
  readers: string[];
}

describe('Authorization delegations endpoint', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let base: string;
  let userBranch: string;
  let groupBranch: string;
  let top: string;
  let orgA: string;
  let subA: string;
  let orgB: string;
  let orgC: string;
  const ROOT = 'dl.root';
  const ADMIN_A = 'dl.admin.a';
  const ADMIN_B = 'dl.admin.b';
  const HELPDESK_A = 'dl.helpdesk.a';
  const READER_A = 'dl.reader.a';
  // Reader of the sub-organization only, attached to orgB
  const OTHER = 'dl.other';
  const IN_SUB = 'dl.user.sub';
  // Holds no role anywhere
  const NOBODY = 'dl.nobody';
  const accounts = [
    ROOT,
    ADMIN_A,
    ADMIN_B,
    HELPDESK_A,
    READER_A,
    OTHER,
    IN_SUB,
    NOBODY,
  ];
  const GROUP_A = 'dl-group-a';
  const GROUP_B = 'dl-group-b';

  const saved: Record<string, string | undefined> = {};
  const setEnv = (name: string, value: string): void => {
    if (!(name in saved)) saved[name] = process.env[name];
    process.env[name] = value;
  };

  const as = (uid: string): Record<string, string> => ({
    'X-Test-User': uid,
    Accept: 'application/json',
  });
  const dnOf = (uid: string): string => `uid=${uid},${userBranch}`;
  const dns = (organizations: Organization[]): string[] =>
    organizations.map(organization => organization.dn);
  /** Only what this suite created: other suites leave organizations behind */
  const ours = (organizations: Organization[]): Organization[] =>
    organizations.filter(organization =>
      [top, orgA, subA, orgB, orgC].includes(organization.dn)
    );
  const groupDns = (groups: { dn: string }[]): string[] =>
    groups
      .map(group => group.dn)
      .filter(dn => [GROUP_A, GROUP_B].some(cn => dn.startsWith(`cn=${cn},`)));

  before(function () {
    skipIfMissingEnvVars(this, ['DM_LDAP_DN', 'DM_LDAP_PWD', 'DM_LDAP_BASE']);
  });

  before(async function () {
    this.timeout(20000);
    base = process.env.DM_LDAP_BASE as string;
    userBranch = `ou=users,${base}`;
    top = `ou=DelegListTop,${base}`;
    orgA = `ou=A,${top}`;
    subA = `ou=Sub,${orgA}`;
    orgB = `ou=B,${top}`;
    orgC = `ou=C,${top}`;

    setEnv('DM_LDAP_TOP_ORGANIZATION', top);
    setEnv('DM_AUTHZ_HELPDESK_ATTRIBUTE', 'twakeHelpdeskLink');
    setEnv('DM_AUTHZ_READER_ATTRIBUTE', 'twakeReaderLink');
    setEnv('DM_AUTHZ_GROUP_ADMIN_ATTRIBUTE', 'twakeGroupAdminOrgLink');
    setEnv('DM_GROUP_SCHEMA', './static/schemas/twake/groups.json');

    server = new DM();
    await server.ready;
    const groupsPlugin = new LdapGroups(server);
    groupBranch = groupsPlugin.base as string;

    for (const [dn, path, roles] of [
      [top, 'DelegListTop', { twakeLocalAdminLink: [dnOf(ROOT)] }],
      [
        orgA,
        'DelegListTop / A',
        {
          twakeLocalAdminLink: [dnOf(ADMIN_A)],
          twakeHelpdeskLink: [dnOf(HELPDESK_A)],
          twakeReaderLink: [dnOf(READER_A)],
        },
      ],
      [
        subA,
        'DelegListTop / A / Sub',
        {
          twakeReaderLink: [dnOf(ADMIN_A), dnOf(HELPDESK_A), dnOf(OTHER)],
        },
      ],
      [orgB, 'DelegListTop / B', { twakeLocalAdminLink: [dnOf(ADMIN_B)] }],
      [orgC, 'DelegListTop / C', {}],
    ] as [string, string, AttributesList][]) {
      await server.ldap.delete(dn).catch(() => undefined);
      await server.ldap.add(dn, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou: dn.split(',')[0].slice(3),
        twakeDepartmentPath: path,
        ...roles,
      });
    }

    for (const [uid, organization] of [
      [ROOT, top],
      [ADMIN_A, orgA],
      [ADMIN_B, orgB],
      [HELPDESK_A, orgA],
      [READER_A, orgA],
      [OTHER, orgB],
      [IN_SUB, subA],
      [NOBODY, orgC],
    ] as [string, string][]) {
      await server.ldap.delete(dnOf(uid)).catch(() => undefined);
      await server.ldap.add(dnOf(uid), {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid,
        cn: uid,
        sn: 'Delegation',
        givenName: 'Test',
        displayName: `Test ${uid}`,
        mail: `${uid}@example.com`,
        twakeDepartmentLink: organization,
        twakeDepartmentPath: 'DelegListTop',
      });
    }

    for (const [cn, delegated, member] of [
      [GROUP_A, orgA, IN_SUB],
      [GROUP_B, orgB, OTHER],
    ]) {
      await server.ldap
        .delete(`cn=${cn},${groupBranch}`)
        .catch(() => undefined);
      await server.ldap.add(`cn=${cn},${groupBranch}`, {
        objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
        cn,
        // Attached to the top: only a delegation shows it below
        twakeDepartmentLink: top,
        twakeDepartmentPath: 'DelegListTop',
        twakeGroupAdminOrgLink: [delegated],
        member: dnOf(member),
      });
    }

    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    await server.registerPlugin('authzLinid1', new AuthzLinid1(server));
    await server.registerPlugin('ldapGroups', groupsPlugin);
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    const scope = new AuthzScope(server);
    await server.registerPlugin('authzScope', scope);
    scope.afterLoad();
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  after(async () => {
    if (server) {
      for (const cn of [GROUP_A, GROUP_B])
        await server.ldap
          .delete(`cn=${cn},${groupBranch}`)
          .catch(() => undefined);
      for (const uid of accounts)
        await server.ldap.delete(dnOf(uid)).catch(() => undefined);
      for (const dn of [subA, orgA, orgB, orgC, top])
        await server.ldap.delete(dn).catch(() => undefined);
    }
    for (const [name, previous] of Object.entries(saved)) {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });

  const delegations = (
    uid: string,
    query: Record<string, string | number> = {}
  ): ReturnType<ReturnType<typeof supertest>['get']> =>
    request.get('/api/v1/authz/delegations').query(query).set(as(uid));

  describe('a listing the directory cuts at its size limit', () => {
    it('should warn once for every spelling of a base, in a capped set', async () => {
      const scope = server.loadedPlugins.authzScope as AuthzScope;
      const inner = scope as unknown as {
        sizeLimitWarned: Set<string>;
        warnSizeLimit(walk: string, base: string, message: string): void;
        logger: { warn: unknown };
      };
      const ldap = server.ldap;
      const original = ldap.search.bind(ldap);
      ldap.search = (async (...args: Parameters<typeof ldap.search>) => {
        if (args[0].paged && args[1] && /DelegListTop/i.test(args[1]))
          throw Object.assign(new Error('Size Limit Exceeded'), { code: 4 });
        return original(...args);
      }) as typeof ldap.search;
      const size = inner.sizeLimitWarned.size;
      try {
        for (const base of [top, top.toUpperCase(), top.replace(/,/g, ' , ')]) {
          const res = await delegations(ROOT, { base });
          expect(res.status, JSON.stringify(res.body)).to.equal(200);
        }
        expect(inner.sizeLimitWarned.size).to.equal(size + 1);
        // Both walks, one key for each base however it is written
        inner.sizeLimitWarned.clear();
        inner.warnSizeLimit('transit', 'ou=A,dc=x', 'x');
        inner.warnSizeLimit('transit', 'OU=a, DC=X', 'x');
        inner.warnSizeLimit('delegations', 'ou=a,dc=x', 'x');
        expect([...inner.sizeLimitWarned]).to.deep.equal([
          'transit:ou=a,dc=x',
          'delegations:ou=a,dc=x',
        ]);

        // Past the cap, a new base is no longer said at warn
        for (let i = 0; i < 600; i++)
          inner.warnSizeLimit('delegations', `ou=${i},dc=x`, 'x');
        expect(inner.sizeLimitWarned.size).to.equal(500);
        const { warn } = inner.logger;
        let warned = 0;
        inner.logger.warn = () => warned++;
        try {
          inner.warnSizeLimit('delegations', 'ou=new,dc=x', 'x');
        } finally {
          inner.logger.warn = warn;
        }
        expect(warned).to.equal(0);
      } finally {
        ldap.search = original;
        inner.sizeLimitWarned.clear();
      }
    });
  });

  describe('over a subtree', () => {
    it('should list every organization naming a role holder, by path', async () => {
      const res = await delegations(ROOT);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const organizations = ours(res.body.organizations as Organization[]);
      // orgC names nobody
      expect(dns(organizations)).to.deep.equal([top, orgA, subA, orgB]);
      const a = organizations.find(organization => organization.dn === orgA)!;
      expect(a).to.include({ path: 'DelegListTop / A' });
      expect(a.admins).to.deep.equal([dnOf(ADMIN_A)]);
      expect(a.helpdesk).to.deep.equal([dnOf(HELPDESK_A)]);
      expect(a.readers).to.deep.equal([dnOf(READER_A)]);
      expect(groupDns(res.body.groups as { dn: string }[])).to.have.members([
        `cn=${GROUP_A},${groupBranch}`,
        `cn=${GROUP_B},${groupBranch}`,
      ]);
      const groupA = (
        res.body.groups as { dn: string; organizations: string[] }[]
      ).find(group => group.dn === `cn=${GROUP_A},${groupBranch}`)!;
      expect(groupA.organizations).to.deep.equal([orgA]);
      expect(res.body.truncated).to.equal(false);
      expect(res.body).not.to.have.property('enclosing');
    });

    it('should show a local administrator only what they read', async () => {
      const res = await delegations(ADMIN_A);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(dns(ours(res.body.organizations as Organization[]))).to.deep.equal(
        [orgA, subA]
      );
      expect(groupDns(res.body.groups as { dn: string }[])).to.deep.equal([
        `cn=${GROUP_A},${groupBranch}`,
      ]);
    });

    it('should keep a subtree the caller does not read hidden', async () => {
      const res = await delegations(ADMIN_A, { base: orgB });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.organizations).to.deep.equal([]);
      expect(res.body.groups).to.deep.equal([]);
    });

    it('should answer a missing subtree as one the caller does not read', async () => {
      const res = await delegations(ADMIN_A, { base: `ou=Missing,${top}` });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.organizations).to.deep.equal([]);
      expect(res.body.groups).to.deep.equal([]);
    });

    it('should list the groups delegating above the subtree', async () => {
      // GROUP_A delegates orgA, which encloses subA
      const res = await delegations(ADMIN_A, { base: subA });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(dns(res.body.organizations as Organization[])).to.deep.equal([
        subA,
      ]);
      expect(groupDns(res.body.groups as { dn: string }[])).to.deep.equal([
        `cn=${GROUP_A},${groupBranch}`,
      ]);
    });

    it('should list only the groups delegating within the subtree', async () => {
      const res = await delegations(ROOT, { base: orgB });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(dns(res.body.organizations as Organization[])).to.deep.equal([
        orgB,
      ]);
      expect(groupDns(res.body.groups as { dn: string }[])).to.deep.equal([
        `cn=${GROUP_B},${groupBranch}`,
      ]);
    });

    it('should answer at most limit organizations, and say more matched', async () => {
      const res = await delegations(ROOT, { base: top, limit: 1 });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(dns(res.body.organizations as Organization[])).to.deep.equal([
        top,
      ]);
      expect(res.body.truncated).to.equal(true);
    });
  });

  describe('along the chain of an entry', () => {
    it('should list the organizations from the entry up, and the effective roles', async () => {
      const res = await delegations(ADMIN_A, { entry: dnOf(IN_SUB) });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      // The top is out of reach: left out, and said to be there
      expect(dns(res.body.organizations as Organization[])).to.deep.equal([
        subA,
        orgA,
      ]);
      expect(res.body.enclosing).to.equal(true);
      // The strongest role along the chain, each holder once
      expect(res.body.effective.admins).to.deep.equal([dnOf(ADMIN_A)]);
      expect(res.body.effective.helpdesk).to.deep.equal([dnOf(HELPDESK_A)]);
      expect(res.body.effective.readers).to.have.members([
        dnOf(OTHER),
        dnOf(READER_A),
      ]);
      expect(groupDns(res.body.groups as { dn: string }[])).to.deep.equal([
        `cn=${GROUP_A},${groupBranch}`,
      ]);
    });

    it('should reach the top for whoever reads it', async () => {
      const res = await delegations(ROOT, { entry: dnOf(IN_SUB) });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(dns(res.body.organizations as Organization[])).to.deep.equal([
        subA,
        orgA,
        top,
      ]);
      expect(res.body.enclosing).to.equal(false);
      expect(res.body.effective.admins).to.have.members([
        dnOf(ADMIN_A),
        dnOf(ROOT),
      ]);
    });

    it('should start from the organization itself, for a reader too', async () => {
      const res = await delegations(READER_A, { entry: orgA });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(dns(res.body.organizations as Organization[])).to.deep.equal([
        orgA,
      ]);
      expect(res.body.enclosing).to.equal(true);
    });

    it('should not find an entry the caller does not read', async () => {
      const res = await delegations(ADMIN_A, { entry: dnOf(ADMIN_B) });
      expect(res.status, JSON.stringify(res.body)).to.equal(404);
    });

    it('should not find a missing entry', async () => {
      const res = await delegations(ADMIN_A, {
        entry: `uid=dl.missing,${userBranch}`,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(404);
    });
  });

  describe('for an account', () => {
    it('should list the organizations naming it, and the groups it acts on', async () => {
      const res = await delegations(ADMIN_A, { account: dnOf(HELPDESK_A) });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(dns(res.body.organizations as Organization[])).to.deep.equal([
        orgA,
        subA,
      ]);
      expect(groupDns(res.body.groups as { dn: string }[])).to.deep.equal([
        `cn=${GROUP_A},${groupBranch}`,
      ]);
    });

    it('should not name the roles of an account outside what the caller reads', async () => {
      const res = await delegations(ADMIN_A, { account: dnOf(ADMIN_B) });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.organizations).to.deep.equal([]);
      expect(res.body.groups).to.deep.equal([]);
    });
  });

  describe('refusals', () => {
    it('should refuse a caller holding no branch', async () => {
      const res = await delegations(NOBODY);
      expect(res.status, JSON.stringify(res.body)).to.equal(403);
    });

    it('should refuse more than one mode', async () => {
      const res = await delegations(ROOT, { base: top, entry: orgA });
      expect(res.status, JSON.stringify(res.body)).to.equal(400);
    });

    it('should refuse an anonymous caller', async () => {
      const res = await request
        .get('/api/v1/authz/delegations')
        .set('Accept', 'application/json');
      expect(res.status).to.equal(401);
    });

    it('should answer 404 when no plugin names role holders', async () => {
      const bare = new DM();
      await bare.ready;
      bare.app.use((req, _res, next) => {
        (req as DmRequest).user = ROOT;
        next();
      });
      const scope = new AuthzScope(bare);
      await bare.registerPlugin('authzScope', scope);
      scope.afterLoad();
      bare.setupErrorMiddleware();
      const res = await supertest(bare.app)
        .get('/api/v1/authz/delegations')
        .set('Accept', 'application/json');
      expect(res.status, JSON.stringify(res.body)).to.equal(404);
    });
  });
});
