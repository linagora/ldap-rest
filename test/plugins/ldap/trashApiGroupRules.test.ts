/**
 * The trash under `authzPerBranch`, where belonging to a group gives the
 * rights its rules carry. Trashing an account takes it out of its groups, or
 * has the directory (`refint`) follow it there; a restore gives both back.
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

/** @param complete whether links are recorded, and stripped by the server */
const suite = (title: string, complete: boolean): Mocha.Suite =>
  describe(title, function () {
    let server: DM;
    let storage: Storage | undefined;
    let authz: AuthzPerBranch;
    let request: ReturnType<typeof supertest>;
    let dir: string;
    let userBranch: string;
    let groupBranch: string;
    let trashBase: string;

    const tag = `tgrp${complete ? 'full' : 'bare'}${Date.now()}`;
    const LOCAL = `${tag}-local`;
    const TOP = `${tag}-top`;
    const NARROWED = `${tag}-narrowed`;
    const RULED = `${tag}-ruled`;
    const all = { read: true, write: true, delete: true };
    const dnOf = (uid: string): string => `uid=${uid},${userBranch}`;
    const groupOf = (cn: string): string => `cn=${tag}${cn},${groupBranch}`;
    const as = (uid: string): Record<string, string> => ({
      'X-Test-User': uid,
    });

    const saved: Record<string, string | undefined> = {};
    const set = (key: string, value: string): void => {
      saved[key] = process.env[key];
      process.env[key] = value;
    };
    const created: string[] = [];
    /** A group outside --ldap-group-base: a rule names it all the same */
    const outside = (): string => `cn=${tag}out,${process.env.DM_LDAP_BASE}`;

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
            [RULED]: { [base]: all },
            [NARROWED]: {
              [base]: all,
              [groupBranch]: { ...all, write: false },
            },
          },
          // Spelled otherwise than the directory does
          groups: {
            [groupOf('admins').toUpperCase()]: { [base]: all },
            [outside()]: { [base]: all },
          },
        })
      );

      server = new DM();
      await server.ready;
      await server.registerPlugin('testAuth', new TestAuthPlugin(server));
      authz = new AuthzPerBranch(server);
      await server.registerPlugin('authzPerBranch', authz);
      if (complete) {
        await server.registerPlugin('ldapGroups', new LdapGroups(server));
        storage = new Storage(server);
        await server.registerPlugin('storage', storage);
      }
      await server.registerPlugin('trash', new TrashPlugin(server));
      await server.registerPlugin('trashApi', new TrashApi(server));
      server.setupErrorMiddleware();
      request = supertest(server.app);
    });

    after(async function () {
      this.timeout(15000);
      // The entries below go first
      for (const dn of created.reverse())
        for (const at of [
          trashDnFor(dn, trashBase),
          dn,
          `${dn.split(',')[0]},${trashDnFor(dn.slice(dn.indexOf(',') + 1), trashBase)}`,
        ])
          await server?.ldap.system.delete(at).catch(() => undefined);
      await storage?.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
      for (const [key, value] of Object.entries(saved))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    });

    const enrol = async (
      dn: string,
      uid: string,
      group: string
    ): Promise<void> => {
      await server.ldap.system.add(dn, {
        objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
        cn: uid,
        sn: 'Member',
        uid,
        mail: `${uid}@test.org`,
      });
      created.push(dn);
      await server.ldap.system.add(group, {
        objectClass: ['groupOfNames', 'top'],
        cn: group.slice('cn='.length, group.indexOf(',')),
        member: [dn, `uid=john.doe,${userBranch}`],
      });
      created.push(group);
    };
    const membersOf = async (group: string): Promise<string[]> =>
      [
        (
          (await server.ldap.system.search(
            { paged: false, scope: 'base', attributes: ['member'] },
            group
          )) as SearchResult
        ).searchEntries[0].member as string | string[],
      ].flat();
    /** `refint` follows a move after it is answered */
    const isMember = async (
      group: string,
      dn: string,
      wanted: boolean
    ): Promise<void> => {
      for (let tries = 0; tries < 20; tries++) {
        server.ldap.invalidateCache(group);
        if ((await membersOf(group)).includes(dn) === wanted) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect.fail(`${dn} ${wanted ? 'is not' : 'is still'} in ${group}`);
    };
    const idAt = (dn: string): string =>
      trashSlotId(trashDnFor(dn, trashBase), trashBase)!;
    const trash = async (dn: string): Promise<void> => {
      await server.ldap.delete(dn);
      await server.hookBus.settled();
    };
    const listed = async (admin: string): Promise<string[]> =>
      (
        (await request.get('/api/v1/trash').set(as(admin))).body.entries as {
          id: string;
        }[]
      ).map(entry => entry.id);
    const expectRefused = async (dn: string, status = 404): Promise<void> => {
      const restore = await request
        .post(`/api/v1/trash/${idAt(dn)}/restore`)
        .set(as(LOCAL));
      expect(restore.status, JSON.stringify(restore.body)).to.equal(status);
      const purge = await request
        .delete(`/api/v1/trash/${idAt(dn)}`)
        .set(as(LOCAL));
      expect(purge.status, JSON.stringify(purge.body)).to.equal(status);
      expect(await listed(LOCAL)).to.not.include(idAt(dn));
    };
    const restoreAs = async (dn: string, admin: string): Promise<void> => {
      expect(await listed(admin)).to.include(idAt(dn));
      const res = await request
        .post(`/api/v1/trash/${idAt(dn)}/restore`)
        .set(as(admin));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
    };

    for (const [where, groupDn] of [
      ['', () => groupOf('admins')],
      [' outside the group base', outside],
    ] as [string, () => string][])
      it(`keeps an administrator by a group${where} from who may not write its branches`, async () => {
        const uid = `${tag}-boss${where ? 'out' : ''}`;
        await enrol(dnOf(uid), uid, groupDn());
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
        await trash(dnOf(uid));
        await isMember(groupDn(), dnOf(uid), false);
        // A lookup by identity says it administers nothing
        expect(await authz.getUserGroups(uid)).to.deep.equal([]);

        await expectRefused(dnOf(uid));
        await restoreAs(dnOf(uid), TOP);
        await isMember(groupDn(), dnOf(uid), true);
        await server.ldap.system.delete(groupDn());
      });

    it('judges a member whose RDN is not its identity', async () => {
      const dn = `cn=${tag}-named,${userBranch}`;
      await enrol(dn, `${tag}-named`, groupOf('admins'));
      await trash(dn);
      await expectRefused(dn);
      await restoreAs(dn, TOP);
      await server.ldap.system.delete(groupOf('admins'));
    });

    it('judges an account the rules name, whatever its RDN', async () => {
      const dn = `cn=${tag}-ruled,${userBranch}`;
      await enrol(dn, RULED, groupOf('ruled'));
      await trash(dn);
      await expectRefused(dn);
      await restoreAs(dn, TOP);

      // Below the entry restored too
      const team = `ou=${tag}ruledteam,${userBranch}`;
      await server.ldap.system.delete(dn);
      await server.ldap.system.add(team, {
        objectClass: ['top', 'organizationalUnit'],
        ou: `${tag}ruledteam`,
      });
      created.push(team);
      const below = `cn=${tag}-ruled,${team}`;
      await enrol(below, RULED, groupOf('ruledbelow'));
      await trash(team);
      await expectRefused(team);
      await restoreAs(team, TOP);
    });

    it('judges what lies below the entry restored', async () => {
      const team = `ou=${tag}team,${userBranch}`;
      const dn = `uid=${tag}-below,${team}`;
      await server.ldap.system.add(team, {
        objectClass: ['top', 'organizationalUnit'],
        ou: `${tag}team`,
      });
      created.push(team);
      await enrol(dn, `${tag}-below`, groupOf('admins'));
      await trash(team);
      await expectRefused(team);
      await restoreAs(team, TOP);
      await isMember(groupOf('admins'), dn, true);
      await server.ldap.system.delete(groupOf('admins'));
    });

    it('touches nothing whose links cannot be looked up', async () => {
      const uid = `${tag}-unknown`;
      await enrol(dnOf(uid), uid, groupOf('unknown'));
      await trash(dnOf(uid));
      const original = server.ldap.search.bind(server.ldap);
      server.ldap.search = ((
        options: { filter?: string },
        ...rest: [string]
      ) =>
        options.filter?.includes('(member=') &&
        options.filter.includes('ou=trash')
          ? Promise.reject(new Error('directory unavailable'))
          : original(options, ...rest)) as typeof server.ldap.search;
      try {
        await expectRefused(dnOf(uid), 503);
      } finally {
        server.ldap.search = original;
      }
      await restoreAs(dnOf(uid), LOCAL);
    });

    it('restores a member of a group no rule names, with its membership', async () => {
      const uid = `${tag}-reader`;
      await enrol(dnOf(uid), uid, groupOf('readers'));
      await trash(dnOf(uid));
      await isMember(groupOf('readers'), dnOf(uid), false);
      await restoreAs(dnOf(uid), LOCAL);
      await isMember(groupOf('readers'), dnOf(uid), true);
    });

    it('looks up the groups recorded only to judge the caller', async function () {
      if (!complete) this.skip();
      const dn = dnOf(`${tag}-lookup`);
      const group = groupOf('lookup');
      await enrol(dn, `${tag}-lookup`, group);
      await trash(dn);
      const search = server.ldap.system.search;
      let lookups = 0;
      server.ldap.system.search = ((options, at) => {
        if (at === group) lookups++;
        return search(options, at);
      }) as typeof search;
      try {
        expect(await listed(TOP)).to.include(idAt(dn));
        expect(lookups).to.equal(0);
        expect(await listed(LOCAL)).to.include(idAt(dn));
        expect(lookups).to.equal(1);
      } finally {
        server.ldap.system.search = search;
      }
    });

    describe('the references judged', () => {
      const judge = (
        attribute: string,
        req?: Partial<DmRequest>,
        holder = groupOf('ADMINS')
      ): Promise<unknown> =>
        authz
          .judgeReferences(
            dnOf('someone'),
            trashDnFor(dnOf('someone'), trashBase),
            [{ dn: holder, attribute }],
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

      it('are judged for who holds the whole tree but a branch', async () => {
        authz.authConfig!.groups![groupOf('narrow')] = { [groupBranch]: all };
        // The rules are indexed per object
        authz.authConfig!.groups = { ...authz.authConfig!.groups };
        const narrow = groupOf('narrow');
        expect(await judge('member', { user: NARROWED }, narrow)).to.equal(403);
        expect(await judge('member', { user: TOP }, narrow)).to.equal(
          'allowed'
        );
      });

      it('are judged for nobody without a caller', async () => {
        expect(await judge('member')).to.equal('allowed');
        expect(await judge('member', {})).to.equal('allowed');
      });
    });
  });

suite('Trash API scope (by group rules)', true);
suite('Trash API scope (by group rules), without storage nor groups', false);
