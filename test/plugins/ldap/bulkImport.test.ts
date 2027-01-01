import fs from 'fs';
import path from 'path';

import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import AuthToken from '../../../src/plugins/auth/token';
import LdapBulkImport from '../../../src/plugins/ldap/bulkImport';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import {
  skipIfMissingEnvVars,
  LDAP_ENV_VARS_WITH_ORG,
} from '../../helpers/env';
import { setDebug } from '../../../src/lib/expressFormatedResponses';

describe('LDAP Bulk Import Plugin', function () {
  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS_WITH_ORG]);
  });

  let server: DM;
  let plugin: LdapBulkImport;
  let request: any;

  const getTestOrg1Dn = () =>
    `ou=TestOrg1,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
  const getTestOrg2Dn = () =>
    `ou=TestOrg2,${process.env.DM_LDAP_TOP_ORGANIZATION}`;

  before(async function () {
    this.timeout(10000);

    // Create test schema
    const testSchemaPath = path.join(
      __dirname,
      '../../fixtures/bulk-import-schema.json'
    );
    const testSchema = {
      base: process.env.DM_LDAP_BASE,
      mainAttribute: 'uid',
      properties: {
        objectClass: {
          type: 'array',
          fixed: true,
          default: ['top', 'twakeAccount', 'twakeWhitePages'],
        },
        uid: {
          type: 'string',
          required: true,
        },
        cn: {
          type: 'string',
          required: true,
        },
        sn: {
          type: 'string',
          required: true,
        },
        givenName: {
          type: 'string',
        },
        mail: {
          type: 'string',
        },
        userPassword: {
          type: 'string',
        },
        twakeDepartmentLink: {
          type: 'string',
          role: ['organizationLink'],
        },
        twakeDepartmentPath: {
          type: 'string',
          role: ['organizationPath'],
        },
      },
    };

    // Ensure fixtures directory exists
    const fixturesDir = path.join(__dirname, '../../fixtures');
    if (!fs.existsSync(fixturesDir)) {
      fs.mkdirSync(fixturesDir, { recursive: true });
    }
    fs.writeFileSync(testSchemaPath, JSON.stringify(testSchema, null, 2));

    // Set config
    // The shipped schema is the entity format the documentation points at
    process.env.DM_BULK_IMPORT_SCHEMAS = `testusers:${testSchemaPath},shipped:./static/schemas/twake/users.json`;
    process.env.DM_BULK_IMPORT_MAX_FILE_SIZE = '1048576'; // 1MB
    process.env.DM_BULK_IMPORT_BATCH_SIZE = '50';

    // Initialize server
    server = new DM();
    plugin = new LdapBulkImport(server);
    await server.registerPlugin('bulkImport', plugin);

    // Setup API
    plugin.api(server.app);

    request = supertest(server.app);

    // Create test organizations
    await server.ldap.add(getTestOrg1Dn(), {
      objectClass: ['organizationalUnit', 'twakeDepartment', 'top'],
      ou: 'TestOrg1',
      twakeDepartmentPath: 'TestOrg1',
    });
    await server.ldap.add(getTestOrg2Dn(), {
      objectClass: ['organizationalUnit', 'twakeDepartment', 'top'],
      ou: 'TestOrg2',
      twakeDepartmentPath: 'TestOrg2',
    });
  });

  after(async function () {
    // Clean up test organizations
    try {
      await server.ldap.delete(getTestOrg1Dn());
    } catch {
      // ignore
    }
    try {
      await server.ldap.delete(getTestOrg2Dn());
    } catch {
      // ignore
    }

    // Clean up test schema
    const testSchemaPath = path.join(
      __dirname,
      '../../fixtures/bulk-import-schema.json'
    );
    if (fs.existsSync(testSchemaPath)) {
      fs.unlinkSync(testSchemaPath);
    }
  });

  afterEach(async function () {
    // Clean up test users
    const testUsers = ['bulkuser1', 'bulkuser2', 'bulkuser3', 'invaliduser'];
    for (const uid of testUsers) {
      try {
        await server.ldap.delete(`uid=${uid},${process.env.DM_LDAP_BASE}`);
      } catch {
        // ignore
      }
    }
    await server.ldap
      .delete(`uid=rules.import,ou=users,${process.env.DM_LDAP_BASE}`)
      .catch(() => undefined);
  });

  describe('Template Generation', () => {
    it('should generate CSV template with editable attributes', async () => {
      const res = await request
        .get('/api/v1/ldap/bulk-import/testusers/template.csv')
        .set('Accept', 'text/csv');

      expect(res.status).to.equal(200);
      expect(res.headers['content-type']).to.include('text/csv');
      expect(res.headers['content-disposition']).to.include(
        'testusers-template.csv'
      );

      const headers = res.text.trim().split(',');
      expect(headers).to.include('uid');
      expect(headers).to.include('cn');
      expect(headers).to.include('sn');
      expect(headers).to.include('givenName');
      expect(headers).to.include('mail');
      expect(headers).to.include('organizationDn');

      // Should NOT include fixed attributes
      expect(headers).to.not.include('objectClass');

      // Should NOT include organizationLink/organizationPath (calculated)
      expect(headers).to.not.include('twakeDepartmentLink');
      expect(headers).to.not.include('twakeDepartmentPath');
    });
  });

  describe('Bulk Import', () => {
    it('rejects an upload with too many text fields before parsing them', async function () {
      // multer caps the fields and parts so a caller cannot buffer an
      // unbounded body in memory (GHSA-3gm6-h6rg-w6qx, GHSA-g42p-84vw-x8rc).
      const csvContent = 'uid,cn,sn,givenName,mail\n';
      let req = request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv');
      for (let i = 0; i < 20; i++) req = req.field(`pad${i}`, 'x');
      const res = await req;
      expect(res.status).to.equal(400);
    });

    it('rejects a text field whose value is over the size limit with 400', async function () {
      const csvContent = 'uid,cn,sn,givenName,mail\n';
      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv')
        .field('dryRun', 'x'.repeat(2048));
      expect(res.status).to.equal(400);
    });

    it('rejects a file over the size limit with 413', async function () {
      // DM_BULK_IMPORT_MAX_FILE_SIZE is 1 MiB in this suite.
      const oversized = Buffer.alloc(1048576 + 1, 0x61);
      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', oversized, 'big.csv');
      expect(res.status).to.equal(413);
    });

    it('should import users from valid CSV file', async function () {
      this.timeout(10000);

      const csvContent = [
        'uid,cn,sn,givenName,mail,userPassword,organizationDn',
        `bulkuser1,Bulk User 1,User1,Bulk,bulkuser1@test.org,Passw0rd!123,"${getTestOrg1Dn()}"`,
        `bulkuser2,Bulk User 2,User2,Bulk,bulkuser2@test.org,Passw0rd!456,"${getTestOrg2Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv')
        .field('dryRun', 'false')
        .field('continueOnError', 'true');

      expect(res.status).to.equal(200);
      expect(res.body).to.have.property('success', true);
      expect(res.body).to.have.property('total', 2);
      expect(res.body).to.have.property('created', 2);
      expect(res.body).to.have.property('failed', 0);

      // Verify users were created
      const user1 = await server.ldap.search(
        { paged: false, scope: 'base' },
        `uid=bulkuser1,${process.env.DM_LDAP_BASE}`
      );
      expect((user1 as any).searchEntries[0].uid).to.equal('bulkuser1');
      expect((user1 as any).searchEntries[0].twakeDepartmentLink).to.equal(
        getTestOrg1Dn()
      );
      expect((user1 as any).searchEntries[0].twakeDepartmentPath).to.equal(
        'TestOrg1'
      );
    });

    it('should import into the branch the entity schema declares', async function () {
      this.timeout(10000);

      // What the documentation configures: the entity format names both the
      // branch the rows land in and the attribute that names them.
      const csvContent = [
        'uid,employeeNumber,sn,givenName,displayName,mail,organizationDn',
        `rules.import,RULES001,Import,Rule,Rule Import,rules.import@example.com,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/shipped')
        .attach('file', Buffer.from(csvContent), 'test.csv')
        .field('dryRun', 'false');

      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body).to.include({ total: 1, created: 1, failed: 0 });

      const created = await server.ldap.search(
        { paged: false, scope: 'base' },
        `uid=rules.import,ou=users,${process.env.DM_LDAP_BASE}`
      );
      const entry = (created as { searchEntries: Record<string, unknown>[] })
        .searchEntries[0];
      expect(entry.uid).to.equal('rules.import');
      expect(entry.twakeDepartmentLink).to.equal(getTestOrg1Dn());

      const atRoot = await server.ldap
        .search(
          { paged: false, scope: 'base' },
          `cn=rules.import,${process.env.DM_LDAP_BASE}`
        )
        .catch(() => ({ searchEntries: [] }));
      expect(
        (atRoot as { searchEntries: unknown[] }).searchEntries,
        'a row written at the directory root'
      ).to.be.empty;
    });

    it('refuses a column the strict schema does not declare', async function () {
      this.timeout(10000);

      // `twakeCozyDomain` is not in `static/schemas/twake/users.json`: on the
      // API path the strict schema refuses it, and the Drive plugin would
      // otherwise administer the instance it names with its admin token.
      const csvContent = [
        'uid,employeeNumber,sn,givenName,displayName,mail,twakeCozyDomain,organizationDn',
        `rules.import,RULES001,Import,Rule,Rule Import,rules.import@example.com,victim.drive.example.com,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/shipped')
        .attach('file', Buffer.from(csvContent), 'test.csv')
        .field('dryRun', 'false');

      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body).to.include({ total: 1, created: 0, failed: 1 });
      expect(res.body.errors[0].error).to.match(
        /Unknown attribute "twakeCozyDomain"/
      );

      const created = await server.ldap
        .search(
          { paged: false, scope: 'base' },
          `uid=rules.import,ou=users,${process.env.DM_LDAP_BASE}`
        )
        .catch(() => ({ searchEntries: [] }));
      expect(
        (created as { searchEntries: unknown[] }).searchEntries,
        'a row the schema refused'
      ).to.be.empty;
    });

    it('refuses a column the server computes', async function () {
      this.timeout(10000);

      const csvContent = [
        'uid,employeeNumber,sn,givenName,displayName,mail,twakeDepartmentPath,organizationDn',
        `rules.import,RULES001,Import,Rule,Rule Import,rules.import@example.com,elsewhere,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/shipped')
        .attach('file', Buffer.from(csvContent), 'test.csv');

      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body).to.include({ created: 0, failed: 1 });
      expect(res.body.errors[0].error).to.match(
        /"twakeDepartmentPath" is computed by the server/
      );

      const created = await server.ldap
        .search(
          { paged: false, scope: 'base' },
          `uid=rules.import,ou=users,${process.env.DM_LDAP_BASE}`
        )
        .catch(() => ({ searchEntries: [] }));
      expect(
        (created as { searchEntries: unknown[] }).searchEntries,
        'a row the schema refused'
      ).to.be.empty;
    });

    it('imports an account in the state its row names, among the declared ones', async function () {
      this.timeout(10000);
      const base = process.env.DM_LDAP_BASE as string;
      const disabled = `cn=disabled,ou=twakeAccountStatus,ou=nomenclature,${base}`;

      const template = await request.get(
        '/api/v1/ldap/bulk-import/shipped/template.csv'
      );
      expect(template.text.trim().split(',')).to.include('twakeAccountStatus');

      const refused = await request
        .post('/api/v1/ldap/bulk-import/shipped')
        .attach(
          'file',
          Buffer.from(
            [
              'uid,employeeNumber,sn,givenName,displayName,mail,twakeAccountStatus,organizationDn',
              `rules.import,RULES001,Import,Rule,Rule Import,rules.import@example.com,"cn=other,${base}","${getTestOrg1Dn()}"`,
            ].join('\n')
          ),
          'test.csv'
        );
      expect(refused.status, JSON.stringify(refused.body)).to.equal(200);
      expect(refused.body).to.include({ created: 0, failed: 1 });
      expect(refused.body.errors[0].error).to.match(
        /"twakeAccountStatus" takes at creation one of the states/
      );
      expect(refused.body.errors[0]).to.include({
        code: 'invalidState',
        attribute: 'twakeAccountStatus',
        value: `cn=other,${base}`,
      });

      const res = await request
        .post('/api/v1/ldap/bulk-import/shipped')
        .attach(
          'file',
          Buffer.from(
            [
              'uid,employeeNumber,sn,givenName,displayName,mail,twakeAccountStatus,organizationDn',
              `rules.import,RULES001,Import,Rule,Rule Import,rules.import@example.com,"${disabled.toUpperCase()}","${getTestOrg1Dn()}"`,
            ].join('\n')
          ),
          'test.csv'
        )
        .field('dryRun', 'false');
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body).to.include({ created: 1, failed: 0 });
      const created = (await server.ldap.search(
        { paged: false, scope: 'base', attributes: ['twakeAccountStatus'] },
        `uid=rules.import,ou=users,${base}`
      )) as { searchEntries: Record<string, unknown>[] };
      expect(created.searchEntries[0].twakeAccountStatus).to.equal(disabled);

      // An existing account's state is not a row's to change: /status is
      const update = (status: string): ReturnType<typeof request.post> =>
        request
          .post('/api/v1/ldap/bulk-import/shipped')
          .attach(
            'file',
            Buffer.from(
              [
                'uid,employeeNumber,sn,givenName,displayName,mail,twakeAccountStatus,organizationDn',
                `rules.import,RULES001,Import,Rule,Rule Updated,rules.import@example.com,${status},"${getTestOrg1Dn()}"`,
              ].join('\n')
            ),
            'test.csv'
          )
          .field('dryRun', 'false')
          .field('updateExisting', 'true');
      const active = `cn=active,ou=twakeAccountStatus,ou=nomenclature,${base}`;
      const refusedUpdate = await update(`"${active}"`);
      expect(refusedUpdate.body).to.include({ updated: 0, failed: 1 });
      expect(refusedUpdate.body.errors[0].error).to.match(
        /"twakeAccountStatus" sets the state of a new account only/
      );
      const updated = await update('');
      expect(updated.body, JSON.stringify(updated.body)).to.include({
        updated: 1,
        failed: 0,
      });
      const after = (await server.ldap.search(
        {
          paged: false,
          scope: 'base',
          attributes: ['twakeAccountStatus', 'displayName'],
        },
        `uid=rules.import,ou=users,${base}`
      )) as { searchEntries: Record<string, unknown>[] };
      expect(after.searchEntries[0]).to.include({
        twakeAccountStatus: disabled,
        displayName: 'Rule Updated',
      });
    });

    it('should handle dry run mode', async () => {
      const csvContent = [
        'uid,cn,sn,givenName,mail,userPassword,organizationDn',
        `bulkuser1,Bulk User 1,User1,Bulk,bulkuser1@test.org,Passw0rd!123,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv')
        .field('dryRun', 'true');

      expect(res.status).to.equal(200);
      expect(res.body).to.have.property('created', 1);

      // Verify user was NOT actually created
      try {
        await server.ldap.search(
          { paged: false, scope: 'base' },
          `uid=bulkuser1,${process.env.DM_LDAP_BASE}`
        );
        expect.fail('User should not exist in dry run mode');
      } catch {
        // Expected - user should not exist
      }
    });

    it('should skip existing users when updateExisting is false', async function () {
      this.timeout(10000);

      // Create a user first
      await server.ldap.add(`uid=bulkuser1,${process.env.DM_LDAP_BASE}`, {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid: 'bulkuser1',
        cn: 'Existing User',
        sn: 'Existing',
        mail: 'existing@test.org',
      });

      const csvContent = [
        'uid,cn,sn,givenName,mail,userPassword,organizationDn',
        `bulkuser1,Updated User,User1,Updated,updated@test.org,Newpass!123,"${getTestOrg1Dn()}"`,
        `bulkuser2,New User,User2,New,new@test.org,Passw0rd!123,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv')
        .field('updateExisting', 'false');

      expect(res.status).to.equal(200);
      expect(res.body).to.have.property('created', 1);
      expect(res.body).to.have.property('skipped', 1);

      // Verify first user was not updated
      const user1 = await server.ldap.search(
        { paged: false, scope: 'base' },
        `uid=bulkuser1,${process.env.DM_LDAP_BASE}`
      );
      expect((user1 as any).searchEntries[0].cn).to.equal('Existing User');
    });

    it('should update existing users when updateExisting is true', async function () {
      this.timeout(10000);

      // Create a user first
      await server.ldap.add(`uid=bulkuser1,${process.env.DM_LDAP_BASE}`, {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid: 'bulkuser1',
        cn: 'Existing User',
        sn: 'Existing',
        mail: 'existing@test.org',
      });

      const csvContent = [
        'uid,cn,sn,givenName,mail,userPassword,organizationDn',
        `bulkuser1,Updated User,User1,Updated,updated@test.org,Newpass!123,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv')
        .field('updateExisting', 'true');

      expect(res.status).to.equal(200);
      expect(res.body).to.have.property('updated', 1);

      // Verify user was updated
      const user1 = await server.ldap.search(
        { paged: false, scope: 'base' },
        `uid=bulkuser1,${process.env.DM_LDAP_BASE}`
      );
      expect((user1 as any).searchEntries[0].cn).to.equal('Updated User');
    });

    it('should handle errors and continue when continueOnError is true', async () => {
      const csvContent = [
        'uid,cn,sn,givenName,mail,userPassword,organizationDn',
        `bulkuser1,Valid User,User1,Valid,valid@test.org,Passw0rd!123,"${getTestOrg1Dn()}"`,
        `invaliduser,Invalid User,User2,Invalid,invalid@test.org,Passw0rd!123,"ou=nonexistent,dc=invalid"`, // Invalid org
        `bulkuser2,Valid User 2,User2,Valid,valid2@test.org,Passw0rd!456,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv')
        .field('continueOnError', 'true');

      expect(res.status).to.equal(200);
      expect(res.body).to.have.property('created', 2);
      expect(res.body).to.have.property('failed', 1);
      expect(res.body.errors).to.have.lengthOf(1);
      expect(res.body.errors[0]).to.have.property('line', 3);
    });

    it('should validate required attributes', async () => {
      const csvContent = [
        'uid,cn,givenName,mail,organizationDn', // Missing 'sn'
        `bulkuser1,Bulk User 1,Bulk,bulkuser1@test.org,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv');

      expect(res.status).to.equal(200);
      expect(res.body).to.have.property('failed', 1);
      expect(res.body.errors[0].error).to.include(
        'Missing required attribute: sn'
      );
    });

    it('should fail a line whose value sits under a non-attribute column', async () => {
      // csv-parse 7 turns a __proto__ header into an ordinary key: copied onto
      // the entry, "a;b" would replace its prototype instead of being refused
      const csvContent = [
        'uid,cn,sn,givenName,mail,__proto__,organizationDn',
        `bulkuser1,Bulk User 1,User1,Bulk,bulkuser1@test.org,a;b,"${getTestOrg1Dn()}"`,
        `bulkuser2,Bulk User 2,User2,Bulk,bulkuser2@test.org,,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv');

      expect(res.status).to.equal(200);
      expect(res.body).to.include({ created: 1, failed: 1 });
      expect(res.body.errors).to.deep.equal([
        {
          line: 2,
          identifier: 'bulkuser1',
          error: 'Invalid column name: __proto__',
        },
      ]);

      const exists = async (uid: string) =>
        server.ldap
          .search(
            { paged: false, scope: 'base' },
            `uid=${uid},${process.env.DM_LDAP_BASE}`
          )
          .then(
            r => (r as any).searchEntries.length > 0,
            () => false
          );
      expect(await exists('bulkuser1')).to.be.false;
      expect(await exists('bulkuser2')).to.be.true;
    });

    it('should accept numeric OIDs and empty extra columns', async () => {
      // 2.5.4.13 is description; Commentaire is empty on every line and the
      // trailing comma adds an unnamed column, both imported fine before
      const csvContent = [
        'uid,cn,sn,givenName,2.5.4.13,Commentaire,organizationDn,',
        `bulkuser1,Bulk User 1,User1,Bulk,Imported,,"${getTestOrg1Dn()}",`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv');

      expect(res.status).to.equal(200);
      expect(res.body).to.include({ created: 1, failed: 0 });
    });

    it('should refuse a row with a value under a fixed attribute', async () => {
      // A class the fixed value does not carry, under the schema's own
      // spelling: the one the directory's duplicate check does not catch
      const csvContent = [
        'uid,cn,sn,givenName,objectClass,mail,organizationDn',
        `bulkuser1,Bulk User 1,User1,Bulk,top;twakeAccount;twakeWhitePages;extensibleObject,bulkuser1@test.org,"${getTestOrg1Dn()}"`,
        `bulkuser2,Bulk User 2,User2,Bulk,,bulkuser2@test.org,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv');

      expect(res.status).to.equal(200);
      expect(res.body).to.include({ created: 1, failed: 1 });
      expect(res.body.errors).to.deep.equal([
        {
          line: 2,
          identifier: 'bulkuser1',
          error: 'Attribute "objectClass" is fixed and cannot be imported',
        },
      ]);
      const stored = await server.ldap.search(
        { paged: false, scope: 'base', attributes: ['objectClass'] },
        `uid=bulkuser2,${process.env.DM_LDAP_BASE}`
      );
      expect((stored as any).searchEntries[0].objectClass).to.have.members([
        'top',
        'twakeAccount',
        'twakeWhitePages',
      ]);
    });

    it('should refuse a row naming an attribute option', async () => {
      // `title;lang-fr` is a value of its own, which the rules guarding
      // `title` would not see
      const csvContent = [
        'uid,cn,sn,givenName,title;lang-fr,organizationDn',
        `bulkuser1,Bulk User 1,User1,Bulk,Ingénieur,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv');

      expect(res.status).to.equal(200);
      expect(res.body).to.include({ created: 0, failed: 1 });
      expect(res.body.errors[0].error).to.match(/option "lang-fr"/);
    });

    it('should handle multi-value attributes', async function () {
      this.timeout(10000);

      const csvContent = [
        'uid,cn,sn,givenName,mail,userPassword,organizationDn',
        `bulkuser1,Bulk User 1,User1,Bulk,bulkuser1@test.org;bulkuser1-alt@test.org,Passw0rd!123,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv');

      expect(res.status).to.equal(200);
      expect(res.body).to.have.property('created', 1);

      // Verify multi-value attribute
      const user1 = await server.ldap.search(
        { paged: false, scope: 'base' },
        `uid=bulkuser1,${process.env.DM_LDAP_BASE}`
      );
      const mail = (user1 as any).searchEntries[0].mail;
      expect(mail).to.be.an('array');
      expect(mail).to.have.lengthOf(2);
      expect(mail).to.include('bulkuser1@test.org');
      expect(mail).to.include('bulkuser1-alt@test.org');
    });

    it('does not name the server failure of a row', async () => {
      const ldap = server.ldap;
      const add = ldap.add;
      ldap.add = (async () => {
        throw new Error('connect ECONNREFUSED 10.0.0.1:389');
      }) as typeof ldap.add;
      setDebug(false);
      try {
        const res = await request
          .post('/api/v1/ldap/bulk-import/testusers')
          .attach(
            'file',
            Buffer.from(
              'uid,cn,sn,givenName,mail,organizationDn\n' +
                `bulkfault,Bulk Fault,F,Bulk,bulkfault@test.org,"${getTestOrg1Dn()}"`
            ),
            'test.csv'
          )
          .field('dryRun', 'false');
        expect(res.body).to.include({ failed: 1 });
        expect(res.body.errors[0].error).to.equal('An error occurred');
      } finally {
        ldap.add = add;
        setDebug(server.config.debug === true);
      }
    });

    it('logs one error for rows failing for one reason', async () => {
      const ldap = server.ldap;
      const add = ldap.add;
      ldap.add = (async () => {
        throw new Error('connect ECONNREFUSED 10.0.0.1:389');
      }) as typeof ldap.add;
      const logger = server.logger;
      const { error, warn } = logger;
      const logged: string[] = [];
      logger.error = ((message: string) => {
        logged.push(`error ${message}`);
        return logger;
      }) as unknown as typeof logger.error;
      logger.warn = ((message: string) => {
        logged.push(`warn ${message}`);
        return logger;
      }) as unknown as typeof logger.warn;
      try {
        const rows = [1, 2, 3].map(
          i =>
            `bulkdown${i},Bulk Down,D,Bulk,bulkdown${i}@test.org,"${getTestOrg1Dn()}"`
        );
        const res = await request
          .post('/api/v1/ldap/bulk-import/testusers')
          .attach(
            'file',
            Buffer.from(
              ['uid,cn,sn,givenName,mail,organizationDn', ...rows].join('\n')
            ),
            'test.csv'
          )
          .field('dryRun', 'false');
        expect(res.body).to.include({ failed: 3 });
        expect(logged.filter(l => l.includes('Bulk import'))).to.deep.equal([
          'error Bulk import line 2: connect ECONNREFUSED 10.0.0.1:389',
          'warn Bulk import: 3 server faults',
        ]);
      } finally {
        ldap.add = add;
        logger.error = error;
        logger.warn = warn;
      }
    });

    it('names an organization the directory does not hold', async () => {
      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach(
          'file',
          Buffer.from(
            'uid,cn,sn,givenName,mail,organizationDn\n' +
              `bulkorphan,Bulk Orphan,O,Bulk,bulkorphan@test.org,"ou=nowhere,${process.env.DM_LDAP_BASE}"`
          ),
          'test.csv'
        )
        .field('dryRun', 'false');
      expect(res.body).to.include({ failed: 1 });
      expect(res.body.errors[0].error).to.match(/Organization not found/);
    });

    it('names a malformed organization DN as not found', async () => {
      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach(
          'file',
          Buffer.from(
            'uid,cn,sn,givenName,mail,organizationDn\n' +
              'bulkbad,Bulk Bad,B,Bulk,bulkbad@test.org,not-a-dn'
          ),
          'test.csv'
        )
        .field('dryRun', 'false');
      expect(res.body).to.include({ failed: 1 });
      expect(res.body.errors[0].error).to.equal(
        'Organization not found: not-a-dn'
      );
    });

    it('should reject non-CSV files', async () => {
      const res = await request
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from('not a csv'), 'test.txt');

      expect(res.status).to.equal(500);
    });

    it('should return 400 when no file is uploaded', async () => {
      const res = await request.post('/api/v1/ldap/bulk-import/testusers');

      expect(res.status).to.equal(400);
      expect(res.body.error).to.include('No file uploaded');
    });
  });

  describe('Refusals of the enterprise rules', () => {
    // A server of its own: the rules apply to the flat entities they find
    // loaded, and the server above loads none
    let rulesServer: DM;
    let rulesRequest: any;
    let flatSchemaPath: string;
    let previousFlatSchema: string | undefined;

    before(async function () {
      this.timeout(10000);
      flatSchemaPath = path.join(
        __dirname,
        '../../fixtures/bulk-import-rules-schema.json'
      );
      fs.writeFileSync(
        flatSchemaPath,
        JSON.stringify({
          entity: {
            name: 'bulkRulesUsers',
            mainAttribute: 'uid',
            objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
            singularName: 'bulkrulesuser',
            pluralName: 'bulkrulesusers',
            base: process.env.DM_LDAP_BASE,
          },
          attributes: {
            objectClass: { type: 'array', items: { type: 'string' } },
            uid: { type: 'string', required: true, role: 'identifier' },
            cn: { type: 'string' },
            sn: { type: 'string' },
            mail: { type: 'string', unique: true },
          },
        })
      );
      previousFlatSchema = process.env.DM_LDAP_FLAT_SCHEMA;
      process.env.DM_LDAP_FLAT_SCHEMA = flatSchemaPath;

      rulesServer = new DM();
      await rulesServer.ready;
      await rulesServer.registerPlugin(
        'ldapFlatGeneric',
        new LdapFlatGeneric(rulesServer)
      );
      await rulesServer.registerPlugin(
        'ldapEnterpriseRules',
        new LdapEnterpriseRules(rulesServer)
      );
      const bulk = new LdapBulkImport(rulesServer);
      await rulesServer.registerPlugin('bulkImport', bulk);
      bulk.api(rulesServer.app);
      rulesRequest = supertest(rulesServer.app);
    });

    after(() => {
      if (previousFlatSchema === undefined)
        delete process.env.DM_LDAP_FLAT_SCHEMA;
      else process.env.DM_LDAP_FLAT_SCHEMA = previousFlatSchema;
      if (fs.existsSync(flatSchemaPath)) fs.unlinkSync(flatSchemaPath);
    });

    it('should give a refused row the code, attribute and value of the refusal', async function () {
      this.timeout(10000);
      const csvContent = [
        'uid,cn,sn,givenName,mail,organizationDn',
        `bulkuser1,Bulk User 1,User1,Bulk,bulk.taken@test.org,"${getTestOrg1Dn()}"`,
        `bulkuser2,Bulk User 2,User2,Bulk,bulk.taken@test.org,"${getTestOrg1Dn()}"`,
      ].join('\n');

      const res = await rulesRequest
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', Buffer.from(csvContent), 'test.csv')
        .field('continueOnError', 'true');

      expect(res.status).to.equal(200);
      expect(res.body).to.have.property('created', 1);
      expect(res.body).to.have.property('failed', 1);
      // What a single write answers, for a client to explain the row
      expect(res.body.errors[0]).to.deep.include({
        line: 3,
        identifier: 'bulkuser2',
        code: 'unique',
        attribute: 'mail',
        value: 'bulk.taken@test.org',
      });
      expect(res.body.errors[0].error).to.match(/already used/);
    });
  });

  describe('authentication precedes upload parsing', function () {
    let authedServer: DM;
    let authedRequest: any;
    let savedTokens: string | undefined;
    let savedMaxSize: string | undefined;
    const token = 'bulkimport-ordering-token';

    before(async function () {
      this.timeout(10000);
      savedTokens = process.env.DM_AUTH_TOKENS;
      savedMaxSize = process.env.DM_BULK_IMPORT_MAX_FILE_SIZE;
      process.env.DM_AUTH_TOKENS = `${token}:importer`;
      process.env.DM_BULK_IMPORT_MAX_FILE_SIZE = '1024';

      authedServer = new DM();
      await authedServer.ready;
      // registerPlugin mounts the auth dispatcher before any plugin route, so
      // authentication runs ahead of bulkImport's upload parser whatever order
      // these two register in: the ordering under test.
      await authedServer.registerPlugin(
        'authToken',
        new AuthToken(authedServer)
      );
      await authedServer.registerPlugin(
        'bulkImport',
        new LdapBulkImport(authedServer)
      );
      authedServer.setupErrorMiddleware();
      authedRequest = supertest(authedServer.app);
    });

    after(function () {
      if (savedTokens === undefined) delete process.env.DM_AUTH_TOKENS;
      else process.env.DM_AUTH_TOKENS = savedTokens;
      if (savedMaxSize === undefined)
        delete process.env.DM_BULK_IMPORT_MAX_FILE_SIZE;
      else process.env.DM_BULK_IMPORT_MAX_FILE_SIZE = savedMaxSize;
    });

    const oversizedFile = () => Buffer.alloc(1024 + 1, 0x61);

    it('refuses an oversized upload with 401 before the body is parsed', async function () {
      // No credentials: the dispatcher answers 401 before uploadSingle runs, so
      // no body parser reads the upload. Were the parser to run first, the
      // oversized file would answer 413 instead, so 401, not 413, is the
      // discriminator. (The socket bytes are still read; what this pins down is
      // that parsing waits for authentication.)
      const res = await authedRequest
        .post('/api/v1/ldap/bulk-import/testusers')
        .attach('file', oversizedFile(), 'big.csv');
      expect(res.status).to.equal(401);
    });

    it('still enforces the size limit once authenticated (413)', async function () {
      const res = await authedRequest
        .post('/api/v1/ldap/bulk-import/testusers')
        .set('Authorization', `Bearer ${token}`)
        .attach('file', oversizedFile(), 'big.csv');
      expect(res.status).to.equal(413);
    });
  });
});
