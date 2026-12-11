import { expect } from 'chai';

import {
  hasOrganizationClass,
  isOrganizationEntry,
} from '../../../src/plugins/ldap/ldap.options';

const options = {
  ldap_top_organization: 'ou=organizations,dc=example,dc=com',
  ldap_organization_class: ['top', 'organizationalUnit'],
};

describe('organization entry predicate', () => {
  it('matches an organization class, case-insensitively', () => {
    expect(hasOrganizationClass(['top', 'ORGANIZATIONALUNIT'], options)).to.be
      .true;
    expect(hasOrganizationClass('organizationalUnit', options)).to.be.true;
  });

  it('does not take top for an organization class', () => {
    expect(hasOrganizationClass(['top'], options)).to.be.false;
    expect(hasOrganizationClass(undefined, options)).to.be.false;
  });

  it('requires the DN under the top organization', () => {
    const oc = ['organizationalUnit'];
    expect(
      isOrganizationEntry(
        'ou=a,ou=organizations,dc=example,dc=com',
        oc,
        options
      )
    ).to.be.true;
    expect(isOrganizationEntry('ou=a,dc=example,dc=com', oc, options)).to.be
      .false;
  });

  it('answers false when no organization class is configured', () => {
    const empty = { ...options, ldap_organization_class: [] };
    expect(
      isOrganizationEntry(
        'ou=a,ou=organizations,dc=example,dc=com',
        ['top', 'organizationalUnit'],
        empty
      )
    ).to.be.false;
    expect(
      isOrganizationEntry(
        'ou=a,ou=organizations,dc=example,dc=com',
        ['organizationalUnit'],
        { ...options, ldap_organization_class: ['top'] }
      )
    ).to.be.false;
  });

  it('answers false when no top organization is configured', () => {
    expect(
      isOrganizationEntry('ou=a,dc=example,dc=com', ['organizationalUnit'], {
        ...options,
        ldap_top_organization: '',
      })
    ).to.be.false;
  });
});
