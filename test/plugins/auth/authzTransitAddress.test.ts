/**
 * `--authz-transit-target-attribute` and `--authz-transit-note-attribute`:
 * a hand-over says which organization the entry is for, with a note; only
 * an administrator writing that organization, or a branch above it, claims
 * the entry, and the hand-over is announced through `onTransitHandOver`.
 */
import { expect } from 'chai';
import supertest from 'supertest';
import type { Response } from 'express';

import { DM } from '../../../src/bin';
import type { TransitHandOver } from '../../../src/hooks';
import type {
  AttributesList,
  SearchResult,
} from '../../../src/lib/ldapActions';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type { Role } from '../../../src/abstract/plugin';
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import AuthzScope from '../../../src/plugins/auth/authzScope';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import { keptTransitAddress } from '../../../src/lib/authz/transit';
import type DmPlugin from '../../../src/abstract/plugin';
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

const TARGET = 'twakeTransitTarget';
const LINK = 'twakeDepartmentLink';
const NOTE = 'twakeTransitNote';
const SENDER = 'addr.sender';
const ENGINEER = 'addr.engineer';
const MARKETER = 'addr.marketer';
/** Named reader, then helpdesk, of Marketing: they write no branch */
const READER = 'addr.reader';
const HELPER = 'addr.helper';
const as = (uid: string): Record<string, string> => ({
  'X-Test-User': uid,
  Accept: 'application/json',
});

interface Ctx {
  server: DM;
  request: ReturnType<typeof supertest>;
  userBranch: string;
  groupBranch: string;
  sales: string;
  engineering: string;
  backend: string;
  marketing: string;
  transit: string;
  /** The values of one attribute of an entry, read as the server */
  stored(dn: string, attr: string): Promise<string[]>;
}

/**
 * A server with a transit branch, the address options as given, and three
 * administrators: of Sales, of Engineering (above Backend), of Marketing.
 */
function addressSuite(
  title: string,
  options: {
    target?: string;
    note?: string;
    /** `--authz-transit-target-base`, from the top organization */
    bases?: (top: string) => string[];
  },
  accounts: string[],
  groups: string[],
  tests: (ctx: Ctx) => void
): void {
  describe(title, function () {
    const ctx = {} as Ctx;
    const saved: Record<string, string | undefined> = {};

    before(function () {
      skipIfMissingEnvVars(this, [
        'DM_LDAP_DN',
        'DM_LDAP_PWD',
        'DM_LDAP_BASE',
        'DM_LDAP_TOP_ORGANIZATION',
      ]);
    });

    before(async function () {
      this.timeout(30000);
      const top = process.env.DM_LDAP_TOP_ORGANIZATION as string;
      ctx.userBranch = `ou=users,${process.env.DM_LDAP_BASE}`;
      ctx.sales = `ou=AddrSales,${top}`;
      ctx.engineering = `ou=AddrEngineering,${top}`;
      ctx.backend = `ou=AddrBackend,${ctx.engineering}`;
      ctx.marketing = `ou=AddrMarketing,${top}`;
      ctx.transit = `ou=AddrTransit,${top}`;

      const env: Record<string, string | undefined> = {
        DM_AUTHZ_TRANSIT_BRANCH: ctx.transit,
        DM_AUTHZ_TRANSIT_TARGET_ATTRIBUTE: options.target,
        DM_AUTHZ_TRANSIT_NOTE_ATTRIBUTE: options.note,
        DM_AUTHZ_TRANSIT_TARGET_BASES: options.bases?.(top).join(';'),
        DM_AUTHZ_READER_ATTRIBUTE: 'twakeReaderLink',
        DM_AUTHZ_HELPDESK_ATTRIBUTE: 'twakeHelpdeskLink',
        DM_LDAP_FLAT_SCHEMA: './static/schemas/twake/users.json',
      };
      for (const [key, value] of Object.entries(env)) {
        saved[key] = process.env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }

      ctx.server = new DM();
      await ctx.server.ready;
      const groupsPlugin = new LdapGroups(ctx.server);
      ctx.groupBranch = groupsPlugin.base as string;
      const dnOf = (uid: string): string => `uid=${uid},${ctx.userBranch}`;

      for (const dn of [ctx.backend, ctx.engineering, ctx.sales])
        await ctx.server.ldap.delete(dn).catch(() => undefined);
      for (const [dn, ou, admins] of [
        [ctx.sales, 'AddrSales', [SENDER]],
        [ctx.engineering, 'AddrEngineering', [ENGINEER]],
        [ctx.backend, 'AddrBackend', []],
        [ctx.marketing, 'AddrMarketing', [MARKETER]],
        [ctx.transit, 'AddrTransit', []],
      ] as [string, string, string[]][]) {
        await ctx.server.ldap.delete(dn).catch(() => undefined);
        await ctx.server.ldap.add(dn, {
          objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
          ou,
          twakeDepartmentPath: ou,
          ...(admins.length ? { twakeLocalAdminLink: admins.map(dnOf) } : {}),
          ...(dn === ctx.marketing
            ? {
                twakeReaderLink: [dnOf(READER)],
                twakeHelpdeskLink: [dnOf(HELPER)],
              }
            : {}),
        });
      }

      const account = (uid: string, org: string): AttributesList => ({
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid,
        cn: uid,
        sn: 'Address',
        givenName: 'Test',
        displayName: 'Test Address',
        mail: `${uid}@example.com`,
        twakeDepartmentLink: org,
        twakeDepartmentPath: 'AddrOrg',
      });
      for (const uid of [
        SENDER,
        ENGINEER,
        MARKETER,
        READER,
        HELPER,
        ...accounts,
      ]) {
        await ctx.server.ldap.delete(dnOf(uid)).catch(() => undefined);
        await ctx.server.ldap.add(
          dnOf(uid),
          account(
            uid,
            uid === ENGINEER
              ? ctx.engineering
              : uid === MARKETER
                ? ctx.marketing
                : ctx.sales
          )
        );
      }
      for (const cn of groups) {
        const dn = `cn=${cn},${ctx.groupBranch}`;
        await ctx.server.ldap.delete(dn).catch(() => undefined);
        await ctx.server.ldap.add(dn, {
          objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
          cn,
          member: dnOf(SENDER),
          twakeDepartmentLink: ctx.sales,
          twakeDepartmentPath: 'AddrSales',
        });
      }

      await ctx.server.registerPlugin(
        'testAuth',
        new TestAuthPlugin(ctx.server)
      );
      // Before the authorization plugin: with a target base, its
      // composition check asks for the plugin serving the search
      const scope = new AuthzScope(ctx.server);
      await ctx.server.registerPlugin('authzScope', scope);
      await ctx.server.registerPlugin(
        'authzLinid1',
        new AuthzLinid1(ctx.server)
      );
      await ctx.server.registerPlugin(
        'ldapFlatGeneric',
        new LdapFlatGeneric(ctx.server)
      );
      await ctx.server.registerPlugin('ldapGroups', groupsPlugin);
      await ctx.server.registerPlugin(
        'ldapOrganizations',
        new LdapOrganizations(ctx.server)
      );
      scope.afterLoad();
      ctx.server.setupErrorMiddleware();
      ctx.request = supertest(ctx.server.app);
    });

    after(async () => {
      if (!ctx.server) return;
      for (const uid of [
        SENDER,
        ENGINEER,
        MARKETER,
        READER,
        HELPER,
        ...accounts,
      ])
        await ctx.server.ldap
          .delete(`uid=${uid},${ctx.userBranch}`)
          .catch(() => undefined);
      for (const cn of groups)
        await ctx.server.ldap
          .delete(`cn=${cn},${ctx.groupBranch}`)
          .catch(() => undefined);
      for (const dn of [
        ctx.backend,
        ctx.engineering,
        ctx.sales,
        ctx.marketing,
        ctx.transit,
      ])
        await ctx.server.ldap.delete(dn).catch(() => undefined);
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    ctx.stored = async (dn: string, attr: string): Promise<string[]> => {
      const res = (await ctx.server.ldap.search(
        { paged: false, scope: 'base', attributes: [attr] },
        dn
      )) as SearchResult;
      const value = res.searchEntries[0]?.[attr];
      if (value === undefined) return [];
      return (Array.isArray(value) ? value : [value]).map(String);
    };

    tests(ctx);
  });
}

const HANDED = 'addr.handed';
const CLAIMED = 'addr.claimed';
const REDIRECTED = 'addr.redirected';
const OPEN = 'addr.open';
const NOTED = 'addr.noted';
const ELSEWHERE = 'addr.elsewhere';
const NOT_ORG = 'addr.notorg';
const LONG = 'addr.long';
const PARKED = 'addr.parked';
const LOOSE = 'addr.loose';
const GROUP = 'addr-group';

addressSuite(
  'Transit: handing an entry over to an organization',
  { target: TARGET, note: NOTE },
  [
    HANDED,
    CLAIMED,
    REDIRECTED,
    OPEN,
    NOTED,
    ELSEWHERE,
    NOT_ORG,
    LONG,
    PARKED,
    LOOSE,
  ],
  [GROUP],
  ctx => {
    const userDn = (uid: string): string => `uid=${uid},${ctx.userBranch}`;
    const move = (
      uid: string,
      caller: string,
      body: Record<string, string>
    ): supertest.Test =>
      ctx.request
        .post(`/api/v1/ldap/users/${uid}/move`)
        .set(as(caller))
        .send(body);
    const handOver = (
      uid: string,
      extra: Record<string, string> = {}
    ): supertest.Test =>
      move(uid, SENDER, { targetOrgDn: ctx.transit, ...extra });

    let announced: TransitHandOver[];
    const listen = (handOver: TransitHandOver): void => {
      announced.push(handOver);
    };
    before(() => {
      ctx.server.hookBus.subscribe('onTransitHandOver', listen);
    });
    after(() => {
      ctx.server?.hookBus.unsubscribe('onTransitHandOver', listen);
    });
    beforeEach(() => {
      announced = [];
    });

    it('keeps the addressee and the note on the entry in transit', async () => {
      const res = await handOver(HANDED, {
        transitTarget: ctx.backend,
        transitNote: 'Moves to Backend on 5 January',
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await ctx.stored(userDn(HANDED), TARGET)).to.deep.equal([
        ctx.backend,
      ]);
      expect(await ctx.stored(userDn(HANDED), NOTE)).to.deep.equal([
        'Moves to Backend on 5 January',
      ]);
    });

    it('announces the addressed hand-over once', async () => {
      const res = await handOver(ELSEWHERE, {
        transitTarget: ctx.marketing,
        transitNote: 'For Marketing',
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      await ctx.server.hookBus.settled();
      expect(announced).to.have.length(1);
      expect(announced[0].dn.toLowerCase()).to.equal(
        userDn(ELSEWHERE).toLowerCase()
      );
      expect(announced[0].target).to.equal(ctx.marketing);
      expect(announced[0].note).to.equal('For Marketing');
      expect(announced[0].context.actor).to.be.a('string');
    });

    it('returns both with the entry and in the transit listing', async () => {
      const entry = await ctx.request
        .get(`/api/v1/ldap/users/${HANDED}`)
        .set(as(MARKETER));
      expect(entry.status, JSON.stringify(entry.body)).to.equal(200);
      expect(String(entry.body[TARGET])).to.equal(ctx.backend);
      expect(String(entry.body[NOTE])).to.equal(
        'Moves to Backend on 5 January'
      );

      const listing = await ctx.request
        .get(
          `/api/v1/ldap/organizations/${encodeURIComponent(ctx.transit)}/subnodes`
        )
        .set(as(MARKETER));
      expect(listing.status, JSON.stringify(listing.body)).to.equal(200);
      const row = (listing.body as AttributesList[]).find(
        one => String(one.uid) === HANDED
      );
      expect(row, 'listed in transit').to.not.equal(undefined);
      expect(String(row![TARGET])).to.equal(ctx.backend);
    });

    it('lets no one but the addressee claim it', async () => {
      const res = await move(HANDED, MARKETER, {
        targetOrgDn: ctx.marketing,
      });
      expect(res.status).to.equal(403);
      expect(await ctx.stored(userDn(HANDED), LINK)).to.deep.equal([
        ctx.transit,
      ]);
      expect(await ctx.stored(userDn(HANDED), TARGET)).to.deep.equal([
        ctx.backend,
      ]);
    });

    it('lets no one but the addressee give it another addressee', async () => {
      const res = await move(HANDED, MARKETER, {
        targetOrgDn: ctx.transit,
        transitTarget: ctx.marketing,
      });
      expect(res.status).to.equal(403);
      expect(await ctx.stored(userDn(HANDED), TARGET)).to.deep.equal([
        ctx.backend,
      ]);
      expect(await ctx.stored(userDn(HANDED), NOTE)).to.deep.equal([
        'Moves to Backend on 5 January',
      ]);
    });

    it('lets an administrator above the addressee claim it, and clears both', async () => {
      const first = await handOver(CLAIMED, {
        transitTarget: ctx.backend,
        transitNote: 'Yours',
      });
      expect(first.status, JSON.stringify(first.body)).to.equal(200);
      const res = await move(CLAIMED, ENGINEER, {
        targetOrgDn: ctx.engineering,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await ctx.stored(userDn(CLAIMED), TARGET)).to.deep.equal([]);
      expect(await ctx.stored(userDn(CLAIMED), NOTE)).to.deep.equal([]);
    });

    it('lets the addressee give it another addressee', async () => {
      const first = await handOver(REDIRECTED, {
        transitTarget: ctx.backend,
      });
      expect(first.status, JSON.stringify(first.body)).to.equal(200);
      const res = await move(REDIRECTED, ENGINEER, {
        targetOrgDn: ctx.transit,
        transitTarget: ctx.marketing,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      await ctx.server.hookBus.settled();
      expect(await ctx.stored(userDn(REDIRECTED), TARGET)).to.deep.equal([
        ctx.marketing,
      ]);
      expect(announced.map(one => one.target)).to.deep.equal([
        ctx.backend,
        ctx.marketing,
      ]);
    });

    it('leaves an entry with no addressee to any administrator', async () => {
      const first = await handOver(OPEN);
      expect(first.status, JSON.stringify(first.body)).to.equal(200);
      await ctx.server.hookBus.settled();
      expect(announced).to.have.length(0);
      const res = await move(OPEN, MARKETER, { targetOrgDn: ctx.marketing });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
    });

    describe('an entry left in transit', () => {
      const put = (
        uid: string,
        caller: string,
        replace: Record<string, string>
      ): supertest.Test =>
        ctx.request
          .put(`/api/v1/ldap/users/${uid}`)
          .set(as(caller))
          .send({ replace });

      before(async () => {
        await ctx.server.ldap.modify(userDn(PARKED), {
          replace: { [LINK]: ctx.transit },
        });
        // A link is never removed through the server: created without one
        await ctx.server.ldap.delete(userDn(LOOSE));
        await ctx.server.ldap.add(userDn(LOOSE), {
          objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
          uid: LOOSE,
          cn: LOOSE,
          sn: 'Address',
          givenName: 'Test',
          displayName: 'Test Address',
          mail: `${LOOSE}@example.com`,
        });
      });

      for (const caller of [READER, HELPER, MARKETER])
        for (const uid of [PARKED, LOOSE])
          it(`keeps the attributes of ${uid} from ${caller}, its link sent along`, async () => {
            const changes: Record<string, string>[] = [
              { displayName: 'Changed' },
              { userPassword: 'changed' },
            ];
            for (const change of changes) {
              const res = await put(uid, caller, {
                [LINK]: ctx.transit,
                ...change,
              });
              expect(res.status, JSON.stringify(res.body)).to.equal(403);
            }
            expect(await ctx.stored(userDn(uid), 'displayName')).to.deep.equal([
              'Test Address',
            ]);
            expect(await ctx.stored(userDn(uid), 'userPassword')).to.deep.equal(
              []
            );
          });

      for (const caller of [READER, HELPER])
        it(`is not handed over again by ${caller}`, async () => {
          const res = await move(PARKED, caller, {
            targetOrgDn: ctx.transit,
            transitTarget: ctx.marketing,
          });
          expect(res.status).to.equal(403);
          expect(await ctx.stored(userDn(PARKED), TARGET)).to.deep.equal([]);
        });

      it('is claimed with other changes by who writes the destination', async () => {
        const res = await put(LOOSE, MARKETER, {
          [LINK]: ctx.marketing,
          displayName: 'Claimed',
        });
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(await ctx.stored(userDn(LOOSE), 'displayName')).to.deep.equal([
          'Claimed',
        ]);
      });

      it('is handed over again by an administrator, with a note', async () => {
        const res = await move(PARKED, MARKETER, {
          targetOrgDn: ctx.transit,
          transitTarget: ctx.backend,
          transitNote: 'For Backend',
        });
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(await ctx.stored(userDn(PARKED), TARGET)).to.deep.equal([
          ctx.backend,
        ]);
      });
    });

    it('takes a note without an addressee', async () => {
      const first = await handOver(NOTED, { transitNote: 'Anyone' });
      expect(first.status, JSON.stringify(first.body)).to.equal(200);
      expect(await ctx.stored(userDn(NOTED), NOTE)).to.deep.equal(['Anyone']);
      expect(await ctx.stored(userDn(NOTED), TARGET)).to.deep.equal([]);
      const res = await move(NOTED, MARKETER, { targetOrgDn: ctx.marketing });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await ctx.stored(userDn(NOTED), NOTE)).to.deep.equal([]);
    });

    it('addresses only an organization', async () => {
      for (const transitTarget of [
        userDn(MARKETER),
        `ou=Nowhere,${ctx.marketing}`,
        ctx.transit,
      ]) {
        const res = await handOver(NOT_ORG, { transitTarget });
        expect(res.status, transitTarget).to.equal(400);
      }
      expect(await ctx.stored(userDn(NOT_ORG), LINK)).to.deep.equal([
        ctx.sales,
      ]);
      expect(await ctx.stored(userDn(NOT_ORG), TARGET)).to.deep.equal([]);
    });

    it('judges the caller before the addressee, so it cannot probe DNs', async () => {
      const targets = [
        ctx.backend,
        `ou=Nowhere,${ctx.marketing}`,
        userDn(MARKETER),
      ];
      // One they cannot read, one they read in transit but may not claim
      for (const [uid, expected] of [
        [NOT_ORG, 404],
        [HANDED, 403],
      ] as [string, number][]) {
        for (const transitTarget of targets) {
          const res = await move(uid, MARKETER, {
            targetOrgDn: ctx.transit,
            transitTarget,
          });
          expect(res.status, `${uid} ${transitTarget}`).to.equal(expected);
        }
        for (const transitTarget of targets) {
          const res = await ctx.request
            .put(`/api/v1/ldap/users/${uid}`)
            .set(as(MARKETER))
            .send({ replace: { [TARGET]: transitTarget } });
          expect(res.status, `PUT ${uid} ${transitTarget}`).to.equal(403);
        }
      }
      expect(await ctx.stored(userDn(NOT_ORG), LINK)).to.deep.equal([
        ctx.sales,
      ]);
      expect(await ctx.stored(userDn(NOT_ORG), TARGET)).to.deep.equal([]);
      expect(await ctx.stored(userDn(HANDED), TARGET)).to.deep.equal([
        ctx.backend,
      ]);
    });

    it('writes no addressee on a move that does not end in transit', async () => {
      const res = await move(NOT_ORG, SENDER, {
        targetOrgDn: ctx.sales,
        transitTarget: ctx.backend,
      });
      expect(res.status).to.equal(400);
      expect(await ctx.stored(userDn(NOT_ORG), TARGET)).to.deep.equal([]);
    });

    it('refuses a note over 500 characters', async () => {
      const res = await handOver(LONG, { transitNote: 'x'.repeat(501) });
      expect(res.status).to.equal(400);
      expect(await ctx.stored(userDn(LONG), NOTE)).to.deep.equal([]);
      const ok = await handOver(LONG, { transitNote: 'é'.repeat(500) });
      expect(ok.status, JSON.stringify(ok.body)).to.equal(200);
    });

    it('addresses a group the same way', async () => {
      const groupDn = `cn=${GROUP},${ctx.groupBranch}`;
      const first = await ctx.request
        .post(`/api/v1/ldap/groups/${GROUP}/move`)
        .set(as(SENDER))
        .send({
          targetOrgDn: ctx.transit,
          transitTarget: ctx.backend,
          transitNote: 'Group for Backend',
        });
      expect(first.status, JSON.stringify(first.body)).to.equal(200);
      expect(await ctx.stored(groupDn, TARGET)).to.deep.equal([ctx.backend]);
      const refused = await ctx.request
        .post(`/api/v1/ldap/groups/${GROUP}/move`)
        .set(as(MARKETER))
        .send({ targetOrgDn: ctx.marketing });
      expect(refused.status).to.equal(403);
      expect(await ctx.stored(groupDn, LINK)).to.deep.equal([ctx.transit]);
      expect(await ctx.stored(groupDn, TARGET)).to.deep.equal([ctx.backend]);
      const claimed = await ctx.request
        .post(`/api/v1/ldap/groups/${GROUP}/move`)
        .set(as(ENGINEER))
        .send({ targetOrgDn: ctx.backend });
      expect(claimed.status, JSON.stringify(claimed.body)).to.equal(200);
      expect(await ctx.stored(groupDn, TARGET)).to.deep.equal([]);
      expect(await ctx.stored(groupDn, NOTE)).to.deep.equal([]);
    });

    it('names in the scope the attributes the moves write', async () => {
      const res = await ctx.request
        .get('/api/v1/authz/scope')
        .set(as(MARKETER));
      const kept = keptTransitAddress(ctx.server.loadedPlugins);
      expect(res.body.transitAddress).to.deep.include({
        targetAttribute: kept?.target,
        noteAttribute: kept?.note,
      });
    });

    it('refuses to start when two plugins keep the address apart', () => {
      const other = {
        name: 'otherAuthz',
        roles: ['authz'],
        transitAddress: () => ({ target: 'title', note: 'description' }),
      } as unknown as DmPlugin;
      const plugins = ctx.server.loadedPlugins;
      expect(keptTransitAddress(plugins)).to.deep.equal({
        target: TARGET,
        note: NOTE,
      });
      plugins.otherAuthz = other;
      try {
        expect(() => keptTransitAddress(plugins)).to.throw(
          /different attributes/
        );
        const authz = plugins.authzLinid1 as AuthzLinid1;
        expect(() => authz.assertComposition()).to.throw(
          /different attributes/
        );
        (other as unknown as { transitAddress: () => unknown }).transitAddress =
          (): unknown => ({ target: TARGET.toLowerCase(), note: NOTE });
        expect(() => authz.assertComposition()).to.not.throw();
      } finally {
        delete plugins.otherAuthz;
      }
    });

    it('names both attributes in the scope', async () => {
      const res = await ctx.request.get('/api/v1/authz/scope').set(as(SENDER));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.transitAddress).to.deep.equal({
        targetAttribute: TARGET,
        noteAttribute: NOTE,
        noteMaxLength: 500,
        targetBases: [],
      });
    });

    it('answers no addressee search without a base', async () => {
      const res = await ctx.request
        .get('/api/v1/authz/transit-targets?q=Addr')
        .set(as(SENDER));
      expect(res.status).to.equal(404);
      const scope = await ctx.request
        .get('/api/v1/authz/scope')
        .set(as(SENDER));
      expect(scope.body.transitAddress.targetBases).to.deep.equal([]);
    });

    it('refuses to start half configured', () => {
      const config = ctx.server.config;
      const keep = { ...config };
      try {
        config.authz_transit_note_attribute = '';
        expect(() => new AuthzLinid1(ctx.server)).to.throw(/go together/);
        config.authz_transit_note_attribute = TARGET;
        expect(() => new AuthzLinid1(ctx.server)).to.throw(/of their own/);
        config.authz_transit_note_attribute = NOTE;
        config.authz_transit_branch = '';
        expect(() => new AuthzLinid1(ctx.server)).to.throw(
          /need --authz-transit-branch/
        );
      } finally {
        Object.assign(config, keep);
      }
    });
  }
);

const PLAIN = 'addr.plain';

addressSuite(
  'Transit without an addressee configured',
  {},
  [PLAIN],
  [],
  ctx => {
    it('refuses an addressee rather than write it unchecked', async () => {
      const res = await ctx.request
        .post(`/api/v1/ldap/users/${PLAIN}/move`)
        .set(as(SENDER))
        .send({ targetOrgDn: ctx.transit, transitTarget: ctx.backend });
      expect(res.status).to.equal(400);
      expect(
        await ctx.stored(`uid=${PLAIN},${ctx.userBranch}`, TARGET)
      ).to.deep.equal([]);
    });

    it('hands over and claims as before', async () => {
      const res = await ctx.request
        .post(`/api/v1/ldap/users/${PLAIN}/move`)
        .set(as(SENDER))
        .send({ targetOrgDn: ctx.transit });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const claimed = await ctx.request
        .post(`/api/v1/ldap/users/${PLAIN}/move`)
        .set(as(MARKETER))
        .send({ targetOrgDn: ctx.marketing });
      expect(claimed.status, JSON.stringify(claimed.body)).to.equal(200);
    });

    it('refuses a target base without the addressee attributes', () => {
      const config = ctx.server.config;
      const keep = config.authz_transit_target_base;
      try {
        config.authz_transit_target_base = [ctx.engineering];
        expect(() => new AuthzLinid1(ctx.server)).to.throw(
          /--authz-transit-target-base needs/
        );
      } finally {
        config.authz_transit_target_base = keep;
      }
    });

    it('names no attribute in the scope', async () => {
      const res = await ctx.request.get('/api/v1/authz/scope').set(as(SENDER));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.transitAddress).to.equal(null);
    });
  }
);

const NOBODY = 'addr.nobody';

interface TransitTargets {
  organizations: { dn: string; name?: string; path?: string }[];
  truncated: boolean;
}

addressSuite(
  'Transit: searching the addressee of a hand-over',
  { target: TARGET, note: NOTE, bases: top => [top] },
  [NOBODY],
  [],
  ctx => {
    const search = (caller: string, q: string): supertest.Test =>
      ctx.request
        .get(`/api/v1/authz/transit-targets?q=${encodeURIComponent(q)}`)
        .set(as(caller));
    const dns = (body: TransitTargets): string[] =>
      body.organizations.map(org => org.dn.toLowerCase());

    it('finds an organization the sender does not read', async () => {
      // The administrator of Sales alone does not read Engineering
      const read = await ctx.request
        .get(
          `/api/v1/ldap/organizations/${encodeURIComponent(ctx.engineering)}`
        )
        .set(as(SENDER));
      expect(read.status).to.equal(404);

      const res = await search(SENDER, 'AddrEng');
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const body = res.body as TransitTargets;
      expect(body.truncated).to.equal(false);
      expect(body.organizations).to.deep.equal([
        {
          dn: ctx.engineering,
          name: 'AddrEngineering',
          path: 'AddrEngineering',
        },
      ]);
    });

    it('answers the DN, the name and the path only', async () => {
      const res = await search(SENDER, 'Addr');
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const body = res.body as TransitTargets;
      expect(body.organizations.length).to.be.greaterThan(0);
      for (const org of body.organizations)
        expect(Object.keys(org)).to.satisfy((keys: string[]) =>
          keys.every(key => ['dn', 'name', 'path'].includes(key))
        );
    });

    it('matches the path, and leaves the transit branch out', async () => {
      const res = await search(SENDER, 'Addr');
      const found = dns(res.body as TransitTargets);
      for (const dn of [ctx.sales, ctx.engineering, ctx.backend, ctx.marketing])
        expect(found).to.include(dn.toLowerCase());
      expect(found).not.to.include(ctx.transit.toLowerCase());
    });

    it('takes the query literally', async () => {
      const res = await search(SENDER, '*');
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect((res.body as TransitTargets).organizations).to.deep.equal([]);
    });

    it('refuses a caller who may put no entry in transit', async () => {
      const res = await search(NOBODY, 'AddrEng');
      expect(res.status).to.equal(403);
    });

    it('refuses an anonymous caller', async () => {
      const res = await ctx.request.get(
        '/api/v1/authz/transit-targets?q=AddrEng'
      );
      expect(res.status).to.equal(401);
    });

    it('requires a query', async () => {
      const res = await ctx.request
        .get('/api/v1/authz/transit-targets')
        .set(as(SENDER));
      expect(res.status).to.equal(400);
    });

    it('searches under the bases only', async () => {
      const config = ctx.server.config;
      const keep = config.authz_transit_target_base;
      try {
        config.authz_transit_target_base = [ctx.engineering];
        const marketing = await search(SENDER, 'AddrMarketing');
        expect(marketing.status).to.equal(200);
        expect((marketing.body as TransitTargets).organizations).to.deep.equal(
          []
        );
        const backend = await search(SENDER, 'AddrBackend');
        expect(dns(backend.body as TransitTargets)).to.deep.equal([
          ctx.backend.toLowerCase(),
        ]);
      } finally {
        config.authz_transit_target_base = keep;
      }
    });

    it('says when more organizations matched than it answers', async () => {
      const config = ctx.server.config;
      const keep = config.ldap_organization_max_subnodes;
      try {
        config.ldap_organization_max_subnodes = 1;
        const res = await search(SENDER, 'Addr');
        const body = res.body as TransitTargets;
        expect(body.organizations).to.have.length(1);
        expect(body.truncated).to.equal(true);
      } finally {
        config.ldap_organization_max_subnodes = keep;
      }
    });

    it('names the bases in the scope', async () => {
      const res = await ctx.request.get('/api/v1/authz/scope').set(as(SENDER));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.transitAddress.targetBases).to.deep.equal([
        process.env.DM_LDAP_TOP_ORGANIZATION,
      ]);
    });

    it('refuses to start with a base and no plugin serving the search', () => {
      const plugins = ctx.server.loadedPlugins;
      const authz = plugins.authzLinid1 as AuthzLinid1;
      expect(() => authz.assertComposition()).to.not.throw();
      const scope = plugins.authzScope;
      delete plugins.authzScope;
      try {
        expect(() => authz.assertComposition()).to.throw(
          /needs core\/auth\/authzScope/
        );
      } finally {
        plugins.authzScope = scope;
      }
    });

    it('says the answer is partial when the directory refuses to list it all', async () => {
      const ldap = ctx.server.ldap;
      const original = ldap.search.bind(ldap);
      // The directory's own size limit: an unbounded search is refused
      // with sizeLimitExceeded, a bounded one answers what fits
      ldap.search = (async (...args: Parameters<typeof ldap.search>) => {
        const [options] = args;
        if (
          options.paged &&
          String(options.filter ?? '').includes('Addr') &&
          options.scope === 'sub'
        )
          throw Object.assign(new Error('Size Limit Exceeded'), { code: 4 });
        return original(...args);
      }) as typeof ldap.search;
      try {
        const res = await search(SENDER, 'Addr');
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        const body = res.body as TransitTargets;
        expect(body.truncated).to.equal(true);
        expect(body.organizations.length).to.be.greaterThan(0);
        expect(dns(body)).not.to.include(ctx.transit.toLowerCase());
      } finally {
        ldap.search = original;
      }
    });

    it('refuses to start with a base outside the organizations', () => {
      const config = ctx.server.config;
      const keep = config.authz_transit_target_base;
      try {
        config.authz_transit_target_base = [ctx.userBranch];
        expect(() => new AuthzLinid1(ctx.server)).to.throw(
          /must be an organization under/
        );
        config.authz_transit_target_base = [ctx.transit];
        expect(() => new AuthzLinid1(ctx.server)).to.throw(
          /outside the transit branch/
        );
        config.authz_transit_target_base = ['not a dn'];
        expect(() => new AuthzLinid1(ctx.server)).to.throw(
          /must be an organization under/
        );
      } finally {
        config.authz_transit_target_base = keep;
      }
    });
  }
);
