/**
 * The scheduled lifecycle task disables accounts on their disable date and
 * deletes them on their deletion date (to the trash when it is loaded), is
 * idempotent, and backs a scoped "upcoming" read.
 *
 * Every entry lives under a dedicated branch, so the task — which runs as the
 * server over a whole branch — never touches an account another suite, or a
 * real directory behind the test environment, keeps there.
 */
import { expect } from 'chai';
import supertest from 'supertest';
import type { Response } from 'express';

import { DM } from '../../../src/bin';
import type {
  AttributesList,
  SearchResult,
} from '../../../src/lib/ldapActions';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type { Role } from '../../../src/abstract/plugin';
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import AuthzPerBranch from '../../../src/plugins/auth/authzPerBranch';
import AuthzScope from '../../../src/plugins/auth/authzScope';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import TrashPlugin from '../../../src/plugins/ldap/trash';
import { trashContainerOf, trashDnFor } from '../../../src/lib/trashSlot';
import TwakeLifecycleSchedule from '../../../src/plugins/twake/lifecycleSchedule';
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

/** A generalized time at midnight UTC, `days` from today. */
function dayFromNow(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}000000Z`;
}

describe('TwakeLifecycleSchedule', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let schedule: TwakeLifecycleSchedule;
  let trash: TrashPlugin;
  let base: string;
  let branch: string;
  let trashBase: string;
  let disabledDn: string;
  let activeDn: string;
  let toDeleteDn: string;

  const dn = (uid: string): string => `uid=${uid},${branch}`;
  const as = (uid: string): Record<string, string> => ({
    'X-Test-User': uid,
    Accept: 'application/json',
  });

  const ADMIN_A = 'lc.admin.a';
  const ADMIN_B = 'lc.admin.b';
  const DISABLE_DUE = 'lc.disable.due';
  const DISABLE_FUTURE = 'lc.disable.future';
  const DISABLE_ALREADY = 'lc.disable.already';
  const DISABLE_SUNK = 'lc.disable.sunk';
  const DELETE_DUE = 'lc.delete.due';
  const DELETE_SOON = 'lc.delete.soon';
  const IN_B_SOON = 'lc.inb.soon';
  const POISON = 'lc.poison';
  const GOOD2 = 'lc.good2';
  const DELETE_POISON = 'lc.delete.poison';
  const DISABLE_SOON = 'lc.disable.soon';
  const DISABLE_SOON_OFF = 'lc.disable.soon.off';
  const SUNK_SOON = 'lc.sunk.soon';
  const accounts = [
    DISABLE_SOON,
    DISABLE_SOON_OFF,
    SUNK_SOON,
    ADMIN_A,
    ADMIN_B,
    DISABLE_DUE,
    DISABLE_FUTURE,
    DISABLE_ALREADY,
    DISABLE_SUNK,
    DELETE_DUE,
    DELETE_SOON,
    IN_B_SOON,
    POISON,
    GOOD2,
    DELETE_POISON,
  ];

  let orgA: string;
  let orgB: string;
  let previousPlugins: string | undefined;
  let previousSchema: string | undefined;
  let previousEnabled: string | undefined;
  let previousTrashBase: string | undefined;
  let previousTrashWatched: string | undefined;
  let previousTrashAuto: string | undefined;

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
    base = process.env.DM_LDAP_BASE as string;
    branch = `ou=lcschedule,${base}`;
    trashBase = `ou=lctrash,${base}`;
    orgA = `ou=LcOrgA,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
    orgB = `ou=LcOrgB,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
    const nomenclature = `ou=twakeAccountStatus,ou=nomenclature,${base}`;
    disabledDn = `cn=disabled,${nomenclature}`;
    activeDn = `cn=active,${nomenclature}`;
    toDeleteDn = `cn=todelete,${nomenclature}`;

    // Only the plugins registered below, so the sweep runs in a known set.
    previousPlugins = process.env.DM_PLUGINS;
    delete process.env.DM_PLUGINS;
    previousSchema = process.env.DM_LDAP_FLAT_SCHEMA;
    process.env.DM_LDAP_FLAT_SCHEMA =
      './test/fixtures/schemas/lifecycleScheduleUsers.json';
    // The schedule is driven by run() here, not by its own timer.
    previousEnabled = process.env.DM_TWAKE_LIFECYCLE_SCHEDULE_ENABLED;
    process.env.DM_TWAKE_LIFECYCLE_SCHEDULE_ENABLED = 'false';
    previousTrashBase = process.env.DM_TRASH_BASE;
    process.env.DM_TRASH_BASE = trashBase;
    previousTrashWatched = process.env.DM_TRASH_WATCHED_BASES;
    process.env.DM_TRASH_WATCHED_BASES = branch;
    previousTrashAuto = process.env.DM_TRASH_AUTO_CREATE;
    process.env.DM_TRASH_AUTO_CREATE = 'true';

    server = new DM();
    await server.ready;

    await server.ldap.delete(branch).catch(() => undefined);
    await server.ldap.add(branch, {
      objectClass: ['top', 'organizationalUnit'],
      ou: 'lcschedule',
    });

    const account = (
      uid: string,
      org: string,
      extra: AttributesList = {}
    ): AttributesList => ({
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid,
      cn: uid,
      sn: 'Schedule',
      displayName: `Test ${uid}`,
      mail: `${uid}@example.com`,
      twakeDepartmentLink: org,
      twakeDepartmentPath: 'LcOrg',
      twakeAccountStatus: activeDn,
      ...extra,
    });

    const seed: [string, string, AttributesList][] = [
      [ADMIN_A, orgA, {}],
      [ADMIN_B, orgB, {}],
      [DISABLE_DUE, orgA, { twakeDisableDate: dayFromNow(-2) }],
      [DISABLE_FUTURE, orgA, { twakeDisableDate: dayFromNow(60) }],
      [
        DISABLE_ALREADY,
        orgA,
        { twakeDisableDate: dayFromNow(-2), twakeAccountStatus: disabledDn },
      ],
      [
        DISABLE_SUNK,
        orgA,
        { twakeDisableDate: dayFromNow(-3), twakeAccountStatus: toDeleteDn },
      ],
      [DELETE_DUE, orgA, { twakeDeletionDate: dayFromNow(-1) }],
      [DELETE_SOON, orgA, { twakeDeletionDate: dayFromNow(3) }],
      [IN_B_SOON, orgB, { twakeDeletionDate: dayFromNow(3) }],
      [DISABLE_SOON, orgA, { twakeDisableDate: dayFromNow(2) }],
      [
        DISABLE_SOON_OFF,
        orgA,
        { twakeDisableDate: dayFromNow(2), twakeAccountStatus: disabledDn },
      ],
      [
        SUNK_SOON,
        orgA,
        {
          twakeDisableDate: dayFromNow(2),
          twakeDeletionDate: dayFromNow(4),
          twakeAccountStatus: toDeleteDn,
        },
      ],
    ];
    for (const [uid, org, extra] of seed) {
      await server.ldap.delete(dn(uid)).catch(() => undefined);
      await server.ldap.add(dn(uid), account(uid, org, extra));
    }

    for (const [org, ou, admin] of [
      [orgA, 'LcOrgA', dn(ADMIN_A)],
      [orgB, 'LcOrgB', dn(ADMIN_B)],
    ] as [string, string, string][]) {
      await server.ldap.delete(org).catch(() => undefined);
      await server.ldap.add(org, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou,
        twakeDepartmentPath: ou,
        twakeLocalAdminLink: admin,
      });
    }

    // Seeding done as the server; authorization only judges what follows.
    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    await server.registerPlugin('authzLinid1', new AuthzLinid1(server));
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin('ldapGroups', new LdapGroups(server));
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    const scope = new AuthzScope(server);
    await server.registerPlugin('authzScope', scope);
    scope.afterLoad();
    trash = new TrashPlugin(server);
    await server.registerPlugin('trash', trash);
    schedule = new TwakeLifecycleSchedule(server);
    await server.registerPlugin('twakeLifecycleSchedule', schedule);
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  after(async () => {
    // Native deletes for cleanup: a watched base would move the test branch
    // to the trash instead of removing it.
    (trash as unknown as { watchedBases: string[] }).watchedBases = [
      `ou=lcschedule-none,${base}`,
    ];
    for (const uid of accounts)
      await server.ldap.delete(dn(uid)).catch(() => undefined);
    for (const uid of accounts)
      await server.ldap
        .delete(trashDnFor(dn(uid), trashBase))
        .catch(() => undefined);
    await server.ldap
      .delete(trashContainerOf(dn(DELETE_DUE), trashBase))
      .catch(() => undefined);
    for (const org of [orgA, orgB])
      await server.ldap.delete(org).catch(() => undefined);
    await server.ldap.delete(trashBase).catch(() => undefined);
    await server.ldap.delete(branch).catch(() => undefined);
    const restore = (name: string, value: string | undefined): void => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    restore('DM_PLUGINS', previousPlugins);
    restore('DM_LDAP_FLAT_SCHEMA', previousSchema);
    restore('DM_TWAKE_LIFECYCLE_SCHEDULE_ENABLED', previousEnabled);
    restore('DM_TRASH_BASE', previousTrashBase);
    restore('DM_TRASH_WATCHED_BASES', previousTrashWatched);
    restore('DM_TRASH_AUTO_CREATE', previousTrashAuto);
  });

  const statusOf = async (uid: string): Promise<string | undefined> => {
    const res = (await server.ldap.system.search(
      { paged: false, scope: 'base', attributes: ['twakeAccountStatus'] },
      dn(uid)
    )) as SearchResult;
    const value = res.searchEntries[0]?.twakeAccountStatus;
    return value === undefined ? undefined : String(value);
  };

  // An absent attribute reads back as an empty array; normalise it to absent.
  const attrOf = async (dnText: string, attr: string): Promise<unknown> => {
    const res = (await server.ldap.system.search(
      { paged: false, scope: 'base', attributes: [attr] },
      dnText
    )) as SearchResult;
    const value = res.searchEntries[0]?.[attr];
    return Array.isArray(value) && value.length === 0 ? undefined : value;
  };

  const exists = async (dnText: string): Promise<boolean> => {
    try {
      await server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['dn'] },
        dnText
      );
      return true;
    } catch {
      return false;
    }
  };

  describe('upcoming', () => {
    it('lists what is due in the window, scoped to the caller’s branch', async () => {
      const res = await request
        .get('/api/v1/lifecycle/upcoming?days=7')
        .set(as(ADMIN_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const ids = (res.body.upcoming as { id: string }[]).map(e => e.id);
      expect(ids).to.include(DELETE_SOON);
      // Past (already overdue) and far-future dates are out of the window
      expect(ids).to.not.include(DISABLE_FUTURE);
      expect(ids).to.not.include(DISABLE_DUE);
      // Another branch's account is not the caller's to see
      expect(ids).to.not.include(IN_B_SOON);
    });

    it('lists a disable date only on an account still enabled, as the sweep acts', async () => {
      const res = await request
        .get('/api/v1/lifecycle/upcoming?days=7')
        .set(as(ADMIN_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const byId = new Map(
        (res.body.upcoming as Record<string, string>[]).map(e => [e.id, e])
      );
      expect(byId.get(DISABLE_SOON)).to.include({
        disableOn: dayFromNow(2),
      });
      // Already disabled: the sweep will skip it
      expect(byId.has(DISABLE_SOON_OFF)).to.equal(false);
      // Sunk to another state: its deletion still comes, its disable not
      const sunk = byId.get(SUNK_SOON);
      expect(sunk).to.include({ deletionDate: dayFromNow(4) });
      expect(sunk).not.to.have.property('disableOn');
    });

    it('gives each account its organization link', async () => {
      const res = await request
        .get('/api/v1/lifecycle/upcoming?days=7')
        .set(as(ADMIN_A));
      expect(res.status).to.equal(200);
      const entry = (res.body.upcoming as Record<string, string>[]).find(
        e => e.id === DELETE_SOON
      );
      expect(entry).to.deep.equal({
        dn: dn(DELETE_SOON),
        id: DELETE_SOON,
        entity: 'lcUser',
        displayName: `Test ${DELETE_SOON}`,
        twakeDepartmentLink: orgA,
        deletionDate: dayFromNow(3),
      });
    });

    it('honours a wider days window', async () => {
      const res = await request
        .get('/api/v1/lifecycle/upcoming?days=90')
        .set(as(ADMIN_A));
      expect(res.status).to.equal(200);
      const ids = (res.body.upcoming as { id: string }[]).map(e => e.id);
      expect(ids).to.include(DISABLE_FUTURE);
      expect(ids).to.include(DELETE_SOON);
    });

    it('refuses a caller administering no branch', async () => {
      const res = await request
        .get('/api/v1/lifecycle/upcoming?days=7')
        .set(as('lc.nobody'));
      expect(res.status).to.equal(403);
    });
  });

  describe('the daily sweep', () => {
    let first: { disabled: number; deleted: number };
    let second: { disabled: number; deleted: number };

    before(async function () {
      this.timeout(20000);
      first = await schedule.run();
      second = await schedule.run();
    });

    it('disables an account whose disable date has passed', async () => {
      expect((await statusOf(DISABLE_DUE))?.toLowerCase()).to.equal(
        disabledDn.toLowerCase()
      );
    });

    it('leaves an account whose disable date is in the future', async () => {
      expect((await statusOf(DISABLE_FUTURE))?.toLowerCase()).to.equal(
        activeDn.toLowerCase()
      );
    });

    it('leaves an account sunk to another state past its disable date', async () => {
      // Only the enabled are disabled: a toDelete account is not overwritten.
      expect((await statusOf(DISABLE_SUNK))?.toLowerCase()).to.equal(
        toDeleteDn.toLowerCase()
      );
    });

    it('deletes an account whose deletion date has passed, into the trash', async () => {
      expect(await exists(dn(DELETE_DUE))).to.equal(false);
      expect(await exists(trashDnFor(dn(DELETE_DUE), trashBase))).to.equal(
        true
      );
    });

    it('leaves an account whose deletion date is in the future', async () => {
      expect(await exists(dn(DELETE_SOON))).to.equal(true);
    });

    it('acts once: the first run disabled and deleted one each', () => {
      expect(first).to.deep.equal({ disabled: 1, deleted: 1, reminded: 0 });
    });

    it('is idempotent: a second run changes nothing', () => {
      expect(second).to.deep.equal({ disabled: 0, deleted: 0, reminded: 0 });
    });

    it('clears the disable date of an account it disabled', async () => {
      expect(await attrOf(dn(DISABLE_DUE), 'twakeDisableDate')).to.equal(
        undefined
      );
    });

    it('leaves no deletion date on the trashed copy', async () => {
      expect(
        await attrOf(trashDnFor(dn(DELETE_DUE), trashBase), 'twakeDeletionDate')
      ).to.equal(undefined);
    });

    it('does not re-disable an account re-enabled by hand', async () => {
      await server.ldap.system.modify(dn(DISABLE_DUE), {
        replace: { twakeAccountStatus: activeDn },
      });
      const again = await schedule.run();
      expect(again.disabled).to.equal(0);
      expect((await statusOf(DISABLE_DUE))?.toLowerCase()).to.equal(
        activeDn.toLowerCase()
      );
    });
  });

  describe('resilience', () => {
    let result: { disabled: number; deleted: number };
    const poisonDn = (): string => dn(POISON);
    let original: unknown;

    before(async function () {
      this.timeout(20000);
      const seed = (uid: string): AttributesList => ({
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid,
        cn: uid,
        sn: 'Schedule',
        displayName: `Test ${uid}`,
        mail: `${uid}@example.com`,
        twakeDepartmentLink: orgA,
        twakeDepartmentPath: 'LcOrg',
        twakeAccountStatus: activeDn,
        twakeDisableDate: dayFromNow(-2),
      });
      for (const uid of [POISON, GOOD2]) {
        await server.ldap.delete(dn(uid)).catch(() => undefined);
        await server.ldap.add(dn(uid), seed(uid));
      }
      // One account's write is made to fail: the sweep must disable the rest.
      const live = server.ldap as unknown as {
        modify: (...a: unknown[]) => Promise<unknown>;
      };
      original = live.modify.bind(server.ldap);
      live.modify = (target: unknown, ...rest: unknown[]): Promise<unknown> =>
        target === poisonDn()
          ? Promise.reject(new Error('disable blocked for test'))
          : (original as (...a: unknown[]) => Promise<unknown>)(
              target,
              ...rest
            );
      result = await schedule.run();
    });

    after(() => {
      (server.ldap as unknown as { modify: unknown }).modify = original;
    });

    it('disables the accounts it can, skipping the one that fails', async () => {
      expect((await statusOf(GOOD2))?.toLowerCase()).to.equal(
        disabledDn.toLowerCase()
      );
      expect((await statusOf(POISON))?.toLowerCase()).to.equal(
        activeDn.toLowerCase()
      );
    });

    it('counts only the writes that succeeded', () => {
      expect(result.disabled).to.equal(1);
    });
  });

  describe('a failed delete keeps its date', () => {
    let original: unknown;

    before(async function () {
      this.timeout(20000);
      await server.ldap.delete(dn(DELETE_POISON)).catch(() => undefined);
      await server.ldap.add(dn(DELETE_POISON), {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid: DELETE_POISON,
        cn: DELETE_POISON,
        sn: 'Schedule',
        displayName: `Test ${DELETE_POISON}`,
        mail: `${DELETE_POISON}@example.com`,
        twakeDepartmentLink: orgA,
        twakeDepartmentPath: 'LcOrg',
        twakeAccountStatus: activeDn,
        twakeDeletionDate: dayFromNow(-1),
      });
      // The delete is made to fail: the date must be put back for a later run.
      const live = server.ldap as unknown as {
        delete: (...a: unknown[]) => Promise<unknown>;
      };
      original = live.delete.bind(server.ldap);
      live.delete = (target: unknown, ...rest: unknown[]): Promise<unknown> =>
        target === dn(DELETE_POISON)
          ? Promise.reject(new Error('delete blocked for test'))
          : (original as (...a: unknown[]) => Promise<unknown>)(
              target,
              ...rest
            );
      await schedule.run();
    });

    after(() => {
      (server.ldap as unknown as { delete: unknown }).delete = original;
    });

    it('leaves the entry carrying its deletion date', async () => {
      expect(await exists(dn(DELETE_POISON))).to.equal(true);
      expect(await attrOf(dn(DELETE_POISON), 'twakeDeletionDate')).to.not.equal(
        undefined
      );
    });
  });

  describe('without an authorization plugin, and non-canonical dates', () => {
    let server2: DM;
    let request2: ReturnType<typeof supertest>;
    let schedule2: TwakeLifecycleSchedule;
    let branch2: string;
    let savedSchema: string | undefined;
    let savedDisableAttr: string | undefined;

    const JUNK = 'lc2.junk';
    const CONTROL = 'lc2.control';
    const dn2 = (uid: string): string => `uid=${uid},${branch2}`;

    before(async function () {
      this.timeout(30000);
      branch2 = `ou=lcschedule2,${base}`;
      savedSchema = process.env.DM_LDAP_FLAT_SCHEMA;
      process.env.DM_LDAP_FLAT_SCHEMA =
        './test/fixtures/schemas/lifecycleScheduleUsers2.json';
      savedDisableAttr = process.env.DM_TWAKE_LIFECYCLE_DISABLE_AT_ATTRIBUTE;
      // The disable date lives in a free-text attribute here, the one case in
      // which a non-canonical value can be stored at all.
      process.env.DM_TWAKE_LIFECYCLE_DISABLE_AT_ATTRIBUTE = 'description';

      server2 = new DM();
      await server2.ready;

      await server2.ldap.delete(branch2).catch(() => undefined);
      await server2.ldap.add(branch2, {
        objectClass: ['top', 'organizationalUnit'],
        ou: 'lcschedule2',
      });
      const seed = (uid: string, description: string): AttributesList => ({
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid,
        cn: uid,
        sn: 'Schedule',
        displayName: `Test ${uid}`,
        mail: `${uid}@example.com`,
        twakeAccountStatus: activeDn,
        description,
      });
      await server2.ldap.add(dn2(JUNK), seed(JUNK, '1'));
      await server2.ldap.add(dn2(CONTROL), seed(CONTROL, dayFromNow(-2)));

      await server2.registerPlugin('testAuth', new TestAuthPlugin(server2));
      await server2.registerPlugin(
        'ldapFlatGeneric',
        new LdapFlatGeneric(server2)
      );
      schedule2 = new TwakeLifecycleSchedule(server2);
      await server2.registerPlugin('twakeLifecycleSchedule', schedule2);
      server2.setupErrorMiddleware();
      request2 = supertest(server2.app);
    });

    after(async () => {
      schedule2.close();
      for (const uid of [JUNK, CONTROL])
        await server2.ldap.delete(dn2(uid)).catch(() => undefined);
      await server2.ldap.delete(branch2).catch(() => undefined);
      const restore = (name: string, value: string | undefined): void => {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      };
      restore('DM_LDAP_FLAT_SCHEMA', savedSchema);
      restore('DM_TWAKE_LIFECYCLE_DISABLE_AT_ATTRIBUTE', savedDisableAttr);
    });

    const statusOf2 = async (uid: string): Promise<string | undefined> => {
      const res = (await server2.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['twakeAccountStatus'] },
        dn2(uid)
      )) as SearchResult;
      const value = res.searchEntries[0]?.twakeAccountStatus;
      return value === undefined ? undefined : String(value);
    };

    it('refuses the upcoming read with no authorization plugin loaded', async () => {
      const res = await request2
        .get('/api/v1/lifecycle/upcoming?days=7')
        .set(as(CONTROL));
      expect(res.status).to.equal(503);
    });

    it('ignores a non-canonical disable date, acting only on the valid one', async () => {
      const ran = await schedule2.run();
      expect((await statusOf2(JUNK))?.toLowerCase()).to.equal(
        activeDn.toLowerCase()
      );
      expect((await statusOf2(CONTROL))?.toLowerCase()).to.equal(
        disabledDn.toLowerCase()
      );
      expect(ran.disabled).to.equal(1);
    });
  });

  describe('who may set a deletion date', () => {
    let server3: DM;
    let request3: ReturnType<typeof supertest>;
    let schedule3: TwakeLifecycleSchedule;
    let branch3: string;
    let savedSchema: string | undefined;
    let savedRules: string | undefined;

    const TARGET = 'lc3.target';
    const CREATED = 'lc3.created';
    const WRITER = 'lc3.writer';
    const DELETER = 'lc3.deleter';
    const STORED = dayFromNow(30);
    const dn3 = (uid: string): string => `uid=${uid},${branch3}`;
    const account = (uid: string): AttributesList => ({
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid,
      cn: uid,
      sn: 'Schedule',
      displayName: `Test ${uid}`,
      mail: `${uid}@example.com`,
      twakeAccountStatus: activeDn,
      twakeDeletionDate: STORED,
    });
    const put = (caller: string, changes: object) =>
      request3
        .put(`/api/v1/ldap/lcusers/${TARGET}`)
        .set(as(caller))
        .send(changes);
    const dateOf3 = async (): Promise<unknown> =>
      attrOf(dn3(TARGET), 'twakeDeletionDate');

    before(async function () {
      this.timeout(30000);
      branch3 = `ou=lcschedule,${base}`;
      savedSchema = process.env.DM_LDAP_FLAT_SCHEMA;
      process.env.DM_LDAP_FLAT_SCHEMA =
        './test/fixtures/schemas/lifecycleScheduleUsers.json';
      savedRules = process.env.DM_AUTHZ_PER_BRANCH_CONFIG;
      const rights = { read: true, write: true };
      process.env.DM_AUTHZ_PER_BRANCH_CONFIG = JSON.stringify({
        default: { read: false, write: false, delete: false },
        users: {
          [WRITER]: { [branch3]: { ...rights, delete: false } },
          [DELETER]: { [branch3]: { ...rights, delete: true } },
        },
      });
      server3 = new DM();
      await server3.ready;
      await server3.registerPlugin('testAuth', new TestAuthPlugin(server3));
      await server3.registerPlugin(
        'authzPerBranch',
        new AuthzPerBranch(server3)
      );
      await server3.registerPlugin(
        'ldapFlatGeneric',
        new LdapFlatGeneric(server3)
      );
      schedule3 = new TwakeLifecycleSchedule(server3);
      await server3.registerPlugin('twakeLifecycleSchedule', schedule3);
      server3.setupErrorMiddleware();
      request3 = supertest(server3.app);
    });

    beforeEach(async () => {
      await server3.ldap.delete(dn3(TARGET)).catch(() => undefined);
      await server3.ldap.add(dn3(TARGET), account(TARGET));
    });

    after(async () => {
      for (const uid of [TARGET, CREATED])
        await server3.ldap.delete(dn3(uid)).catch(() => undefined);
      schedule3.close();
      const restore = (name: string, value: string | undefined): void => {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      };
      restore('DM_LDAP_FLAT_SCHEMA', savedSchema);
      restore('DM_AUTHZ_PER_BRANCH_CONFIG', savedRules);
    });

    it('refuses a new date to a caller who may not delete the account', async () => {
      const res = await put(WRITER, {
        replace: { twakeDeletionDate: dayFromNow(1) },
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(403);
      expect(await dateOf3()).to.equal(STORED);
    });

    it('refuses a first date, added under another case', async () => {
      await server3.ldap.modify(dn3(TARGET), {
        delete: { twakeDeletionDate: [] },
      });
      const res = await put(WRITER, {
        add: { TWAKEDELETIONDATE: dayFromNow(1) },
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(403);
      expect(await dateOf3()).to.equal(undefined);
    });

    it('takes a new date from a caller who may delete the account', async () => {
      const date = dayFromNow(1);
      const res = await put(DELETER, { replace: { twakeDeletionDate: date } });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await dateOf3()).to.equal(date);
    });

    it('takes the stored date sent back with another change', async () => {
      const res = await put(WRITER, {
        replace: { twakeDeletionDate: STORED, displayName: 'Changed' },
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await attrOf(dn3(TARGET), 'displayName')).to.equal('Changed');
    });

    for (const [how, changes] of [
      ['a delete', { delete: ['twakeDeletionDate'] }],
      ['an empty replace', { replace: { twakeDeletionDate: [] } }],
    ] as [string, object][])
      it(`lets a caller who may not delete clear the date by ${how}`, async () => {
        const res = await put(WRITER, changes);
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(await dateOf3()).to.equal(undefined);
      });

    it('takes a date on a creation, and any from the server', async () => {
      await server3.ldap.add(dn3(CREATED), account(CREATED), {
        user: WRITER,
        headers: {},
      } as unknown as DmRequest);
      const date = dayFromNow(2);
      await server3.ldap.system.modify(dn3(TARGET), {
        replace: { twakeDeletionDate: date },
      });
      expect(await dateOf3()).to.equal(date);
    });
  });

  it('takes a deletion date from the administrator of the organization', async () => {
    const date = dayFromNow(20);
    const res = await request
      .put(`/api/v1/ldap/lcusers/${DISABLE_FUTURE}`)
      .set(as(ADMIN_A))
      .send({ replace: { twakeDeletionDate: date } });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(await attrOf(dn(DISABLE_FUTURE), 'twakeDeletionDate')).to.equal(
      date
    );
  });
});
