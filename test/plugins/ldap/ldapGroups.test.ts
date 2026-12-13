import { expect } from 'chai';
import supertest from 'supertest';
import { SearchResult } from 'ldapts';
import type { Response } from 'express';

import { DM } from '../../../src/bin';
import LdapGroups from '../../../src/plugins/ldap/groups';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type { Role } from '../../../src/abstract/plugin';
import type { ChangeContext } from '../../../src/lib/changeContext';
import type { Hooks } from '../../../src/hooks';
import { waitFor } from '../../helpers/waitFor';

const { DM_LDAP_GROUP_BASE } = process.env;
process.env.DM_GROUP_SCHEMA = '';

/** Authentication reduced to a header, so the test is about the change context */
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

describe('LdapGroups Plugin', function () {
  let server: DM;
  let plugin: LdapGroups;

  const user1 = `uid=user1,${process.env.DM_LDAP_BASE}`;
  const user2 = `uid=user2,${process.env.DM_LDAP_BASE}`;

  before(async () => {
    server = new DM();
    plugin = new LdapGroups(server);
    const entry = {
      objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
      cn: 'Test User',
      sn: 'User',
      uid: 'testuser',
      mail: 'test@test.org',
    };
    await plugin.ldap.add(user1, entry);
    await plugin.ldap.add(user2, { ...entry, mail: 'test2@test.org' });
  });

  after(async () => {
    try {
      await plugin.ldap.delete(user1);
      await plugin.ldap.delete(user2);
    } catch {
      // ignore
    }
  });

  afterEach(async () => {
    try {
      await plugin.deleteGroup('testgroup');
    } catch {
      // ignore
    }
  });

  describe('constructor', () => {
    it('should set base from config', () => {
      expect(plugin.base).to.equal(DM_LDAP_GROUP_BASE);
    });
  });

  describe('New group', () => {
    it('should add/delete group with members', async () => {
      await plugin.addGroup('testgroup', [user1]);
      const listEntries = await plugin.listGroups();
      expect(listEntries).to.have.property('testgroup');
      expect(await plugin.searchGroupsByName('testgroup')).to.deep.equal({
        testgroup: {
          dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroup',
          member: [user1],
        },
      });
      expect(await plugin.deleteGroup('testgroup')).to.be.true;
    });

    it('should add/delete group even if no members', async () => {
      await plugin.addGroup('testgroup');
      expect(await plugin.searchGroupsByName('testgroup')).to.deep.equal({
        testgroup: {
          dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroup',
          member: [],
        },
      });
      expect(await plugin.deleteGroup('testgroup')).to.be.true;
    });

    it('should add/modify/delete group with additional attributes', async () => {
      await plugin.addGroup('testgroup', [user1], {
        description: 'My test group',
      });
      expect(
        await plugin.searchGroupsByName('testgroup', false, [
          'cn',
          'description',
          'member',
        ])
      ).to.deep.equal({
        testgroup: {
          dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroup',
          member: [user1],
          description: 'My test group',
        },
      });
      await plugin.modifyGroup('testgroup', {
        replace: { description: 'My modified test group' },
      });
      expect(
        await plugin.searchGroupsByName('testgroup', false, [
          'cn',
          'description',
          'member',
        ])
      ).to.deep.equal({
        testgroup: {
          dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroup',
          member: [user1],
          description: 'My modified test group',
        },
      });
      // Members go through their own API, however the attribute is named
      for (const changes of [
        { add: { MEMBER: [user1] } },
        { replace: { Member: [user1] } },
        { delete: ['MEMBER'] },
      ]) {
        let message = '';
        try {
          await plugin.modifyGroup('testgroup', changes);
        } catch (err) {
          message = String((err as Error).message);
        }
        expect(message, JSON.stringify(changes)).to.match(/Use dedicated API/);
      }
      expect(await plugin.deleteGroup('testgroup')).to.be.true;
    });
  });

  describe('Manipulate member', () => {
    this.afterEach(async () => {
      try {
        await plugin.deleteGroup('testgroupbis');
      } catch {
        // ignore
      }
    });

    it('should add/delete member to group', async () => {
      await plugin.addGroup('testgroup');
      await plugin.addMember('testgroup', user2);
      expect(await plugin.searchGroupsByName('testgroup')).to.deep.equal({
        testgroup: {
          dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroup',
          member: [user2],
        },
      });
      await plugin.deleteMember('testgroup', user2);
      expect(await plugin.searchGroupsByName('testgroup')).to.deep.equal({
        testgroup: {
          dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroup',
          member: [],
        },
      });
    });

    it('should not accept unexisting user as member', async () => {
      await plugin.addGroup('testgroup');
      try {
        await plugin.addMember(
          'testgroup',
          'uid=unexistinguser,' + process.env.DM_LDAP_BASE
        );
        expect.fail('Should not accept unexisting user as member');
      } catch (e) {
        expect((e as Error).message).to.match(/uid=unexistinguser.* not found/);
      }
      expect(await plugin.searchGroupsByName('testgroup')).to.deep.equal({
        testgroup: {
          dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroup',
          member: [],
        },
      });
    });

    it('should remove a member whose DN holds filter characters from all groups', async () => {
      const odd = `uid=odd(1)*,${process.env.DM_LDAP_BASE}`;
      await plugin.ldap.add(odd, {
        objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
        cn: 'Odd User',
        sn: 'User',
        uid: 'odd(1)*',
      });
      try {
        await plugin.addGroup('testgroup', [odd, user1]);
        await plugin.deleteMemberFromAll(odd);
        expect(
          (await plugin.searchGroupsByName('testgroup')).testgroup.member
        ).to.deep.equal([user1]);
      } finally {
        await plugin.ldap.delete(odd).catch(() => undefined);
      }
    });

    it('removes a deleted member from a trashed group too', async () => {
      // A trash under the group base: the search there would leave it out
      const trash = `ou=trash-members,${DM_LDAP_GROUP_BASE}`;
      const trashed = `cn=trashed-group,${trash}`;
      const previous = server.config.trash_base;
      server.config.trash_base = trash;
      await plugin.ldap.add(trash, {
        objectClass: ['top', 'organizationalUnit'],
        ou: 'trash-members',
      });
      await plugin.ldap.add(trashed, {
        objectClass: ['top', 'groupOfNames'],
        cn: 'trashed-group',
        member: [user1, user2],
      });
      try {
        await plugin.deleteMemberFromAll(user2);
        const res = (await plugin.ldap.search(
          { scope: 'base', paged: false, attributes: ['member'] },
          trashed
        )) as SearchResult;
        // Restored, the group would otherwise hand user2's membership to
        // the next entry created with that DN
        expect(res.searchEntries[0].member).to.equal(user1);
      } finally {
        server.config.trash_base = previous;
        await plugin.ldap.delete(trashed).catch(() => undefined);
        await plugin.ldap.delete(trash).catch(() => undefined);
      }
    });

    it('should rename group', async () => {
      await plugin.addGroup('testgroup', [user1]);
      expect(await plugin.searchGroupsByName('testgroup')).to.deep.equal({
        testgroup: {
          dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroup',
          member: [user1],
        },
      });
      await plugin.renameGroup('testgroup', 'testgroupbis');
      expect(await plugin.searchGroupsByName('testgroup')).to.deep.equal({});
      expect(await plugin.searchGroupsByName('testgroupbis')).to.deep.equal({
        testgroupbis: {
          dn: `cn=testgroupbis,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroupbis',
          member: [user1],
        },
      });
    });
  });

  describe('API', () => {
    let request: any;
    before(async () => {
      plugin.api(server.app);
      request = supertest(server.app);
    });

    it('should add/del group via API', async () => {
      let res = await request
        .post('/api/v1/ldap/groups')
        .type('json')
        .send({
          cn: 'testgroup',
          member: [user1],
        });
      expect(res.body).to.deep.equal({ success: true });
      expect(res.status).to.equal(200);
      expect(await plugin.searchGroupsByName('testgroup')).to.deep.equal({
        testgroup: {
          dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroup',
          member: [user1],
        },
      });

      res = await request
        .delete('/api/v1/ldap/groups/testgroup')
        .type('json')
        .send();
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ success: true });
      expect(await plugin.searchGroupsByName('testgroup')).to.deep.equal({});
    });

    it('should answer 409 when the same group is created twice', async () => {
      // The directory refuses the second write. It used to reach the client
      // as a 500, while the flat routes already answered 409.
      const create = () =>
        request
          .post('/api/v1/ldap/groups')
          .type('json')
          .send({
            cn: 'testgroup',
            member: [user1],
          });
      const first = await create();
      expect(first.status).to.equal(200);

      const second = await create();
      expect(second.status).to.equal(409);
      expect(second.body.error).to.match(/already exists/);
      expect(second.body.error).to.contain(
        `cn=testgroup,${DM_LDAP_GROUP_BASE}`
      );
    });

    it('should not return a member list the caller did not ask for', async () => {
      // `member` absent from the answer was wrapped into `[undefined]`, so
      // the listing read `"member":[null]`.
      await plugin.addGroup('testgroup', [user1]);
      const res = await request
        .get('/api/v1/ldap/groups?match=cn=testgroup&attributes=cn')
        .set('Accept', 'application/json');
      expect(res.status).to.equal(200);
      expect(res.body.testgroup).to.not.have.property('member');
      expect(
        await plugin.listGroups({
          filter: '(cn=testgroup)',
          attributes: ['cn'],
        })
      ).to.deep.equal({
        testgroup: {
          dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroup',
        },
      });
    });

    it('should list the groups a subscriber answers, not the ones it was given', async () => {
      // The answer of a chained hook is what the chain threads on: a
      // subscriber filtering the listing by answering a new object must
      // have its answer used.
      await plugin.addGroup('keeper', [user1]);
      await plugin.addGroup('hidden', [user1]);
      const filter: NonNullable<Hooks['_ldapgrouplist']> = list =>
        Object.fromEntries(
          Object.entries(list).filter(([cn]) => cn !== 'hidden')
        );
      server.hookBus.subscribe('_ldapgrouplist', filter);
      try {
        expect(Object.keys(await plugin.listGroups())).to.include('keeper');
        expect(Object.keys(await plugin.listGroups())).to.not.include('hidden');
      } finally {
        server.hookBus.unsubscribe('_ldapgrouplist', filter);
      }
    });

    it('should read back no member at all for a group holding only the placeholder', async () => {
      await plugin.addGroup('testgroup');
      // Stored as the directory may hold it, not as the configuration spells
      // it: it is still the placeholder, so the group is empty.
      await plugin.ldap.modify(`cn=testgroup,${DM_LDAP_GROUP_BASE}`, {
        replace: {
          member: [(server.config.group_dummy_user as string).toUpperCase()],
        },
      });
      const res = await request
        .get('/api/v1/ldap/groups/testgroup')
        .set('Accept', 'application/json');
      expect(res.status).to.equal(200);
      expect(res.body.member).to.deep.equal([]);
      expect(
        (await plugin.listGroups()).testgroup.member as string[]
      ).to.deep.equal([]);
    });

    it('should refuse to delete the placeholder however it is spelled', async () => {
      // Spelled as a client may send it, or as the configuration may hold
      // it: the DNs are the same, so the refusal must be the same — and it
      // is a client mistake, which is a 400, not a 500.
      await plugin.addGroup('testgroup');
      const spelled = (server.config.group_dummy_user as string)
        .replace('=', ' = ')
        .toUpperCase();
      const res = await request
        .delete(
          `/api/v1/ldap/groups/testgroup/members/${encodeURIComponent(spelled)}`
        )
        .type('json')
        .send();
      expect(res.status).to.equal(400);
      expect(res.body.error).to.match(/dummy member/);
      expect(
        (await plugin.searchGroupsByName('testgroup')).testgroup.member
      ).to.deep.equal([]);
    });

    it('should hide the placeholder member when a group is read', async () => {
      // The placeholder is spelled differently from the configured DN, as a
      // directory may hold it: a text comparison would let it through.
      const configured = server.config.group_dummy_user as string;
      const spelled = configured.toUpperCase().replace(',', ', ');
      await plugin.addGroup('testgroup', [user1]);
      await plugin.ldap.modify(`cn=testgroup,${DM_LDAP_GROUP_BASE}`, {
        replace: { member: [spelled, user1] },
      });

      const res = await request
        .get('/api/v1/ldap/groups/testgroup')
        .set('Accept', 'application/json');
      expect(res.status).to.equal(200);
      expect(res.body.member).to.deep.equal([user1]);
      expect(
        (await plugin.listGroups()).testgroup.member as string[]
      ).to.deep.equal([user1]);
      expect(plugin.isDummyMember(spelled)).to.equal(true);
      expect(plugin.isDummyMember(user1)).to.equal(false);
    });

    it('should add/del member via API', async () => {
      await plugin.addGroup('testgroup');
      let res = await request
        .post('/api/v1/ldap/groups/testgroup/members')
        .type('json')
        .send({
          member: user2,
        });
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ success: true });
      expect(await plugin.searchGroupsByName('testgroup')).to.deep.equal({
        testgroup: {
          dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroup',
          member: [user2],
        },
      });

      res = await request
        .delete(`/api/v1/ldap/groups/testgroup/members/${user2}`)
        .type('json')
        .send();
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ success: true });
      expect(await plugin.searchGroupsByName('testgroup')).to.deep.equal({
        testgroup: {
          dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
          cn: 'testgroup',
          member: [],
        },
      });
    });

    describe('the last member of a group', () => {
      const groupDn = `cn=testgroup,${DM_LDAP_GROUP_BASE}`;
      const storedMembers = async (): Promise<unknown> =>
        (
          (await plugin.ldap.search(
            { paged: false, scope: 'base', attributes: ['member'] },
            groupDn
          )) as SearchResult
        ).searchEntries[0].member;

      beforeEach(async () => {
        // Written straight to the directory: a group created through the
        // plugin always holds the placeholder, so its last real member can
        // go without emptying it. Here user2 is the only member, the one
        // groupOfNames requires.
        await plugin.ldap.add(groupDn, {
          objectClass: ['top', 'groupOfNames'],
          cn: 'testgroup',
          member: user2,
        });
      });

      it('should leave the placeholder in its place', async () => {
        const res = await request
          .delete(`/api/v1/ldap/groups/testgroup/members/${user2}`)
          .type('json')
          .send();
        expect(res.status).to.equal(200);
        expect(res.body).to.deep.equal({ success: true });
        expect(plugin.isDummyMember(String(await storedMembers()))).to.equal(
          true
        );
        expect(
          (await plugin.searchGroupsByName('testgroup')).testgroup.member
        ).to.deep.equal([]);
      });

      it('should answer 409 when no placeholder is configured', async () => {
        const placeholder = server.config.group_dummy_user;
        server.config.group_dummy_user = '';
        try {
          const res = await request
            .delete(`/api/v1/ldap/groups/testgroup/members/${user2}`)
            .type('json')
            .send();
          expect(res.status).to.equal(409);
          expect(res.body.error).to.match(/at least one member/);
        } finally {
          server.config.group_dummy_user = placeholder;
        }
        expect(await storedMembers()).to.equal(user2);
      });
    });

    it('should answer 400 naming a member that does not exist', async () => {
      await plugin.addGroup('testgroup');
      const ghost = `uid=nobody,${process.env.DM_LDAP_BASE}`;
      let res = await request
        .post('/api/v1/ldap/groups/testgroup/members')
        .type('json')
        .send({ member: [user2, ghost] });
      expect(res.status).to.equal(400);
      expect(res.body.error).to.equal(`Member ${ghost} not found`);
      expect(
        (await plugin.searchGroupsByName('testgroup')).testgroup.member
      ).to.deep.equal([]);

      res = await request
        .post('/api/v1/ldap/groups')
        .type('json')
        .send({ cn: 'testgroupghost', member: [ghost] });
      expect(res.status).to.equal(400);
      expect(res.body.error).to.equal(`Member ${ghost} not found`);

      res = await request
        .post('/api/v1/ldap/groups/testgroup/members')
        .type('json')
        .send({ member: 'nobody' });
      expect(res.status).to.equal(400);
      expect(res.body.error).to.equal('Member nobody is not a valid DN');
    });

    it('should list via API', async () => {
      let res = await request
        .post('/api/v1/ldap/groups')
        .type('json')
        .send({
          cn: 'testgroup',
          member: [user1],
        });
      expect(res.body).to.deep.equal({ success: true });
      expect(res.status).to.equal(200);
      res = await request
        .get('/api/v1/ldap/groups?match=cn=*estgrou*&attributes=cn,member')
        .set('Accept', 'application/json');
      expect(res.status).to.equal(200);
      expect(res.body).to.have.property('testgroup');
      expect(res.body.testgroup).to.deep.equal({
        dn: `cn=testgroup,${DM_LDAP_GROUP_BASE}`,
        cn: 'testgroup',
        member: [user1],
      });
    });
  });

  describe('moveGroup', function () {
    const org1Dn = `ou=testorg1,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
    const org2Dn = `ou=testorg2,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
    const groupDn = `cn=testgroup,${DM_LDAP_GROUP_BASE}`;

    beforeEach(async () => {
      // Create test organizations
      await plugin.ldap.add(org1Dn, {
        objectClass: ['organizationalUnit', 'twakeDepartment', 'top'],
        ou: 'testorg1',
        twakeDepartmentPath: 'Test Org 1',
      });
      await plugin.ldap.add(org2Dn, {
        objectClass: ['organizationalUnit', 'twakeDepartment', 'top'],
        ou: 'testorg2',
        twakeDepartmentPath: 'Test Org 2',
      });

      // Create test group with department link
      await plugin.ldap.add(groupDn, {
        objectClass: ['groupOfNames', 'twakeStaticGroup', 'top'],
        cn: 'testgroup',
        member: [`cn=fakeuser`],
        twakeDepartmentLink: org1Dn,
        twakeDepartmentPath: 'Test Org 1',
      });
    });

    afterEach(async () => {
      try {
        await plugin.ldap.delete(groupDn);
      } catch {
        // ignore
      }
      try {
        await plugin.ldap.delete(org1Dn);
      } catch {
        // ignore
      }
      try {
        await plugin.ldap.delete(org2Dn);
      } catch {
        // ignore
      }
    });

    it('should move group to different organization', async () => {
      const result = await plugin.moveGroup('testgroup', org2Dn);
      expect(result).to.have.property('success', true);

      // Verify group was moved
      const group = (await plugin.ldap.search(
        { paged: false, scope: 'base' },
        groupDn
      )) as SearchResult;
      expect(group.searchEntries[0].twakeDepartmentLink).to.equal(org2Dn);
      expect(group.searchEntries[0].twakeDepartmentPath).to.equal('Test Org 2');
    });

    it('should reject move to same location', async () => {
      try {
        await plugin.moveGroup('testgroup', org1Dn);
        expect.fail('Should have thrown error');
      } catch (e) {
        expect((e as Error).message).to.match(
          /already in the target organization/
        );
        expect((e as { statusCode?: number }).statusCode).to.equal(400);
      }
    });

    it('should reject move of group without department link', async () => {
      // Create group without department link
      const noDeptGroupDn = `cn=nodeptgroup,${DM_LDAP_GROUP_BASE}`;
      await plugin.ldap.add(noDeptGroupDn, {
        objectClass: ['groupOfNames', 'top'],
        cn: 'nodeptgroup',
        member: [`cn=fakeuser`],
      });

      try {
        await plugin.moveGroup('nodeptgroup', org2Dn);
        expect.fail('Should have thrown error');
      } catch (e) {
        expect((e as Error).message).to.match(
          /does not have twakeDepartmentLink attribute/
        );
        expect((e as { statusCode?: number }).statusCode).to.equal(400);
      } finally {
        await plugin.ldap.delete(noDeptGroupDn);
      }
    });

    it('should reject move to non-existent organization', async () => {
      const fakeOrgDn = `ou=nonexistent,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
      try {
        await plugin.moveGroup('testgroup', fakeOrgDn);
        expect.fail('Should have thrown error');
      } catch (e) {
        expect((e as Error).message).to.match(/not found/);
        expect((e as { statusCode?: number }).statusCode).to.equal(404);
      }
    });

    it('should answer 404 to the move of a group that does not exist', async () => {
      try {
        await plugin.moveGroup('nosuchgroup', org2Dn);
        expect.fail('Should have thrown error');
      } catch (e) {
        expect((e as { statusCode?: number }).statusCode).to.equal(404);
      }
    });

    it('should answer 400 to members changed through a modify', async () => {
      for (const changes of [
        { replace: { member: ['cn=x'] } },
        { add: { member: ['cn=x'] } },
        { delete: { member: ['cn=x'] } },
        { delete: ['member'] },
      ]) {
        try {
          await plugin.modifyGroup(groupDn, changes);
          expect.fail('Should have thrown error');
        } catch (e) {
          expect(
            (e as { statusCode?: number }).statusCode,
            JSON.stringify(changes)
          ).to.equal(400);
        }
      }
    });

    it('should move group via API', async () => {
      const request = supertest(server.app);
      plugin.api(server.app);

      const res = await request
        .post('/api/v1/ldap/groups/testgroup/move')
        .type('json')
        .send({
          targetOrgDn: org2Dn,
        });

      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ success: true });

      // Verify group was moved
      const group = (await plugin.ldap.search(
        { paged: false, scope: 'base' },
        groupDn
      )) as SearchResult;
      expect(group.searchEntries[0].twakeDepartmentLink).to.equal(org2Dn);
      expect(group.searchEntries[0].twakeDepartmentPath).to.equal('Test Org 2');
    });

    it('should work with DN parameter', async () => {
      const result = await plugin.moveGroup(groupDn, org2Dn);
      expect(result).to.have.property('success', true);

      // Verify group was moved
      const group = (await plugin.ldap.search(
        { paged: false, scope: 'base' },
        groupDn
      )) as SearchResult;
      expect(group.searchEntries[0].twakeDepartmentLink).to.equal(org2Dn);
      expect(group.searchEntries[0].twakeDepartmentPath).to.equal('Test Org 2');
    });
  });

  describe('deleted members', () => {
    let dm: DM;
    const leaver = `uid=groups-leaver,${process.env.DM_LDAP_BASE}`;
    const members = async (): Promise<string[]> =>
      (await plugin.searchGroupsByName('testgroup')).testgroup
        .member as string[];

    before(async () => {
      dm = new DM();
      await dm.ready;
      await dm.registerPlugin('core/ldap/groups', new LdapGroups(dm));
    });

    beforeEach(async () => {
      await dm.ldap.add(leaver, {
        objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
        cn: 'Leaver',
        sn: 'Leaver',
        uid: 'groups-leaver',
      });
      await plugin.addGroup('testgroup', [leaver, user1]);
    });

    afterEach(async () => {
      await dm.ldap.delete(leaver).catch(() => undefined);
    });

    it('leaves the groups once the delete has landed', async () => {
      await dm.ldap.delete(leaver);
      await waitFor(async () => (await members()).length === 1, {
        what: 'the leaver to leave its groups',
      });
      expect(await members()).to.deep.equal([user1]);
    });

    it('leaves the placeholder in a group it was the last member of', async () => {
      const solo = `cn=groups-solo,${DM_LDAP_GROUP_BASE}`;
      // Written straight to the directory, so without the placeholder a
      // group created through the plugin would hold.
      await dm.ldap.add(solo, {
        objectClass: ['top', 'groupOfNames'],
        cn: 'groups-solo',
        member: leaver,
      });
      try {
        await dm.ldap.delete(leaver);
        const solos = async (): Promise<unknown> =>
          (
            (await dm.ldap.search(
              { paged: false, scope: 'base', attributes: ['member'] },
              solo
            )) as SearchResult
          ).searchEntries[0].member;
        await waitFor(
          async () => (await solos()) === dm.config.group_dummy_user,
          { what: 'the placeholder to replace the last member' }
        );
      } finally {
        await dm.ldap.delete(solo).catch(() => undefined);
      }
    });

    it('stays in its groups when another plugin keeps the entry', async () => {
      const keep: NonNullable<Hooks['ldapdeleterequest']> = async ([
        dn,
        req,
      ]) => [(Array.isArray(dn) ? dn : [dn]).filter(d => d !== leaver), req];
      dm.hookBus.subscribe('ldapdeleterequest', keep);
      try {
        await dm.ldap.delete(leaver);
      } finally {
        dm.hookBus.unsubscribe('ldapdeleterequest', keep);
      }
      expect(await members()).to.deep.equal([leaver, user1]);
    });
  });

  describe('change context', () => {
    let dm: DM;
    let request: ReturnType<typeof supertest>;
    const groupDn = `cn=ctxgroup,${DM_LDAP_GROUP_BASE}`;
    const actor = 'rest-writer';

    before(async () => {
      dm = new DM();
      await dm.ready;
      // Auth first, so the dispatcher it mounts precedes the group routes.
      await dm.registerPlugin('testAuth', new TestAuthPlugin(dm));
      await dm.registerPlugin('core/ldap/groups', new LdapGroups(dm));
      request = supertest(dm.app);
    });

    after(async () => {
      await dm.ldap.delete(groupDn).catch(() => undefined);
    });

    it('a group write through REST says who made it, and through which door', async () => {
      // What a plugin watching the directory reads: the second argument of
      // every `ldap*done` hook. The REST route used to call the write
      // without the request it held, and the context came out empty.
      const seen: ChangeContext[] = [];
      const listener = (
        _dn: string,
        _entry: unknown,
        context?: ChangeContext
      ): void => {
        seen.push(context ?? {});
      };
      dm.hookBus.subscribe('ldapadddone', listener);
      try {
        await request
          .post('/api/v1/ldap/groups')
          .set('x-test-user', actor)
          .type('json')
          .send({ cn: 'ctxgroup', member: [user1] })
          .expect(200);
        await waitFor(() => seen.length > 0, {
          what: 'the add-done hook to carry a context',
        });
        expect(seen[0]).to.include({ actor, source: 'rest' });
        expect(seen[0].requestId).to.be.a('string');
      } finally {
        dm.hookBus.unsubscribe('ldapadddone', listener);
      }
    });
  });
});
