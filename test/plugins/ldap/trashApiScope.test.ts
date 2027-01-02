/**
 * The trash API judges a caller against the organization an entry was deleted
 * from, not against its place in the trash: an administrator of one
 * organization can neither see, restore nor purge an entry deleted from
 * another. A caller who may not manage an entry is answered as for one that is
 * not there, so the trash is not an existence oracle.
 *
 * The scope is delegated to the authorization plugins (here `authzLinid1`, by
 * attachment, in a flat `ou=users`), so this pins that the delegation holds
 * for the normal linked-entry case.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { expect } from 'chai';
import supertest from 'supertest';
import { Attribute, Change, Client } from 'ldapts';
import type { Response } from 'express';

import { DM } from '../../../src/bin';
import type {
  AttributesList,
  SearchResult,
} from '../../../src/lib/ldapActions';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type { Role } from '../../../src/abstract/plugin';
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import Storage from '../../../src/plugins/storage';
import TrashPlugin from '../../../src/plugins/ldap/trash';
import TrashApi from '../../../src/plugins/ldap/trashApi';
import { trashDnFor, trashSlotId } from '../../../src/lib/trashSlot';
import { decodeSnapshot, encodeSnapshot } from '../../../src/lib/trashSnapshot';
import { normalizeDn } from '../../../src/lib/utils';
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

describe('Trash API scope (by organization)', function () {
  let server: DM;
  let storage: Storage;
  let request: ReturnType<typeof supertest>;
  let dir: string;
  let base: string;
  let userBranch: string;
  let trashBase: string;
  let orgA: string;
  let orgB: string;

  const tag = `tscope${Date.now()}`;
  const ADMIN_A = `${tag}.admin.a`;
  const ADMIN_B = `${tag}.admin.b`;
  const IN_A = `${tag}.user.a`;
  const IN_B = `${tag}.user.b`;
  const LOOSE = `${tag}.user.loose`;
  const users = [ADMIN_A, ADMIN_B, IN_A, IN_B, LOOSE];

  const saved: Record<string, string | undefined> = {};
  const set = (key: string, value: string): void => {
    saved[key] = process.env[key];
    process.env[key] = value;
  };

  const as = (uid: string): Record<string, string> => ({
    'X-Test-User': uid,
    Accept: 'application/json',
  });
  const dnOf = (uid: string): string => `uid=${uid},${userBranch}`;
  const trashDnOf = (uid: string): string => trashDnFor(dnOf(uid), trashBase);
  const idOf = (uid: string): string => trashSlotId(trashDnOf(uid), trashBase)!;

  before(function () {
    skipIfMissingEnvVars(this, [
      'DM_LDAP_DN',
      'DM_LDAP_PWD',
      'DM_LDAP_BASE',
      'DM_LDAP_TOP_ORGANIZATION',
    ]);
  });

  before(async function () {
    this.timeout(25000);
    base = process.env.DM_LDAP_BASE as string;
    userBranch = `ou=users,${base}`;
    trashBase = `ou=trash,${base}`;
    orgA = `ou=${tag}OrgA,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
    orgB = `ou=${tag}OrgB,${process.env.DM_LDAP_TOP_ORGANIZATION}`;

    dir = mkdtempSync(join(tmpdir(), 'trashscope-'));
    set('DM_LDAP_FLAT_SCHEMA', './static/schemas/twake/users.json');
    // Another suite may have left it empty
    set('DM_GROUP_SCHEMA', './static/schemas/twake/groups.json');
    // As deployed: a delete strips the roles an organization gives
    set('DM_ORGANIZATION_SCHEMA', './static/schemas/twake/organizations.json');
    set('DM_STORAGE_BACKEND', 'file');
    set('DM_STORAGE_FILE_DIRECTORY', dir);
    set('DM_STORAGE_SWEEP_INTERVAL', '0');
    set('DM_TRASH_BASE', trashBase);
    set('DM_TRASH_WATCHED_BASES', userBranch);
    set('DM_TRASH_PURGE_INTERVAL', '0');

    server = new DM();
    await server.ready;
    const groupsPlugin = new LdapGroups(server);

    const account = (uid: string, org: string | null): AttributesList => ({
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid,
      cn: uid,
      sn: 'Scope',
      givenName: 'Test',
      displayName: 'Test Scope',
      mail: `${uid}@example.com`,
      ...(org ? { twakeDepartmentLink: org, twakeDepartmentPath: tag } : {}),
    });

    for (const [uid, org] of [
      [ADMIN_A, orgA],
      [ADMIN_B, orgB],
      [IN_A, orgA],
      [IN_B, orgB],
      [LOOSE, null],
    ] as [string, string | null][]) {
      await server.ldap.delete(dnOf(uid)).catch(() => undefined);
      await server.ldap.add(dnOf(uid), account(uid, org));
    }

    for (const [dn, ou, admin] of [
      [orgA, `${tag}OrgA`, dnOf(ADMIN_A)],
      [orgB, `${tag}OrgB`, dnOf(ADMIN_B)],
    ] as [string, string, string][]) {
      await server.ldap.delete(dn).catch(() => undefined);
      await server.ldap.add(dn, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou,
        twakeDepartmentPath: ou,
        twakeLocalAdminLink: admin,
      });
    }

    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    await server.registerPlugin('authzLinid1', new AuthzLinid1(server));
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin('ldapGroups', groupsPlugin);
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    // The restore delegates its uniqueness check to this plugin, as a
    // Twake deployment loads it; registered before the trash so its delete
    // guard sees the entry while it is still in place.
    await server.registerPlugin(
      'ldapEnterpriseRules',
      new LdapEnterpriseRules(server)
    );
    storage = new Storage(server);
    await server.registerPlugin('storage', storage);
    await server.registerPlugin('trash', new TrashPlugin(server));
    await server.registerPlugin('trashApi', new TrashApi(server));
    server.setupErrorMiddleware();
    request = supertest(server.app);

    // Trash the three ordinary accounts, as the server
    for (const uid of [IN_A, IN_B, LOOSE]) await server.ldap.delete(dnOf(uid));
  });

  after(async function () {
    this.timeout(15000);
    for (const uid of users) {
      await server?.ldap.delete(dnOf(uid)).catch(() => undefined);
      await server?.ldap.delete(trashDnOf(uid)).catch(() => undefined);
    }
    for (const dn of [orgA, orgB])
      await server?.ldap.delete(dn).catch(() => undefined);
    await storage?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });

  const ids = (res: { body: { entries?: { id: string }[] } }): string[] =>
    (res.body.entries ?? []).map(e => e.id);

  it("lists only the caller's own organization", async () => {
    const a = await request.get('/api/v1/trash').set(as(ADMIN_A));
    expect(a.status).to.equal(200);
    expect(ids(a)).to.include(idOf(IN_A));
    expect(ids(a)).to.not.include(idOf(IN_B));

    const b = await request.get('/api/v1/trash').set(as(ADMIN_B));
    expect(b.status).to.equal(200);
    expect(ids(b)).to.include(idOf(IN_B));
    expect(ids(b)).to.not.include(idOf(IN_A));
  });

  it('answers 404, not 403, on another organization’s entry', async () => {
    const restore = await request
      .post(`/api/v1/trash/${idOf(IN_B)}/restore`)
      .set(as(ADMIN_A));
    expect(restore.status).to.equal(404);
    const purge = await request
      .delete(`/api/v1/trash/${idOf(IN_B)}`)
      .set(as(ADMIN_A));
    expect(purge.status).to.equal(404);
  });

  it('refuses a restore that would duplicate a mail held outside the caller scope', async () => {
    // A live entry in organization B (which admin A cannot see) holds the mail
    // that trashed IN_A is made to carry. The restore moves as the server and
    // enforces no uniqueness, so the clash must be caught here, server-wide, or
    // the directory ends with two accounts on one mail. The clash entry takes
    // a free address and IN_A's trash copy is given it afterwards, past the
    // rules that would refuse a live duplicate — the state a restore must
    // still catch on its own.
    const clash = `${tag}.clash`;
    const clashDn = `uid=${clash},${userBranch}`;
    const trashDn = trashDnOf(IN_A);
    const shared = `${tag}.shared@example.com`;
    await server.ldap.add(clashDn, {
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid: clash,
      cn: clash,
      sn: 'Clash',
      givenName: 'Test',
      displayName: 'Clash',
      mail: shared,
      twakeDepartmentLink: orgB,
      twakeDepartmentPath: tag,
    });
    await server.ldap.system.modify(trashDn, { replace: { mail: shared } });
    try {
      const res = await request
        .post(`/api/v1/trash/${idOf(IN_A)}/restore`)
        .set(as(ADMIN_A));
      expect(res.status).to.equal(409);
      expect(res.body).to.include({ code: 'unique', attribute: 'mail' });
      // Still in the trash: the restore did not move it
      const still = await request.get('/api/v1/trash').set(as(ADMIN_A));
      expect(ids(still)).to.include(idOf(IN_A));
    } finally {
      await server.ldap.delete(clashDn).catch(() => undefined);
      // Put IN_A's own address back so the later restore test is unaffected.
      await server.ldap.system
        .modify(trashDn, { replace: { mail: `${IN_A}@example.com` } })
        .catch(() => undefined);
    }
  });

  it('refuses a restore whose alias clashes with a live mail (cross-attribute uniqueness)', async () => {
    // mail and mailAlternateAddress are unique together across the base: a
    // trashed entry whose alias is a live entry's primary mail must be refused,
    // which the hand-written mail-only check could not see.
    const live = `${tag}.aliaslive`;
    const liveDn = `uid=${live},${userBranch}`;
    const victim = `${tag}.aliasvictim`;
    const victimUserDn = `uid=${victim},${userBranch}`;
    const victimTrashDn = trashDnOf(victim);
    const shared = `${tag}.aliasshared@example.com`;
    await server.ldap.add(liveDn, {
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid: live,
      cn: live,
      sn: 'Alias',
      givenName: 'Live',
      displayName: 'Alias Live',
      mail: shared,
      twakeDepartmentLink: orgA,
      twakeDepartmentPath: tag,
    });
    await server.ldap.add(victimUserDn, {
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid: victim,
      cn: victim,
      sn: 'Alias',
      givenName: 'Victim',
      displayName: 'Alias Victim',
      mail: `${victim}@example.com`,
      twakeDepartmentLink: orgA,
      twakeDepartmentPath: tag,
    });
    await server.ldap.delete(victimUserDn);
    // Give the trashed victim an alias equal to the live entry's mail, past
    // the rules that would refuse it on a live entry.
    await server.ldap.system.modify(victimTrashDn, {
      add: { mailAlternateAddress: shared },
    });
    try {
      const res = await request
        .post(`/api/v1/trash/${idOf(victim)}/restore`)
        .set(as(ADMIN_A));
      expect(res.status).to.equal(409);
      expect(res.body).to.include({ code: 'unique' });
      const still = await request.get('/api/v1/trash').set(as(ADMIN_A));
      expect(ids(still)).to.include(idOf(victim));
    } finally {
      await server.ldap.delete(liveDn).catch(() => undefined);
      await server.ldap.delete(victimUserDn).catch(() => undefined);
      await server.ldap.delete(victimTrashDn).catch(() => undefined);
    }
  });

  it('refuses a restore, failing closed, when uniqueness cannot be verified', async () => {
    // Running as the server, a restore whose uniqueness cannot be checked must
    // be refused, not let through. The uniqueness search is made to fail.
    const victim = `${tag}.failclosed`;
    const victimUserDn = `uid=${victim},${userBranch}`;
    const victimTrashDn = trashDnOf(victim);
    await server.ldap.add(victimUserDn, {
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid: victim,
      cn: victim,
      sn: 'Fail',
      givenName: 'Closed',
      displayName: 'Fail Closed',
      mail: `${victim}@example.com`,
      twakeDepartmentLink: orgA,
      twakeDepartmentPath: tag,
    });
    await server.ldap.delete(victimUserDn);

    const original = server.ldap.system.search.bind(server.ldap.system);
    // Fail only the uniqueness search (filtered on the mail attribute); the
    // reads the restore makes beforehand must still answer.
    server.ldap.system.search = ((
      options: { filter?: string },
      base: string
    ) =>
      options?.filter && /mail/i.test(options.filter)
        ? Promise.reject(new Error('directory unavailable'))
        : original(options, base)) as typeof server.ldap.system.search;
    try {
      const res = await request
        .post(`/api/v1/trash/${idOf(victim)}/restore`)
        .set(as(ADMIN_A));
      expect(res.status).to.equal(503);
    } finally {
      server.ldap.system.search = original;
    }
    // Still in the trash: the restore did not move it.
    const still = await request.get('/api/v1/trash').set(as(ADMIN_A));
    expect(ids(still)).to.include(idOf(victim));
    await server.ldap.delete(victimUserDn).catch(() => undefined);
    await server.ldap.delete(victimTrashDn).catch(() => undefined);
  });

  it('refuses, before moving, a restore into an organization the caller does not manage', async () => {
    const res = await request
      .post(`/api/v1/trash/${idOf(IN_B)}/restore`)
      .set(as(ADMIN_B))
      .send({ organization: orgA });
    expect(res.status).to.equal(403);
    // Still in the trash: the move did not happen
    const still = await request.get('/api/v1/trash').set(as(ADMIN_B));
    expect(ids(still)).to.include(idOf(IN_B));
  });

  it('restores an entry of the caller’s own organization', async () => {
    const res = await request
      .post(`/api/v1/trash/${idOf(IN_A)}/restore`)
      .set(as(ADMIN_A));
    expect(res.status).to.equal(200);
    expect(res.body).to.have.property('restored', dnOf(IN_A));
  });

  it('does not expose a link-less entry to an organization admin', async () => {
    // Known limitation: a link-less entry is judged on its parent (the flat
    // users branch), which an organization admin does not hold, so it is not
    // listed. Restoring such entries into a transit branch is a follow-up.
    const a = await request.get('/api/v1/trash').set(as(ADMIN_A));
    expect(ids(a)).to.not.include(idOf(LOOSE));
  });

  describe('a value a trashed entry holds', () => {
    const held = `${tag}.held`;
    const heldMail = `${held}@example.com`;
    const alias = `${tag}.heldalias@example.com`;
    const create = (uid: string, admin: string, mail = heldMail) =>
      request
        .post('/api/v1/ldap/users')
        .set(as(admin))
        .type('json')
        // The server computes the uid, from the mail
        .send({
          cn: uid,
          employeeNumber: `EMP-${uid}`,
          sn: 'Held',
          givenName: 'Test',
          displayName: 'Test Held',
          mail,
          twakeDepartmentLink: admin === ADMIN_A ? orgA : orgB,
        });

    before(async () => {
      await server.ldap.add(dnOf(held), {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid: held,
        cn: held,
        sn: 'Held',
        givenName: 'Test',
        displayName: 'Test Held',
        mail: heldMail,
        mailAlternateAddress: alias,
        twakeDepartmentLink: orgA,
        twakeDepartmentPath: tag,
      });
      await server.ldap.delete(dnOf(held));
    });

    after(async () => {
      for (const uid of [held, `${tag}.retake`, `${tag}.other`]) {
        await server.ldap.delete(dnOf(uid)).catch(() => undefined);
        await server.ldap.delete(trashDnOf(uid)).catch(() => undefined);
      }
    });

    it('stays held, and the refusal names the trashed holder to whoever may manage it', async () => {
      const res = await create(`${tag}.retake`, ADMIN_A);
      expect(res.status, JSON.stringify(res.body)).to.equal(409);
      expect(res.body).to.include({
        code: 'unique',
        attribute: 'mail',
        value: heldMail,
        trashId: idOf(held),
      });
      expect(res.body.error).to.match(/by an entry in the trash/);
    });

    it('tells nothing more to a caller who may not manage the holder', async () => {
      const res = await create(`${tag}.other`, ADMIN_B);
      expect(res.status, JSON.stringify(res.body)).to.equal(409);
      expect(res.body).to.include({ code: 'unique', value: heldMail });
      expect(res.body).to.not.have.property('trashId');
      expect(res.body.error).to.not.match(/trash/);
    });

    it('finds the holder by its mail or one of its aliases', async () => {
      for (const mail of [heldMail, alias.toUpperCase()]) {
        const res = await request
          .get('/api/v1/trash')
          .query({ mail })
          .set(as(ADMIN_A));
        expect(res.status).to.equal(200);
        expect(ids(res)).to.deep.equal([idOf(held)]);
      }
      // Scoped as the whole listing
      const b = await request
        .get('/api/v1/trash')
        .query({ mail: heldMail })
        .set(as(ADMIN_B));
      expect(ids(b)).to.deep.equal([]);
    });

    it('frees the value once the holder is purged', async () => {
      const purge = await request
        .delete(`/api/v1/trash/${idOf(held)}`)
        .set(as(ADMIN_A));
      expect(purge.status).to.equal(200);
      const res = await create(`${tag}.retake`, ADMIN_A);
      expect(res.status, JSON.stringify(res.body)).to.be.oneOf([200, 201]);
    });
  });

  describe('an account that held a role', () => {
    const orgSub = (): string => `ou=${tag}Sub,${orgA}`;
    const ADMIN_SUB = `${tag}.admin.sub`;
    const ADMIN_ALL = `${tag}.admin.all`;
    const outsiders = `cn=${tag}outsiders`;
    const groupDn = (): string =>
      `${outsiders},${process.env.DM_LDAP_GROUP_BASE}`;
    const created: string[] = [];

    const account = async (
      uid: string,
      org: string,
      extra: AttributesList = {}
    ): Promise<void> => {
      await server.ldap.add(dnOf(uid), {
        ...extra,
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid,
        cn: uid,
        sn: 'Role',
        givenName: 'Test',
        displayName: 'Test Role',
        mail: `${uid}@example.com`,
        twakeDepartmentLink: org,
        twakeDepartmentPath: tag,
      });
      created.push(uid);
    };
    const name = (org: string, uid: string): Promise<boolean> =>
      server.ldap.modify(org, { add: { twakeLocalAdminLink: dnOf(uid) } });
    const values = async (dn: string, attribute: string): Promise<string[]> =>
      (
        (await server.ldap.system.search(
          { paged: false, scope: 'base', attributes: [attribute] },
          dn
        )) as SearchResult
      ).searchEntries
        .flatMap(entry => entry[attribute] as string | string[])
        .map(String);
    /** Trash an account, once the plugins took its links away */
    const trash = async (uid: string, holder?: string): Promise<void> => {
      await server.ldap.delete(dnOf(uid));
      await server.hookBus.settled();
      if (holder)
        expect(await values(holder, 'twakeLocalAdminLink')).to.not.include(
          dnOf(uid)
        );
    };
    const expectHidden = async (uid: string, admin: string): Promise<void> => {
      const restore = await request
        .post(`/api/v1/trash/${idOf(uid)}/restore`)
        .set(as(admin));
      expect(restore.status, JSON.stringify(restore.body)).to.equal(404);
      const purge = await request
        .delete(`/api/v1/trash/${idOf(uid)}`)
        .set(as(admin));
      expect(purge.status, JSON.stringify(purge.body)).to.equal(404);
      const list = await request.get('/api/v1/trash').set(as(admin));
      expect(list.status).to.equal(200);
      expect(ids(list)).to.not.include(idOf(uid));
    };
    const restoreAs = async (uid: string, admin: string): Promise<unknown> => {
      const list = await request.get('/api/v1/trash').set(as(admin));
      expect(ids(list)).to.include(idOf(uid));
      const res = await request
        .post(`/api/v1/trash/${idOf(uid)}/restore`)
        .set(as(admin));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      return res.body;
    };

    before(async () => {
      await account(ADMIN_SUB, orgA);
      await account(ADMIN_ALL, orgA);
      await server.ldap.add(orgSub(), {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou: `${tag}Sub`,
        twakeDepartmentPath: `${tag}OrgA / ${tag}Sub`,
        twakeLocalAdminLink: dnOf(ADMIN_SUB),
      });
      await name(orgA, ADMIN_ALL);
      await name(orgB, ADMIN_ALL);
    });

    after(async () => {
      for (const uid of created) {
        await server.ldap.system.delete(dnOf(uid)).catch(() => undefined);
        await server.ldap.system.delete(trashDnOf(uid)).catch(() => undefined);
      }
      for (const dn of [groupDn(), orgSub()])
        await server.ldap.system.delete(dn).catch(() => undefined);
    });

    it('above is out of reach of the administrator below, not of the one above', async () => {
      const uid = `${tag}.above`;
      await account(uid, orgSub());
      await name(orgA, uid);
      await trash(uid, orgA);
      await expectHidden(uid, ADMIN_SUB);
      await restoreAs(uid, ADMIN_A);
      expect(await values(orgA, 'twakeLocalAdminLink')).to.include(dnOf(uid));
    });

    it('in another branch is restored only by who writes both', async () => {
      const uid = `${tag}.both`;
      await account(uid, orgA);
      await name(orgB, uid);
      await trash(uid, orgB);
      await expectHidden(uid, ADMIN_A);
      await restoreAs(uid, ADMIN_ALL);
      expect(await values(orgB, 'twakeLocalAdminLink')).to.include(dnOf(uid));
    });

    it('in the caller’s own branch is restored with it', async () => {
      const uid = `${tag}.own`;
      await account(uid, orgSub());
      await name(orgSub(), uid);
      await trash(uid, orgSub());
      await restoreAs(uid, ADMIN_SUB);
      expect(await values(orgSub(), 'twakeLocalAdminLink')).to.include(
        dnOf(uid)
      );
    });

    it('which the directory moved to the trash DN counts, recorded or not', async () => {
      const uid = `${tag}.followed`;
      await account(uid, orgA);
      await trash(uid);
      // What `refint` leaves when it follows the attribute: written past the
      // plugins, which refuse a pointer to the trash
      const link = (operation: 'add' | 'delete', dn: string): Change =>
        new Change({
          operation,
          modification: new Attribute({
            type: 'twakeLocalAdminLink',
            values: [dn],
          }),
        });
      const raw = new Client({ url: process.env.DM_LDAP_URL as string });
      await raw.bind(
        process.env.DM_LDAP_DN as string,
        process.env.DM_LDAP_PWD as string
      );
      try {
        await raw.modify(orgB, link('add', trashDnOf(uid)));
        await expectHidden(uid, ADMIN_A);
        await restoreAs(uid, ADMIN_ALL);
      } finally {
        await raw
          .modify(orgB, link('delete', trashDnOf(uid)))
          .catch(() => undefined);
        await raw.unbind();
      }
    });

    it('does not keep back a member of a group the caller does not administer', async () => {
      const uid = `${tag}.member`;
      await account(uid, orgSub());
      await server.ldap.add(groupDn(), {
        objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
        cn: outsiders.slice(3),
        member: [dnOf(uid), dnOf(ADMIN_B)],
        twakeDepartmentLink: orgB,
        twakeDepartmentPath: tag,
      });
      await trash(uid);
      expect(await values(groupDn(), 'member')).to.not.include(dnOf(uid));
      await restoreAs(uid, ADMIN_SUB);
      expect(await values(groupDn(), 'member')).to.include(dnOf(uid));
    });

    it('of its own, on itself, comes back with it', async () => {
      const uid = `${tag}.itself`;
      await account(uid, orgA, { twakeDelegatedUsers: dnOf(uid) });
      await trash(uid);
      expect(await restoreAs(uid, ADMIN_A)).to.deep.equal({
        restored: dnOf(uid),
      });
      expect(await values(dnOf(uid), 'twakeDelegatedUsers')).to.deep.equal([
        dnOf(uid),
      ]);
    });

    it('is looked up once for all the members of a group gone', async () => {
      const members = [1, 2, 3].map(i => `${tag}.shared${i}`);
      const gone = `cn=${tag}shared,${process.env.DM_LDAP_GROUP_BASE}`;
      for (const uid of members) await account(uid, orgA);
      await server.ldap.add(gone, {
        objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
        cn: `${tag}shared`,
        member: [...members.map(dnOf), dnOf(ADMIN_B)],
        twakeDepartmentLink: orgB,
        twakeDepartmentPath: tag,
      });
      for (const uid of members) await trash(uid);
      await server.ldap.system.delete(gone);
      const search = server.ldap.system.search;
      const seen: string[] = [];
      server.ldap.system.search = ((options, at) => {
        if (at === gone) seen.push('dn');
        if (String(options.filter).includes('entryUUID')) seen.push('id');
        return search(options, at);
      }) as typeof search;
      try {
        const list = await request.get('/api/v1/trash').set(as(ADMIN_A));
        expect(ids(list)).to.include.members(members.map(idOf));
      } finally {
        server.ldap.system.search = search;
      }
      expect(seen).to.deep.equal(['dn', 'id']);
    });

    describe('on an organization that changed meanwhile', () => {
      let parent: string;
      beforeEach(() => {
        parent = orgA;
      });
      const moving = (): string => `ou=${tag}Moving,${parent}`;
      const organizations: string[] = [];

      /** Trash an account of organization A, administering one below it */
      const trashAdministrator = async (uid: string): Promise<void> => {
        await account(uid, orgA);
        await server.ldap.add(moving(), {
          objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
          ou: `${tag}Moving`,
          twakeDepartmentPath: `${tag}OrgA / ${tag}Moving`,
          twakeLocalAdminLink: [dnOf(uid), dnOf(ADMIN_ALL)],
        });
        organizations.push(moving());
        await trash(uid, moving());
      };
      const moveTo = async (dn: string): Promise<void> => {
        await server.ldap.system.move(moving(), dn);
        organizations.push(dn);
      };

      afterEach(async () => {
        for (const dn of organizations.splice(0))
          await server.ldap.system.delete(dn).catch(() => undefined);
      });

      it('comes back under its new name', async () => {
        const uid = `${tag}.orgrenamed`;
        const renamed = `ou=${tag}Renamed,${orgA}`;
        await trashAdministrator(uid);
        await moveTo(renamed);
        expect(await restoreAs(uid, ADMIN_A)).to.deep.equal({
          restored: dnOf(uid),
        });
        expect(await values(renamed, 'twakeLocalAdminLink')).to.include(
          dnOf(uid)
        );
      });

      it('is judged where the organization is now', async () => {
        const uid = `${tag}.orgmoved`;
        const moved = `ou=${tag}Moving,${orgB}`;
        await trashAdministrator(uid);
        await moveTo(moved);
        await expectHidden(uid, ADMIN_A);
        expect(await values(moved, 'twakeLocalAdminLink')).to.not.include(
          dnOf(uid)
        );
        expect(await restoreAs(uid, ADMIN_ALL)).to.deep.equal({
          restored: dnOf(uid),
        });
        expect(await values(moved, 'twakeLocalAdminLink')).to.include(
          dnOf(uid)
        );
      });

      it('is judged on the DN recorded without an identifier', async () => {
        const uid = `${tag}.orgunknown`;
        parent = orgB;
        await trashAdministrator(uid);
        await moveTo(`ou=${tag}Renamed,${orgB}`);
        const record = ['trash', normalizeDn(trashDnOf(uid))] as const;
        const snapshot = decodeSnapshot(await storage.store.get(...record))!;
        for (const reference of snapshot.references) delete reference.entryUUID;
        await storage.store.set(
          ...record,
          encodeSnapshot(snapshot),
          Date.now() + 60_000
        );
        // Neither restored, purged nor listed
        await expectHidden(uid, ADMIN_A);
        expect(await restoreAs(uid, ADMIN_ALL)).to.deep.equal({
          restored: dnOf(uid),
          missingReferences: [
            { attribute: 'twakeLocalAdminLink', dn: moving() },
          ],
        });
      });

      it('refuses a restore while the organization cannot be looked up', async () => {
        const uid = `${tag}.orgunread`;
        await trashAdministrator(uid);
        const search = server.ldap.system.search;
        server.ldap.system.search = ((options, at) =>
          at === moving()
            ? Promise.reject(new Error('directory unavailable'))
            : search(options, at)) as typeof search;
        try {
          const res = await request
            .post(`/api/v1/trash/${idOf(uid)}/restore`)
            .set(as(ADMIN_A));
          expect(res.status, JSON.stringify(res.body)).to.equal(503);
        } finally {
          server.ldap.system.search = search;
        }
        await restoreAs(uid, ADMIN_A);
      });

      it('is named to who writes where the organization was', async () => {
        const uid = `${tag}.orggone`;
        await trashAdministrator(uid);
        await server.ldap.system.delete(moving());
        expect(await restoreAs(uid, ADMIN_A)).to.deep.equal({
          restored: dnOf(uid),
          missingReferences: [
            { attribute: 'twakeLocalAdminLink', dn: moving() },
          ],
        });
      });

      it('is counted, unnamed, to who could not read its holder', async () => {
        const uid = `${tag}.groupgone`;
        const gone = `cn=${tag}gone,${process.env.DM_LDAP_GROUP_BASE}`;
        await account(uid, orgA);
        await server.ldap.add(gone, {
          objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
          cn: `${tag}gone`,
          member: [dnOf(uid), dnOf(ADMIN_B)],
          twakeDepartmentLink: orgB,
          twakeDepartmentPath: tag,
        });
        await trash(uid);
        await server.ldap.system.delete(gone);
        expect(await restoreAs(uid, ADMIN_A)).to.deep.equal({
          restored: dnOf(uid),
          otherMissingReferences: 1,
        });
      });
    });
  });

  describe('links to entries gone while it was in the trash', () => {
    const account = (uid: string, extra: AttributesList): AttributesList => ({
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid,
      cn: uid,
      sn: 'Gone',
      givenName: 'Test',
      displayName: 'Test Gone',
      mail: `${uid}@example.com`,
      twakeDepartmentLink: orgA,
      twakeDepartmentPath: tag,
      ...extra,
    });
    const read = async (dn: string, attribute: string): Promise<unknown> =>
      (
        (await server.ldap.system.search(
          { paged: false, scope: 'base', attributes: [attribute] },
          dn
        )) as { searchEntries: AttributesList[] }
      ).searchEntries[0]?.[attribute];
    const cleanup: string[] = [];
    after(async () => {
      for (const dn of cleanup) {
        await server.ldap.system.delete(dn).catch(() => undefined);
        await server.ldap.system
          .delete(trashDnFor(dn, trashBase))
          .catch(() => undefined);
      }
    });

    it('drops a removable link to an entry deleted meanwhile', async () => {
      const holder = `${tag}.delegating`;
      const delegate = `${tag}.delegate`;
      cleanup.push(dnOf(holder), dnOf(delegate));
      await server.ldap.add(dnOf(delegate), account(delegate, {}));
      await server.ldap.add(
        dnOf(holder),
        account(holder, { twakeDelegatedUsers: dnOf(delegate) })
      );
      await server.ldap.delete(dnOf(holder));
      // Not taken out of the trashed holder: the trash is beside ou=users
      await server.ldap.delete(dnOf(delegate));
      expect(await read(trashDnOf(holder), 'twakeDelegatedUsers')).to.equal(
        dnOf(delegate)
      );

      const res = await request
        .post(`/api/v1/trash/${idOf(holder)}/restore`)
        .set(as(ADMIN_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      // Absent: read back as no value at all
      expect(
        [await read(dnOf(holder), 'twakeDelegatedUsers')].flat().filter(Boolean)
      ).to.deep.equal([]);
    });

    it('refuses to restore an entry whose restricted link is gone', async () => {
      const holder = `${tag}.titled`;
      const position = `cn=Gone ${tag},ou=positions,${base}`;
      cleanup.push(dnOf(holder), position);
      await server.ldap.add(position, {
        objectClass: ['top', 'twakePosition'],
        cn: `Gone ${tag}`,
      });
      await server.ldap.add(dnOf(holder), account(holder, { title: position }));
      await server.ldap.delete(dnOf(holder));
      // Allowed: the trashed holder is not seen from ou=users
      await server.ldap.delete(position);

      const res = await request
        .post(`/api/v1/trash/${idOf(holder)}/restore`)
        .set(as(ADMIN_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(409);
      expect(res.body).to.include({
        code: 'missingTarget',
        attribute: 'title',
        value: position,
      });
      const still = await request.get('/api/v1/trash').set(as(ADMIN_A));
      expect(ids(still)).to.include(idOf(holder));
    });

    it('drops only the members that were entries of the directory', async () => {
      const rules = server.loadedPlugins[
        'ldapEnterpriseRules'
      ] as LdapEnterpriseRules;
      const groupBase = process.env.DM_LDAP_GROUP_BASE as string;
      const gone = dnOf(`${tag}.nobody`);
      const external = `mail=someone@elsewhere.org,ou=external,${base}`;
      const missing = await rules.missingTargets(`cn=${tag},${groupBase}`, {
        objectClass: ['top', 'groupOfNames'],
        cn: tag,
        member: [dnOf(ADMIN_A), gone, external],
      });
      expect(missing).to.deep.equal({
        restrict: [],
        remove: [['member', [gone]]],
      });
    });
  });
});
