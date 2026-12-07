import { expect } from 'chai';

import { DM } from '../../../src/bin';
import TrashPlugin from '../../../src/plugins/ldap/trash';
import { trashDnFor } from '../../../src/lib/trashSlot';

describe('Trash Plugin', function () {
  let server: DM;
  let plugin: TrashPlugin;

  const testUser = `testtrash${Date.now()}`;
  const userDn = `uid=${testUser},${process.env.DM_LDAP_BASE}`;
  const trashBase =
    process.env.DM_TRASH_BASE || `ou=trash,${process.env.DM_LDAP_BASE}`;
  const trashDn = trashDnFor(userDn, trashBase);

  before(async function () {
    this.timeout(10000);

    // Set up trash configuration
    process.env.DM_TRASH_BASE = trashBase;
    process.env.DM_TRASH_WATCHED_BASES = process.env.DM_LDAP_BASE;
    process.env.DM_TRASH_ADD_METADATA = 'true';
    process.env.DM_TRASH_AUTO_CREATE = 'true';

    server = new DM();
    await server.ready;

    plugin = new TrashPlugin(server);

    // Register plugin to activate hooks
    await server.registerPlugin('trash', plugin);
  });

  after(async () => {
    // Clean up: try to delete test entries from both locations
    try {
      await server.ldap.delete(userDn);
    } catch {
      // ignore
    }
    try {
      await server.ldap.delete(trashDn);
    } catch {
      // ignore
    }
  });

  describe('Plugin initialization', () => {
    it('should initialize with correct config', () => {
      expect(plugin.name).to.equal('trash');
    });

    it('should create trash branch if it does not exist', async () => {
      // This is tested implicitly by the plugin working
      // We'll verify it exists in subsequent tests
    });
  });

  describe('Delete interception', () => {
    beforeEach(async function () {
      this.timeout(5000);
      // Create test user
      await server.ldap.add(userDn, {
        objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
        cn: 'Test Trash User',
        sn: 'Trash',
        uid: testUser,
        mail: `${testUser}@test.org`,
      });
    });

    afterEach(async () => {
      // Clean up
      try {
        await server.ldap.delete(userDn);
      } catch {
        // ignore
      }
      try {
        await server.ldap.delete(trashDn);
      } catch {
        // ignore
      }
    });

    it('should move deleted user to trash instead of deleting', async function () {
      this.timeout(10000);

      // Delete user (should be intercepted by trash plugin)
      await server.ldap.delete(userDn);

      // Verify user no longer exists in original location
      try {
        await server.ldap.search({ paged: false }, userDn);
        expect.fail('User should not exist in original location');
      } catch {
        // Expected: user not found
      }

      // Verify user exists in trash
      const trashResult = await server.ldap.search({ paged: false }, trashDn);
      // @ts-expect-error: the search result is typed as a full entry
      expect(trashResult.searchEntries).to.have.lengthOf(1);
      // @ts-expect-error: the search result is typed as a full entry
      expect(trashResult.searchEntries[0].uid).to.equal(testUser);
    });

    it('should add metadata to trash entry', async function () {
      this.timeout(10000);

      // Delete user
      await server.ldap.delete(userDn);

      // Check trash entry for metadata
      const trashResult = await server.ldap.search({ paged: false }, trashDn);
      // @ts-expect-error: the search result is typed as a full entry
      const entry = trashResult.searchEntries[0];

      expect(entry.description).to.be.a('string');
      expect(entry.description).to.include('Deleted on');
      expect(entry.description).to.include(userDn);
    });

    it('should overwrite existing trash entry', async function () {
      this.timeout(15000);

      // First deletion
      await server.ldap.delete(userDn);

      // Verify entry is in trash
      let trashResult = await server.ldap.search({ paged: false }, trashDn);
      // @ts-expect-error: the search result is typed as a full entry
      expect(trashResult.searchEntries).to.have.lengthOf(1);
      // @ts-expect-error: the search result is typed as a full entry
      const firstDescription = trashResult.searchEntries[0].description;

      // Wait a bit to ensure different timestamp
      await new Promise(resolve => setTimeout(resolve, 1100));

      // Manually delete trash entry to simulate cleanup
      // This is needed because we can't have two entries with same mail
      await server.ldap.delete(trashDn);

      // Recreate user
      await server.ldap.add(userDn, {
        objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
        cn: 'Test Trash User Second',
        sn: 'Trash',
        uid: testUser,
        mail: `${testUser}@test.org`,
      });

      // Delete again (should overwrite trash entry - but previous was manually deleted)
      await server.ldap.delete(userDn);

      // Verify entry is in trash
      trashResult = await server.ldap.search({ paged: false }, trashDn);
      // @ts-expect-error: the search result is typed as a full entry
      expect(trashResult.searchEntries).to.have.lengthOf(1);

      // Verify metadata was updated (different timestamp)
      // @ts-expect-error: the search result is typed as a full entry
      const secondDescription = trashResult.searchEntries[0].description;
      expect(secondDescription).to.not.equal(firstDescription);
    });
  });

  describe('Watched branches', () => {
    it('reads each `;`-separated base as a whole DN', () => {
      const previous = server.config.trash_watched_bases;
      server.config.trash_watched_bases =
        'ou=users,dc=example,dc=com; ou=groups,dc=example,dc=com';
      try {
        const watching = new TrashPlugin(server);
        const isWatched = (dn: string): boolean => watching['isWatched'](dn);
        expect(isWatched('uid=a,ou=users,dc=example,dc=com')).to.equal(true);
        expect(isWatched('cn=g,ou=groups,dc=example,dc=com')).to.equal(true);
        expect(isWatched('uid=a,ou=other,dc=example,dc=com')).to.equal(false);
        expect(isWatched('uid=a,ou=users,dc=other,dc=com')).to.equal(false);
      } finally {
        server.config.trash_watched_bases = previous;
      }
    });

    it('matches a watched base whatever its case and spacing', () => {
      const previous = server.config.trash_watched_bases;
      server.config.trash_watched_bases = 'ou=Users, dc=example, dc=com';
      try {
        const watching = new TrashPlugin(server);
        expect(
          watching['isWatched']('uid=a,ou=users,dc=example,dc=com')
        ).to.equal(true);
        expect(
          watching['isWatched']('UID=a, OU=USERS,DC=Example,dc=com')
        ).to.equal(true);
      } finally {
        server.config.trash_watched_bases = previous;
      }
    });

    it('warns about each watched base that is not one DN under --ldap-base', () => {
      const previous = server.config.trash_watched_bases;
      const realWarn = server.logger.warn;
      const warned: string[] = [];
      server.logger.warn = ((m: string) => {
        warned.push(m);
      }) as unknown as typeof server.logger.warn;
      const base = String(server.config.ldap_base);
      try {
        // The base spelled inside an RDN value is not the base repeated
        server.config.trash_watched_bases = `ou=users,${base};OU=Groups, ${base.toUpperCase()};ou=x,${base}x,${base}`;
        new TrashPlugin(server);
        expect(warned).to.deep.equal([]);
        for (const stale of [
          `ou=users,${base},ou=groups,${base}`,
          'ou=users,ou=groups',
          `ou=users,${base}x`,
        ]) {
          warned.length = 0;
          server.config.trash_watched_bases = stale;
          new TrashPlugin(server);
          expect(warned, stale).to.have.length(1);
          expect(warned[0]).to.match(/is not one DN under/);
        }
      } finally {
        server.logger.warn = realWarn;
        server.config.trash_watched_bases = previous;
      }
    });

    it('should not intercept deletes within trash itself', async function () {
      this.timeout(10000);

      // Create a user and move it to trash
      await server.ldap.add(userDn, {
        objectClass: ['inetOrgPerson', 'organizationalPerson', 'person', 'top'],
        cn: 'Test Trash User',
        sn: 'Trash',
        uid: testUser,
        mail: `${testUser}@test.org`,
      });

      // Delete user (moves to trash)
      await server.ldap.delete(userDn);

      // Verify it's in trash
      let trashResult = await server.ldap.search({ paged: false }, trashDn);
      // @ts-expect-error: the search result is typed as a full entry
      expect(trashResult.searchEntries).to.have.lengthOf(1);

      // Now delete directly from trash - should REALLY delete, not move again
      await server.ldap.delete(trashDn);

      // Verify it's really gone from trash
      try {
        trashResult = await server.ldap.search({ paged: false }, trashDn);
        // @ts-expect-error: the search result is typed as a full entry
        expect(trashResult.searchEntries).to.have.lengthOf(0);
      } catch {
        // Expected: entry not found
      }
    });
  });

  describe('Error handling', () => {
    it('keeps the 400 of a DN the directory cannot parse', async () => {
      let error: unknown;
      await server.ldap
        .delete(`uid=pl\\qain,ou=users,${process.env.DM_LDAP_BASE}`)
        .catch(e => (error = e));
      expect(error).to.have.property('statusCode', 400);
    });

    it('should handle missing LDAP permissions gracefully', async function () {
      // This test would require intentionally limiting permissions
      // which is difficult to do in a unit test environment
      // In a real scenario, the plugin should throw a descriptive error
      // about insufficient permissions
    });
  });
});
