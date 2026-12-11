/**
 * Moving an organization changes its DN and the DN of every entry below it.
 * The links and paths of the attached entries follow (`departmentSync`), and
 * so must every other pointer a loaded schema declares towards them: a
 * group's delegation (`twakeGroupAdminOrgLink`) left on the former DN takes
 * the management of its members away from the moved organization's
 * administrators, without a word.
 */
import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import LdapGroups from '../../../src/plugins/ldap/groups';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import DepartmentSync from '../../../src/plugins/ldap/departmentSync';
import type {
  AttributesList,
  ModifyRequest,
  SearchResult,
} from '../../../src/lib/ldapActions';
import type { ChangeContext } from '../../../src/lib/changeContext';
import { normalizeDn } from '../../../src/lib/utils';
import {
  skipIfMissingEnvVars,
  LDAP_ENV_VARS_WITH_ORG,
} from '../../helpers/env';

describe('Organization move, references to the moved subtree', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let base: string;
  let top: string;
  let groupBranch: string;
  let engineering: string;
  let backend: string;
  let divisions: string;
  let sales: string;
  let lookalike: string;
  let movedEngineering: string;
  let movedBackend: string;
  let renamedEngineering: string;
  let renamedBackend: string;
  let allStaff: string;
  let salesOnly: string;
  let dummyDn: string;
  let previousOrganizationSchema: string | undefined;
  let previousGroupSchema: string | undefined;
  /** Contexts of the writes to the delegation of `allStaff` */
  let delegationWrites: (ChangeContext | undefined)[] = [];

  const values = async (dn: string, attribute: string): Promise<string[]> => {
    const res = (await server.ldap.search(
      { paged: false, scope: 'base', attributes: [attribute] },
      dn
    )) as SearchResult;
    const value = res.searchEntries[0]?.[attribute];
    if (value === undefined) return [];
    return (Array.isArray(value) ? value : [value]).map(v => String(v));
  };

  const organization = (ou: string, path: string): AttributesList => ({
    objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
    ou,
    twakeDepartmentPath: path,
  });

  const cleanup = async (): Promise<void> => {
    for (const dn of [
      allStaff,
      salesOnly,
      movedBackend,
      movedEngineering,
      renamedBackend,
      renamedEngineering,
      backend,
      engineering,
      divisions,
      sales,
      lookalike,
    ])
      await server.ldap.delete(dn).catch(() => undefined);
  };

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS_WITH_ORG]);
  });

  before(async function () {
    this.timeout(30000);
    base = process.env.DM_LDAP_BASE as string;
    top = process.env.DM_LDAP_TOP_ORGANIZATION as string;
    groupBranch = process.env.DM_LDAP_GROUP_BASE as string;
    engineering = `ou=MvEngineering,${top}`;
    backend = `ou=MvBackend,${engineering}`;
    divisions = `ou=MvDivisions,${top}`;
    sales = `ou=MvSales,${top}`;
    // A sibling whose name starts like the moved one: not below it
    lookalike = `ou=MvEngineeringOps,${top}`;
    movedEngineering = `ou=MvEngineering,${divisions}`;
    movedBackend = `ou=MvBackend,${movedEngineering}`;
    renamedEngineering = `ou=MvPlatform,${top}`;
    renamedBackend = `ou=MvBackend,${renamedEngineering}`;
    allStaff = `cn=mv-all-staff,${groupBranch}`;
    salesOnly = `cn=mv-sales-only,${groupBranch}`;
    dummyDn = `uid=fakeuser,ou=users,${base}`;

    // Both plugins take their schema from the environment, which other
    // suites of the same process blank: without one, no pointer is followed.
    previousOrganizationSchema = process.env.DM_ORGANIZATION_SCHEMA;
    process.env.DM_ORGANIZATION_SCHEMA =
      './static/schemas/twake/organizations.json';
    previousGroupSchema = process.env.DM_GROUP_SCHEMA;
    process.env.DM_GROUP_SCHEMA = './static/schemas/twake/groups.json';

    server = new DM();
    await server.ready;
    server.config.group_dummy_user = dummyDn;
    const groups = new LdapGroups(server);
    await server.registerPlugin('ldapGroups', groups);
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    await server.registerPlugin('departmentSync', new DepartmentSync(server));
    await server.registerPlugin(
      'ldapEnterpriseRules',
      new LdapEnterpriseRules(server)
    );
    server.hookBus.subscribe(
      'ldapmodifydone',
      (
        dn: string,
        changes: ModifyRequest,
        _op: number,
        context?: ChangeContext
      ) => {
        const touched = [changes.add, changes.delete, changes.replace].some(
          part => part && 'twakeGroupAdminOrgLink' in part
        );
        if (touched && normalizeDn(dn) === normalizeDn(allStaff))
          delegationWrites.push(context);
      }
    );
    server.setupErrorMiddleware();
    request = supertest(server.app);
    expect(groups.schema, 'the group schema is loaded').to.not.equal(undefined);
  });

  after(async () => {
    await cleanup();
    if (previousOrganizationSchema === undefined)
      delete process.env.DM_ORGANIZATION_SCHEMA;
    else process.env.DM_ORGANIZATION_SCHEMA = previousOrganizationSchema;
    if (previousGroupSchema === undefined) delete process.env.DM_GROUP_SCHEMA;
    else process.env.DM_GROUP_SCHEMA = previousGroupSchema;
  });

  beforeEach(async function () {
    this.timeout(20000);
    await cleanup();
    delegationWrites = [];
    await server.ldap.add(
      engineering,
      organization('MvEngineering', 'MvEngineering')
    );
    await server.ldap.add(
      backend,
      organization('MvBackend', 'MvEngineering / MvBackend')
    );
    await server.ldap.add(
      divisions,
      organization('MvDivisions', 'MvDivisions')
    );
    await server.ldap.add(sales, organization('MvSales', 'MvSales'));
    await server.ldap.add(
      lookalike,
      organization('MvEngineeringOps', 'MvEngineeringOps')
    );

    await server.ldap.add(allStaff, {
      objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
      cn: 'mv-all-staff',
      member: [dummyDn],
      twakeDepartmentLink: backend,
      twakeDepartmentPath: 'MvEngineering / MvBackend',
      // The sub-organization is written in another case than the directory
      // spells it: still the same DN
      twakeGroupAdminOrgLink: [
        engineering,
        backend.toLowerCase(),
        sales,
        lookalike,
      ],
    });
    await server.ldap.add(salesOnly, {
      objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
      cn: 'mv-sales-only',
      member: [dummyDn],
      twakeDepartmentLink: sales,
      twakeDepartmentPath: 'MvSales',
      twakeGroupAdminOrgLink: [sales],
    });
  });

  const move = async (dn: string, targetOrgDn: string): Promise<void> => {
    const res = await request
      .post(`/api/v1/ldap/organizations/${encodeURIComponent(dn)}/move`)
      .type('json')
      .set('Accept', 'application/json')
      .send({ targetOrgDn });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    // The rename's followers run after the answer
    await server.hookBus.settled();
  };

  it('keeps a group delegating the moved organization, under its new DN', async function () {
    this.timeout(20000);
    await move(engineering, divisions);

    const delegated = (await values(allStaff, 'twakeGroupAdminOrgLink')).map(
      normalizeDn
    );
    expect(delegated).to.include(normalizeDn(movedEngineering));
    expect(delegated).to.not.include(normalizeDn(engineering));
    // Written as the server, but on behalf of the move's request
    expect(delegationWrites).to.not.be.empty;
    for (const context of delegationWrites) {
      expect(context?.source).to.equal('rest');
      expect(context?.requestId).to.be.a('string');
    }
  });

  it('rewrites a pointer to an organization below the moved one', async function () {
    this.timeout(20000);
    await move(engineering, divisions);

    const delegated = (await values(allStaff, 'twakeGroupAdminOrgLink')).map(
      normalizeDn
    );
    expect(delegated).to.include(normalizeDn(movedBackend));
    expect(delegated).to.not.include(normalizeDn(backend));
    // The attachment still follows, path included
    expect(
      (await values(allStaff, 'twakeDepartmentLink')).map(normalizeDn)
    ).to.deep.equal([normalizeDn(movedBackend)]);
    expect(await values(allStaff, 'twakeDepartmentPath')).to.deep.equal([
      'MvDivisions / MvEngineering / MvBackend',
    ]);
  });

  it('leaves the pointers to other organizations as they are', async function () {
    this.timeout(20000);
    await move(engineering, divisions);

    const delegated = await values(allStaff, 'twakeGroupAdminOrgLink');
    expect(delegated).to.have.length(4);
    expect(delegated).to.include(sales);
    expect(delegated).to.include(lookalike);
    expect(await values(salesOnly, 'twakeGroupAdminOrgLink')).to.deep.equal([
      sales,
    ]);
    expect(await values(salesOnly, 'twakeDepartmentLink')).to.deep.equal([
      sales,
    ]);
  });

  it('follows an organization renamed through ldap.rename', async function () {
    this.timeout(20000);
    // No route renames an organization: a plugin or a script using the
    // server does, and the same hook follows it
    await server.ldap.rename(engineering, renamedEngineering);
    await server.hookBus.settled();

    const delegated = (await values(allStaff, 'twakeGroupAdminOrgLink')).map(
      normalizeDn
    );
    expect(delegated).to.have.members(
      [renamedEngineering, renamedBackend, sales, lookalike].map(normalizeDn)
    );
    expect(await values(allStaff, 'twakeDepartmentPath')).to.deep.equal([
      'MvPlatform / MvBackend',
    ]);
  });
});
