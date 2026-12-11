import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import TrashPlugin from '../../../src/plugins/ldap/trash';
import TrashApi from '../../../src/plugins/ldap/trashApi';
import {
  trashDnFor,
  trashContainerOf,
  trashSlotId,
} from '../../../src/lib/trashSlot';
import {
  skipIfMissingEnvVars,
  LDAP_ENV_VARS_WITH_ORG,
} from '../../helpers/env';

describe('LDAP Organizations Plugin - trashed entries', function () {
  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS_WITH_ORG]);
  });

  let server: DM;
  let plugin: LdapOrganizations;
  let linkAttr: string;
  const stamp = Date.now();
  const orgDn = `ou=trashorg${stamp},${process.env.DM_LDAP_TOP_ORGANIZATION}`;
  const childDn = `ou=trashchild${stamp},${orgDn}`;
  const otherOrgDn = `ou=trashother${stamp},${process.env.DM_LDAP_TOP_ORGANIZATION}`;
  const trashBase =
    process.env.DM_TRASH_BASE || `ou=trash,${process.env.DM_LDAP_BASE}`;

  const envKeys = [
    'DM_TRASH_BASE',
    'DM_TRASH_WATCHED_BASES',
    'DM_TRASH_ADD_METADATA',
    'DM_TRASH_AUTO_CREATE',
  ];
  const previousEnv: Record<string, string | undefined> = {};

  after(() => {
    for (const k of envKeys) {
      if (previousEnv[k] === undefined) delete process.env[k];
      else process.env[k] = previousEnv[k];
    }
  });

  before(async function () {
    this.timeout(15000);
    for (const k of envKeys) previousEnv[k] = process.env[k];
    process.env.DM_TRASH_BASE = trashBase;
    process.env.DM_TRASH_WATCHED_BASES = process.env.DM_LDAP_BASE;
    process.env.DM_TRASH_ADD_METADATA = 'true';
    process.env.DM_TRASH_AUTO_CREATE = 'true';
    server = new DM();
    await server.ready;
    plugin = new LdapOrganizations(server);
    await server.registerPlugin('ldapOrganizations', plugin);
    await server.registerPlugin('trash', new TrashPlugin(server));
    await server.registerPlugin('trashApi', new TrashApi(server));
    linkAttr = server.config.ldap_organization_link_attribute as string;
  });

  const addUser = async (uid: string): Promise<string> => {
    const dn = `uid=${uid},${process.env.DM_LDAP_BASE}`;
    await server.ldap.add(dn, {
      objectClass: ['top', 'inetOrgPerson', 'twakeWhitePages'],
      uid,
      cn: uid,
      sn: uid,
      [linkAttr]: orgDn,
    });
    return dn;
  };

  beforeEach(async () => {
    await server.ldap.add(orgDn, {
      objectClass: ['organizationalUnit', 'top'],
      ou: `trashorg${stamp}`,
    });
  });

  afterEach(async () => {
    for (const uid of [`trashlive${stamp}`, `trashgone${stamp}`]) {
      const dn = `uid=${uid},${process.env.DM_LDAP_BASE}`;
      await server.ldap.system.delete(dn).catch(() => undefined);
      await server.ldap.system
        .delete(trashDnFor(dn, trashBase))
        .catch(() => undefined);
    }
    await server.ldap.system.delete(childDn).catch(() => undefined);
    await server.ldap.system.delete(orgDn).catch(() => undefined);
    await server.ldap.system.delete(otherOrgDn).catch(() => undefined);
    // Left by a failed run only: an organization is not trashed
    const trashedOrg = trashDnFor(orgDn, trashBase);
    await server.ldap.system.delete(trashedOrg).catch(() => undefined);
    await server.ldap.system
      .delete(trashContainerOf(orgDn, trashBase))
      .catch(() => undefined);
  });

  it('deletes an organization whose only account waits in the trash', async function () {
    this.timeout(15000);
    const dn = await addUser(`trashgone${stamp}`);
    await server.ldap.delete(dn);
    // The account is in the trash and still carries its link
    const trashed = (await server.ldap.system.search(
      { paged: false, filter: `(${linkAttr}=${orgDn})`, attributes: ['dn'] },
      trashBase
    )) as { searchEntries: unknown[] };
    expect(trashed.searchEntries).to.have.length(1);

    await plugin.isEmptyOrganization(orgDn);
    await server.ldap.delete(orgDn);
    // Under the watched base, but an organization: deleted, not trashed
    let gone: unknown;
    await server.ldap.system
      .search({ paged: false, scope: 'base', filter: '(objectClass=*)' }, orgDn)
      .catch(e => (gone = e));
    expect(String(gone)).to.match(/NoSuchObject/);
    let notTrashed: unknown;
    await server.ldap.system
      .search(
        { paged: false, scope: 'base', filter: '(objectClass=*)' },
        trashDnFor(orgDn, trashBase)
      )
      .catch(e => (notTrashed = e));
    expect(String(notTrashed)).to.match(/NoSuchObject/);
  });

  it('restores the account of a deleted organization into another one only', async function () {
    this.timeout(15000);
    const dn = await addUser(`trashgone${stamp}`);
    await server.ldap.delete(dn);
    await server.ldap.delete(orgDn);
    const request = supertest(server.app);
    const id = trashSlotId(trashDnFor(dn, trashBase), trashBase)!;

    // Back with its stored link, it would hang from nothing
    const refused = await request.post(`/api/v1/trash/${id}/restore`);
    expect(refused.status).to.equal(409);
    expect(refused.body.error).to.match(/no longer exists/);

    await server.ldap.add(otherOrgDn, {
      objectClass: ['organizationalUnit', 'top'],
      ou: `trashother${stamp}`,
    });
    const res = await request
      .post(`/api/v1/trash/${id}/restore`)
      .send({ organization: otherOrgDn });
    expect(res.status).to.equal(200);
    expect(res.body).to.have.property('restored', dn);
    const back = (await server.ldap.system.search(
      { paged: false, scope: 'base', attributes: [linkAttr] },
      dn
    )) as { searchEntries: Record<string, unknown>[] };
    expect(back.searchEntries).to.have.length(1);
    expect(back.searchEntries[0][linkAttr]).to.equal(otherOrgDn);
  });

  it('still refuses an organization holding a live account', async function () {
    this.timeout(15000);
    await addUser(`trashlive${stamp}`);
    let refused: unknown;
    await server.ldap.delete(orgDn).catch(e => (refused = e));
    expect(String(refused)).to.match(/is not empty/);
  });

  it('refuses an organization that has a sub-organization', async function () {
    this.timeout(15000);
    await server.ldap.add(childDn, {
      objectClass: ['organizationalUnit', 'top'],
      ou: `trashchild${stamp}`,
    });
    let refused: { statusCode?: number } | undefined;
    await server.ldap
      .delete(orgDn)
      .catch((e: { statusCode?: number }) => (refused = e));
    expect(refused?.statusCode).to.equal(409);
    expect(String(refused)).to.match(/has sub-organizations or child entries/);
    // Once the child is gone, the organization is deleted
    await server.ldap.delete(childDn);
    await server.ldap.delete(orgDn);
  });
});

/**
 * Plugins of the parallel batch register in no set order: the trash may
 * subscribe before a plugin refusing a delete. The server's afterLoad moves
 * it after them, or it would move an entry they were about to refuse.
 */
describe('Trash registered before the delete guards', function () {
  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS_WITH_ORG]);
  });

  let server: DM;
  let linkAttr: string;
  const stamp = Date.now();
  const base = process.env.DM_LDAP_BASE as string;
  const orgDn = `ou=guardorg${stamp},${process.env.DM_LDAP_TOP_ORGANIZATION}`;
  const userDn = `uid=guarduser${stamp},${base}`;
  const listDn = `cn=guardlist${stamp},ou=lists,ou=groups,${base}`;
  const trashBase =
    process.env.DM_TRASH_BASE || `ou=trash,${process.env.DM_LDAP_BASE}`;

  before(async function () {
    this.timeout(15000);
    server = new DM();
    await server.ready;
    server.config.trash_base = trashBase;
    server.config.trash_watched_bases = base;
    // The shipped schema declaring `deleteGuard: nonEmpty`
    server.config.ldap_flat_schema = ['./static/schemas/example/groups.json'];
    await server.registerPlugin('trash', new TrashPlugin(server));
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin(
      'ldapEnterpriseRules',
      new LdapEnterpriseRules(server)
    );
    server.afterLoad();
    linkAttr = server.config.ldap_organization_link_attribute as string;
  });

  after(async function () {
    this.timeout(15000);
    if (!server) return;
    await server.ldap.system
      .modify(listDn, { replace: { member: 'cn=fakeuser' } })
      .catch(() => undefined);
    for (const dn of [userDn, listDn, orgDn]) {
      await server.ldap.system.delete(dn).catch(() => undefined);
      await server.ldap.system
        .delete(trashDnFor(dn, trashBase))
        .catch(() => undefined);
    }
  });

  const exists = (dn: string): Promise<boolean> =>
    server.ldap.system
      .search({ paged: false, scope: 'base', attributes: ['1.1'] }, dn)
      .then(() => true)
      .catch(() => false);

  it('refuses an organization holding a live account', async function () {
    this.timeout(15000);
    await server.ldap.add(orgDn, {
      objectClass: ['organizationalUnit', 'top'],
      ou: `guardorg${stamp}`,
    });
    await server.ldap.add(userDn, {
      objectClass: ['top', 'inetOrgPerson', 'twakeWhitePages'],
      uid: `guarduser${stamp}`,
      cn: 'guard',
      sn: 'guard',
      [linkAttr]: orgDn,
    });
    let refused: unknown;
    await server.ldap.delete(orgDn).catch(e => (refused = e));
    expect(String(refused)).to.match(/is not empty/);
    expect(await exists(orgDn)).to.equal(true);
    expect(await exists(trashDnFor(orgDn, trashBase))).to.equal(false);
  });

  it('refuses a group with members instead of trashing it', async function () {
    this.timeout(15000);
    await server.ldap.add(listDn, {
      objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
      cn: `guardlist${stamp}`,
      member: ['cn=fakeuser', userDn],
    });
    let refused: { statusCode?: number } | undefined;
    await server.ldap
      .delete(listDn)
      .catch((e: { statusCode?: number }) => (refused = e));
    expect(refused?.statusCode).to.equal(409);
    expect(String(refused)).to.match(/still has 1 member\(s\)/);
    expect(await exists(listDn)).to.equal(true);
    expect(await exists(trashDnFor(listDn, trashBase))).to.equal(false);
  });
});
