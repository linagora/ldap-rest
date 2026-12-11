import { expect } from 'chai';

import { DM } from '../../../src/bin';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import TrashPlugin from '../../../src/plugins/ldap/trash';
import { trashDnFor, trashContainerOf } from '../../../src/lib/trashSlot';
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
    await server.ldap.system.delete(orgDn).catch(() => undefined);
    // The organization itself is under a watched base: it is trashed too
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
    // Deleting the organization is itself intercepted (it sits under the
    // watched base): it is moved to the trash, not removed
    let gone: unknown;
    await server.ldap.system
      .search({ paged: false, scope: 'base', filter: '(objectClass=*)' }, orgDn)
      .catch(e => (gone = e));
    expect(String(gone)).to.match(/NoSuchObject/);
    const moved = (await server.ldap.system.search(
      { paged: false, scope: 'base', filter: '(objectClass=*)' },
      trashDnFor(orgDn, trashBase)
    )) as { searchEntries: unknown[] };
    expect(moved.searchEntries).to.have.length(1);
  });

  it('still refuses an organization holding a live account', async function () {
    this.timeout(15000);
    await addUser(`trashlive${stamp}`);
    let refused: unknown;
    await server.ldap.delete(orgDn).catch(e => (refused = e));
    expect(String(refused)).to.match(/is not empty/);
  });
});
