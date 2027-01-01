/**
 * An account that rules name is held to the branches they give it, whatever
 * its RDN: a caller resolves by `--ldap-user-main-attribute`, and so does the
 * account about to be written.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect } from 'chai';
import type { Response } from 'express';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import type { Role } from '../../../src/abstract/plugin';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type {
  AttributesList,
  ModifyRequest,
  SearchResult,
} from '../../../src/lib/ldapActions';
import AuthzPerBranch from '../../../src/plugins/auth/authzPerBranch';
import LdapBulkImport from '../../../src/plugins/ldap/bulkImport';
import Scim from '../../../src/plugins/scim/scim';
import { LDAP_ENV_VARS, skipIfMissingEnvVars } from '../../helpers/env';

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

for (const main of ['uid', 'mail'])
  describe(`authzPerBranch, accounts found by ${main}`, function () {
    const all = { read: true, write: true, delete: true };
    const tag = `apbi${main}`;
    const login = (name: string): string =>
      main === 'mail' ? `${tag}-${name}@test.org` : `${tag}-${name}`;
    const LOCAL = login('local');
    const TOP = login('top');
    const RULED = login('ruled');
    const GROUPED = login('grouped');

    let base: string;
    let users: string;
    let server: DM;
    let authz: AuthzPerBranch;
    let request: ReturnType<typeof supertest>;
    let dir: string;
    const saved: Record<string, string | undefined> = {};
    const set = (key: string, value: string): void => {
      saved[key] = process.env[key];
      process.env[key] = value;
    };
    /** Every entry a test may leave, children first */
    const names = ['ruled', 'grouped', 'plain', 'new', 'moved'];
    const at = (rdn: string): string => `${rdn},${users}`;
    const cn = (name: string): string => at(`cn=${tag}-${name}`);
    const team = (): string => at(`ou=${tag}-team`);
    const admins = (): string => `cn=${tag}-admins,ou=groups,${base}`;
    const nested = (): string => cn('nested');

    const person = (name: string, more: AttributesList): AttributesList => ({
      objectClass: ['top', 'person', 'organizationalPerson', 'inetOrgPerson'],
      cn: `${tag}-${name}`,
      sn: 'Identity',
      ...more,
    });
    const as = (user: string): DmRequest => ({ user }) as unknown as DmRequest;
    /** What became of a write: `done`, or the status it was refused with */
    const outcome = (write: Promise<unknown>): Promise<unknown> =>
      write.then(
        () => 'done',
        err => (err as { statusCode?: number }).statusCode ?? err
      );
    const modify = (
      dn: string,
      changes: ModifyRequest,
      user = LOCAL
    ): Promise<unknown> => outcome(server.ldap.modify(dn, changes, as(user)));
    const password = (dn: string, user = LOCAL): Promise<unknown> =>
      modify(dn, { replace: { userPassword: 'changed' } }, user);
    const add = (
      dn: string,
      entry: AttributesList,
      user = LOCAL
    ): Promise<unknown> => outcome(server.ldap.add(dn, entry, as(user)));
    const rename = (dn: string, to: string, user = LOCAL): Promise<unknown> =>
      outcome(server.ldap.rename(dn, to, as(user)));
    const remove = (dn: string, user = LOCAL): Promise<unknown> =>
      outcome(server.ldap.delete(dn, as(user)));

    const clean = async (): Promise<void> => {
      const found = (await server.ldap.system.search(
        { paged: false, scope: 'sub', filter: '(sn=Identity)' },
        users
      )) as SearchResult;
      for (const dn of [
        ...found.searchEntries.map(entry => entry.dn),
        ...names.map(cn),
        admins(),
        nested(),
        team(),
      ])
        await server.ldap.system.delete(dn).catch(() => undefined);
    };

    before(function () {
      skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
    });

    before(async function () {
      this.timeout(25000);
      base = process.env.DM_LDAP_BASE as string;
      users = `ou=users,${base}`;
      dir = mkdtempSync(join(tmpdir(), 'apbi-'));
      const schema = join(dir, 'people.json');
      writeFileSync(
        schema,
        JSON.stringify({
          base: users,
          mainAttribute: 'cn',
          properties: {
            objectClass: {
              type: 'array',
              fixed: true,
              default: [
                'top',
                'person',
                'organizationalPerson',
                'inetOrgPerson',
              ],
            },
            cn: { type: 'string', required: true },
            sn: { type: 'string', required: true },
            uid: { type: 'string' },
            mail: { type: 'string' },
          },
        })
      );
      set('DM_LDAP_USER_ATTRIBUTE', main);
      set('DM_BULK_IMPORT_SCHEMAS', `people:${schema}`);
      set('DM_SCIM_USER_BASE', users);
      set('DM_SCIM_GROUP_BASE', `ou=groups,${base}`);
      set(
        'DM_AUTHZ_PER_BRANCH_CONFIG',
        JSON.stringify({
          default: { read: true, write: false, delete: false },
          users: {
            [LOCAL]: { [users]: all },
            [TOP]: { [base]: all },
            [RULED]: { [base]: all },
          },
          groups: { [admins()]: { [base]: all } },
        })
      );
      server = new DM();
      await server.ready;
      await server.registerPlugin('testAuth', new TestAuthPlugin(server));
      authz = new AuthzPerBranch(server);
      await server.registerPlugin('authzPerBranch', authz);
      await server.registerPlugin('bulkImport', new LdapBulkImport(server));
      await server.registerPlugin('scim', new Scim(server));
      server.setupErrorMiddleware();
      request = supertest(server.app);
      await clean();
    });

    after(async function () {
      if (server) await clean();
      if (dir) rmSync(dir, { recursive: true, force: true });
      for (const [key, value] of Object.entries(saved))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    });

    beforeEach(async () => {
      for (const [name, identity] of [
        ['ruled', RULED],
        ['grouped', GROUPED],
        ['plain', login('plain')],
      ])
        await server.ldap.system.add(
          cn(name),
          person(name, { [main]: identity })
        );
      await server.ldap.system.add(admins(), {
        objectClass: ['top', 'groupOfNames'],
        cn: `${tag}-admins`,
        member: [cn('grouped'), nested()],
      });
      await server.ldap.system.add(team(), {
        objectClass: ['top', 'organizationalUnit'],
        ou: `${tag}-team`,
      });
      authz.forgetGroups();
    });

    afterEach(clean);

    for (const [by, name, identity] of [
      ['a users rule', 'ruled', RULED],
      ['a group rule', 'grouped', GROUPED],
    ])
      describe(`an account with the rights of ${by}`, () => {
        it('has them', async () => {
          expect(await authz.getUserPermissions(identity, base)).to.deep.equal(
            all
          );
        });

        for (const [what, write] of [
          ['password', () => password(cn(name))],
          ['name', () => rename(cn(name), cn('moved'))],
          ['place', () => rename(cn(name), `cn=${tag}-moved,${team()}`)],
          ['identity', () => modify(cn(name), { delete: [main] })],
          ['life', () => remove(cn(name))],
        ] as [string, () => Promise<unknown>][])
          it(`keeps its ${what} from who lacks them`, async () => {
            expect(await write()).to.equal(403);
          });

        it('is written by who holds them, itself included', async () => {
          expect(await password(cn(name), identity), 'itself').to.equal('done');
          expect(await password(cn(name), TOP), 'password').to.equal('done');
          expect(await rename(cn(name), cn('moved'), TOP)).to.equal('done');
          expect(await remove(cn('moved'), TOP), 'delete').to.equal('done');
        });
      });

    it('reads every identity of an account, in any case', async () => {
      await server.ldap.system.modify(cn('plain'), {
        add: { [main]: RULED.toUpperCase() },
      });
      expect(await password(cn('plain'))).to.equal(403);
    });

    it('judges an account whose identity names two entries', async () => {
      await server.ldap.system.modify(cn('plain'), {
        add: { [main]: GROUPED },
      });
      authz.forgetGroups();
      // No group applies while it does, but a write may end it
      expect(await authz.getUserGroups(GROUPED)).to.deep.equal([]);
      expect(await password(cn('grouped'))).to.equal(403);
      // The other entry has none of the rights
      expect(await password(cn('plain'))).to.equal('done');
    });

    it('leaves ordinary accounts to their branch', async () => {
      expect(
        await add(cn('new'), person('new', { [main]: login('new') }))
      ).to.equal('done');
      expect(await password(cn('new'))).to.equal('done');
      expect(
        await modify(cn('new'), { add: { [main]: login('other') } })
      ).to.equal('done');
      expect(await rename(cn('new'), cn('moved'))).to.equal('done');
      expect(await rename(cn('moved'), `cn=${tag}-new,${team()}`)).to.equal(
        'done'
      );
      expect(await remove(`cn=${tag}-new,${team()}`)).to.equal('done');
    });

    it('judges an account named by its identity', async () => {
      const dn = at(`${main}=${RULED}`);
      await server.ldap.system.delete(cn('ruled'));
      await server.ldap.system.add(dn, person('ruled', { [main]: RULED }));
      expect(await password(dn)).to.equal(403);
      expect(await remove(dn)).to.equal(403);
      expect(await password(dn, RULED)).to.equal('done');
      expect(await password(dn, TOP)).to.equal('done');
    });

    describe('an identity the rules name', () => {
      const alias = main === 'uid' ? 'userid' : 'rfc822Mailbox';
      const named = (): string => at(`${main}=${login('new')}`);
      const addNamed = (): Promise<unknown> =>
        server.ldap.system.add(
          named(),
          person('new', { [main]: login('new') })
        );

      for (const [how, write] of [
        ['a create', () => add(cn('new'), person('new', { [main]: RULED }))],
        [
          'an added value',
          () => modify(cn('plain'), { add: { [main]: RULED } }),
        ],
        [
          'a replaced value, in any case',
          () =>
            modify(cn('plain'), {
              replace: { [main.toUpperCase()]: RULED.toUpperCase() },
            }),
        ],
        [
          'another name of the attribute',
          () => modify(cn('plain'), { add: { [alias]: RULED } }),
        ],
        [
          'a rename',
          async () => {
            await addNamed();
            return rename(named(), at(`${main}=${RULED}`));
          },
        ],
        [
          'a rename by another name of the attribute',
          async () => {
            await addNamed();
            return rename(named(), at(`${alias}=${RULED}`));
          },
        ],
      ] as [string, () => Promise<unknown>][])
        it(`is not given by ${how} to who lacks its rights`, async () => {
          expect(await write()).to.equal(403);
        });

      it('is given by who holds its rights', async () => {
        expect(
          await add(cn('new'), person('new', { [main]: RULED }), TOP)
        ).to.equal('done');
        expect(
          await modify(cn('plain'), { add: { [main]: RULED } }, TOP)
        ).to.equal('done');
      });
    });

    it('judges the accounts a group names before they exist', async () => {
      expect(
        await add(nested(), person('nested', { [main]: login('nested') }))
      ).to.equal(403);
      expect(await rename(cn('plain'), nested())).to.equal(403);
      // Not an account: a group in a group is given nothing
      const group = {
        objectClass: ['top', 'groupOfNames', 'extensibleObject'],
        cn: `${tag}-nested`,
        member: [cn('plain')],
      };
      expect(await add(nested(), group)).to.equal('done');
      expect(
        await modify(nested(), { replace: { description: 'nested' } })
      ).to.equal('done');
      // Until it is one
      expect(
        await modify(nested(), { add: { [main]: login('nested') } })
      ).to.equal(403);
    });

    it('keeps the members of a group rules name to who holds its rights', async () => {
      authz.authConfig!.users![LOCAL][`ou=groups,${base}`] = all;
      try {
        const member = { add: { member: cn('plain') } };
        expect(await modify(admins(), member)).to.equal(403);
        expect(await modify(admins(), member, TOP)).to.equal('done');
      } finally {
        delete authz.authConfig!.users![LOCAL][`ou=groups,${base}`];
      }
    });

    it('writes nothing it cannot read', async () => {
      const original = server.ldap.search.bind(server.ldap);
      server.ldap.search = ((...args: Parameters<typeof original>) =>
        args[0].scope === 'base' && args[0].attributes?.[0] === main
          ? Promise.reject(new Error('directory unavailable'))
          : original(...args)) as typeof server.ldap.search;
      try {
        expect(await password(cn('ruled'))).to.equal(503);
      } finally {
        server.ldap.search = original;
      }
    });

    it('holds a bulk import to it', async () => {
      const row = async (
        name: string,
        identity: string
      ): Promise<Record<string, unknown>> => {
        const res = await request
          .post('/api/v1/ldap/bulk-import/people')
          .set('X-Test-User', LOCAL)
          .attach(
            'file',
            Buffer.from(`cn,sn,${main}\n${tag}-${name},Identity,${identity}`),
            'rows.csv'
          );
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        return res.body as Record<string, unknown>;
      };
      expect(await row('new', RULED)).to.include({ created: 0, failed: 1 });
      expect(await row('new', login('new'))).to.include({
        created: 1,
        failed: 0,
      });
    });

    it('holds SCIM to it', async () => {
      const create = async (identity: string): Promise<number> =>
        (
          await request
            .post('/scim/v2/Users')
            .set('X-Test-User', LOCAL)
            .set('Content-Type', 'application/scim+json')
            .send({
              schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
              userName: main === 'uid' ? identity : `${tag}-scim`,
              name: { familyName: 'Identity', givenName: 'Scim' },
              displayName: 'Scim',
              emails: [
                {
                  value: main === 'mail' ? identity : `${tag}@test.org`,
                  primary: true,
                },
              ],
            })
        ).status;
      expect(await create(RULED)).to.equal(403);
      expect(await create(login('scim'))).to.equal(201);
    });
  });

describe('authzPerBranch, accounts named by uid', function () {
  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  /** The searches a judgement makes, for a configuration */
  const searches = async (config: Record<string, unknown>): Promise<number> => {
    const previous = process.env.DM_AUTHZ_PER_BRANCH_CONFIG;
    process.env.DM_AUTHZ_PER_BRANCH_CONFIG = JSON.stringify(config);
    try {
      const server = new DM();
      await server.ready;
      const authz = new AuthzPerBranch(server);
      let count = 0;
      const original = server.ldap.search.bind(server.ldap);
      server.ldap.search = ((...args: Parameters<typeof original>) => {
        count++;
        return original(...args);
      }) as typeof server.ldap.search;
      await authz['administeredBranches'](
        `uid=john.doe,ou=users,${process.env.DM_LDAP_BASE}`
      );
      return count;
    } finally {
      if (previous === undefined) delete process.env.DM_AUTHZ_PER_BRANCH_CONFIG;
      else process.env.DM_AUTHZ_PER_BRANCH_CONFIG = previous;
    }
  };

  it('reads the directory only for the rules there are', async () => {
    const base = process.env.DM_LDAP_BASE as string;
    const rules = (write: boolean): object => ({
      [base]: { read: true, write, delete: false },
    });
    const group = `cn=apbi-none,ou=groups,${base}`;
    expect(await searches({ default: { read: true } })).to.equal(0);
    expect(
      await searches({
        users: { reader: rules(false) },
        groups: { [group]: rules(false) },
      })
    ).to.equal(0);
    expect(await searches({ groups: { [group]: rules(true) } })).to.equal(1);
    expect(await searches({ users: { boss: rules(true) } })).to.equal(1);
    expect(
      await searches({
        users: { boss: rules(true) },
        groups: { [group]: rules(true) },
      })
    ).to.equal(2);
  });
});
