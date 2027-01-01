import { expect } from 'chai';

import type { Config } from '../../../src/config/args';
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import { skipIfMissingEnvVars } from '../../helpers/env';
import {
  type Browser,
  lassoOrSkip,
  TRANSIENT,
  World,
} from '../../helpers/samlProvider';

describe('SAML with authzLinid1', function () {
  let world: World;
  let organizations: { mine: string; other: string };
  /** A department of an organization: its administrators manage what it holds */
  const teamOf = (organization: string): string => `ou=Team,${organization}`;
  let adminDn: string;
  let clean: () => Promise<void>;

  before(async function () {
    skipIfMissingEnvVars(this, [
      'DM_LDAP_DN',
      'DM_LDAP_PWD',
      'DM_LDAP_TOP_ORGANIZATION',
    ]);
    world = new World(await lassoOrSkip(this));
    const top = process.env.DM_LDAP_TOP_ORGANIZATION;
    organizations = {
      mine: `ou=SamlMine,${top}`,
      other: `ou=SamlOther,${top}`,
    };
    adminDn = `uid=samladmin,${process.env.DM_LDAP_BASE}`;

    const { dm } = await world.server();
    clean = async () => {
      const held = Object.values(organizations);
      for (const dn of [...held.map(teamOf), ...held, adminDn])
        await dm.ldap.delete(dn).catch(() => undefined);
    };
    await clean();
    await dm.ldap.add(adminDn, {
      objectClass: ['top', 'inetOrgPerson'],
      uid: 'samladmin',
      sn: 'Admin',
      cn: 'Saml Admin',
    });
    for (const [dn, admin] of [
      [organizations.mine, adminDn],
      [organizations.other, `uid=someone,${process.env.DM_LDAP_BASE}`],
    ]) {
      const ou = dn.slice(3, dn.indexOf(','));
      const department = {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou,
        twakeDepartmentPath: ou,
      };
      await dm.ldap.add(dn, { ...department, twakeLocalAdminLink: admin });
      await dm.ldap.add(teamOf(dn), {
        ...department,
        ou: 'Team',
        twakeDepartmentPath: `Team / ${ou}`,
      });
    }
    await world.closeServers();
  });
  afterEach(() => world?.closeServers());
  after(async () => {
    await clean?.();
    world?.files.remove();
  });

  /** A browser logged in by a provider whose NameID says nothing of the uid */
  const loggedIn = async (
    changes: Partial<Config>,
    uid: string
  ): Promise<Browser> => {
    const { dm, browser } = await world.server(changes);
    await dm.registerPlugin('core/auth/authzLinid1', new AuthzLinid1(dm));
    await dm.registerPlugin(
      'core/ldap/organizations',
      new LdapOrganizations(dm)
    );
    await world.login(browser, '/api/whoami', {
      attributes: [{ name: 'uid', values: [uid] }],
      ...(changes.saml_user_attribute
        ? { nameId: '_abc', format: TRANSIENT }
        : {}),
    });
    return browser;
  };

  const changeTeam = async (
    browser: Browser,
    organization: string
  ): Promise<number> => {
    const res = await browser.request
      .put(
        `/api/v1/ldap/organizations/${encodeURIComponent(teamOf(organization))}`
      )
      .set({
        Cookie: [...browser.cookies]
          .map(([name, { value }]) => `${name}=${value}`)
          .join('; '),
        'Sec-Fetch-Site': 'same-origin',
      })
      .send({ replace: { description: 'changed' } });
    return res.status;
  };

  for (const [title, changes] of [
    ['--saml-user-attribute', { saml_user_attribute: 'uid' }],
    [
      '--saml-username-attribute and --authz-identity req.userName',
      { saml_username_attribute: 'uid', authz_identity: 'req.userName' },
    ],
  ] as [string, Partial<Config>][])
    it(`should give an administrator their organizations only, with ${title}`, async () => {
      const browser = await loggedIn(changes, 'samladmin');
      expect(await changeTeam(browser, organizations.mine)).to.equal(200);
      expect(await changeTeam(browser, organizations.other)).to.equal(403);
    });

  it('should refuse whoever the directory does not know', async () => {
    const browser = await loggedIn({ saml_user_attribute: 'uid' }, 'unknown');
    expect(await changeTeam(browser, organizations.mine)).to.equal(403);
  });

  it('should refuse a NameID that is not a uid', async () => {
    const browser = await loggedIn({}, 'samladmin');
    expect(await changeTeam(browser, organizations.mine)).to.equal(403);
  });
});
