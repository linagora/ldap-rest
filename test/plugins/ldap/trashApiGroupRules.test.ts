/**
 * The trash under `authzPerBranch`, where belonging to a group gives the
 * rights its rules carry. Trashing an account takes it out of its groups, so
 * what a restore gives it back is read from the links recorded then.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { expect } from 'chai';
import supertest from 'supertest';
import type { Response } from 'express';

import { DM } from '../../../src/bin';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type { Role } from '../../../src/abstract/plugin';
import type { SearchResult } from '../../../src/lib/ldapActions';
import AuthzPerBranch from '../../../src/plugins/auth/authzPerBranch';
import LdapGroups from '../../../src/plugins/ldap/groups';
import Storage from '../../../src/plugins/storage';
import TrashPlugin from '../../../src/plugins/ldap/trash';
import TrashApi from '../../../src/plugins/ldap/trashApi';
import { trashDnFor, trashSlotId } from '../../../src/lib/trashSlot';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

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

describe('Trash API scope (by group rules)', function () {
  let server: DM;
  let storage: Storage;
  let authz: AuthzPerBranch;
  let request: ReturnType<typeof supertest>;
  let dir: string;
  let userBranch: string;
  let groupBranch: string;
  let trashBase: string;

  const tag = `tgrp${Date.now()}`;
  const LOCAL = `${tag}-local`;
  const TOP = `${tag}-top`;
  const all = { read: true, write: true, delete: true };
  const dnOf = (uid: string): string => `uid=${uid},${userBranch}`;
  const groupOf = (cn: string): string => `cn=${tag}${cn},${groupBranch}`;
  const idOf = (uid: string): string =>
    trashSlotId(trashDnFor(dnOf(uid), trashBase), trashBase)!;
  const as = (uid: string): Record<string, string> => ({ 'X-Test-User': uid });

  const saved: Record<string, string | undefined> = {};
  const set = (key: string, value: string): void => {
    saved[key] = process.env[key];
    process.env[key] = value;
  };
  const users: string[] = [];

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS, 'DM_LDAP_GROUP_BASE']);
  });

  before(async function () {
    this.timeout(25000);
    const base = process.env.DM_LDAP_BASE as string;
    userBranch = `ou=users,${base}`;
    groupBranch = process.env.DM_LDAP_GROUP_BASE as string;
    trashBase = `ou=trash,${base}`;
    dir = mkdtempSync(join(tmpdir(), 'trashgroups-'));
    set('DM_STORAGE_BACKEND', 'file');
    set('DM_STORAGE_FILE_DIRECTORY', dir);
    set('DM_STORAGE_SWEEP_INTERVAL', '0');
    set('DM_TRASH_BASE', trashBase);
    set('DM_TRASH_WATCHED_BASES', userBranch);
    set('DM_TRASH_PURGE_INTERVAL', '0');
    set(
      'DM_AUTHZ_PER_BRANCH_CONFIG',
      JSON.stringify({
        default: { read: true, write: false, delete: false },
        users: {
          [LOCAL]: { [userBranch]: all },
          [TOP]: { [base]: all },
        },
        // Spelled otherwise than the directory does
        groups: { [groupOf('admins').toUpperCase()]: { [base]: all } },
      })
    );

    server = new DM();
    await server.ready;
    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    authz = new AuthzPerBranch(server);
    await server.registerPlugin('authzPerBranch', authz);
    await server.registerPlugin('ldapGroups', new LdapGroups(server));
    storage = new Storage(server);
    await server.registerPlugin('storage', storage);
    await server.registerPlugin('trash', new TrashPlugin(server));
    await server.registerPlugin('trashApi', new TrashApi(server));
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  after(async function () {
    this.timeout(15000);
    for (const uid of users)
      for (const dn of [dnOf(uid), trashDnFor(dnOf(uid), trashBase)])
        await server?.ldap.system.delete(dn).catch(() => undefined);
    for (const cn of ['admins', 'readers'])
      await server?.ldap.system.delete(groupOf(cn)).catch(() => undefined);
    await storage?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });

  const member = async (uid: string, cn: string): Promise<void> => {
    users.push(uid);
    await server.ldap.add(dnOf(uid), {
      objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
      cn: uid,
      sn: 'Member',
      uid,
      mail: `${uid}@test.org`,
    });
    await server.ldap.add(groupOf(cn), {
      objectClass: ['groupOfNames', 'top'],
      cn: `${tag}${cn}`,
      member: [dnOf(uid), `uid=john.doe,${userBranch}`],
    });
  };
  const membersOf = async (cn: string): Promise<string[]> =>
    [
      (
        (await server.ldap.system.search(
          { paged: false, scope: 'base', attributes: ['member'] },
          groupOf(cn)
        )) as SearchResult
      ).searchEntries[0].member as string | string[],
    ].flat();
  const listed = async (admin: string): Promise<string[]> =>
    (
      (await request.get('/api/v1/trash').set(as(admin))).body.entries as {
        id: string;
      }[]
    ).map(entry => entry.id);

  it('keeps an administrator by group from who may not write its branches', async () => {
    const uid = `${tag}-boss`;
    await member(uid, 'admins');
    // Alive: the same caller may not delete it
    await server.ldap
      .authorize('ldapdeleterequest', [
        dnOf(uid),
        { user: LOCAL } as unknown as DmRequest,
      ])
      .then(
        () => expect.fail('the delete was allowed'),
        err => expect(err).to.have.property('statusCode', 403)
      );
    await server.ldap.delete(dnOf(uid));
    await server.hookBus.settled();
    expect(await membersOf('admins')).to.not.include(dnOf(uid));
    // Nothing the directory holds says it administers anything
    expect(await authz.getUserGroups(uid)).to.deep.equal([]);

    const restore = await request
      .post(`/api/v1/trash/${idOf(uid)}/restore`)
      .set(as(LOCAL));
    expect(restore.status, JSON.stringify(restore.body)).to.equal(404);
    const purge = await request
      .delete(`/api/v1/trash/${idOf(uid)}`)
      .set(as(LOCAL));
    expect(purge.status, JSON.stringify(purge.body)).to.equal(404);
    expect(await listed(LOCAL)).to.not.include(idOf(uid));

    expect(await listed(TOP)).to.include(idOf(uid));
    const res = await request
      .post(`/api/v1/trash/${idOf(uid)}/restore`)
      .set(as(TOP));
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(await membersOf('admins')).to.include(dnOf(uid));
  });

  it('restores a member of a group no rule names, with its membership', async () => {
    const uid = `${tag}-reader`;
    await member(uid, 'readers');
    await server.ldap.delete(dnOf(uid));
    await server.hookBus.settled();
    expect(await membersOf('readers')).to.not.include(dnOf(uid));

    expect(await listed(LOCAL)).to.include(idOf(uid));
    const res = await request
      .post(`/api/v1/trash/${idOf(uid)}/restore`)
      .set(as(LOCAL));
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(await membersOf('readers')).to.include(dnOf(uid));
  });

  describe('the references judged', () => {
    const judge = (
      attribute: string,
      req?: Partial<DmRequest>
    ): Promise<unknown> =>
      authz
        .judgeReferences(
          dnOf('someone'),
          [{ dn: groupOf('ADMINS'), attribute }],
          req as DmRequest
        )
        .then(
          () => 'allowed',
          err => (err as { statusCode?: number }).statusCode
        );

    it('are the memberships, in any case', async () => {
      expect(await judge('MEMBER', { user: LOCAL })).to.equal(403);
      expect(await judge('member', { user: TOP })).to.equal('allowed');
      expect(await judge('owner', { user: LOCAL })).to.equal('allowed');
    });

    it('are judged for nobody without a caller', async () => {
      expect(await judge('member')).to.equal('allowed');
      expect(await judge('member', {})).to.equal('allowed');
    });
  });
});
