import { expect } from 'chai';

import { writeOnlyLdapAttributes } from '../../../src/plugins/scim/mapping';
import {
  isSecretAttribute,
  registerSecretAttributes,
} from '../../../src/lib/secretAttributes';
import type { ResourceMapping } from '../../../src/plugins/scim/types';

/**
 * A SCIM mapping may name a credential this deployment holds under its own
 * attribute, marked `writeOnly`. The plugin's constructor feeds those names to
 * the log mask (`registerSecretAttributes(writeOnlyLdapAttributes(mapping))`),
 * so they are kept out of the logs, not only out of the API responses. This
 * exercises that composition on a mapping the built-in list does not name
 * (GHSA-6wcq-3p3f-jq5r).
 */
describe('SCIM writeOnly attributes reach the log mask', () => {
  it('masks a deployment attribute a mapping marks writeOnly', () => {
    expect(isSecretAttribute('ssoPassword')).to.equal(false);
    const mapping = {
      entries: [
        { scim: 'ssoCredential', ldap: 'ssoPassword', writeOnly: true },
      ],
    } as unknown as ResourceMapping;

    registerSecretAttributes(writeOnlyLdapAttributes(mapping));

    expect(isSecretAttribute('ssoPassword')).to.equal(true);
  });
});
