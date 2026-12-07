/**
 * The mask used before an entry is written to the logs keeps credential
 * material out of them (GHSA-6wcq-3p3f-jq5r), whatever case the attribute is
 * spelled in, and leaves every other value untouched.
 */
import { expect } from 'chai';

import {
  SECRET_ATTRIBUTES,
  isSecretAttribute,
  maskSecretAttributes,
  maskSecretChanges,
  redactSecretValues,
  registerSecretAttributes,
  secretValuesOf,
  secretValuesOfChanges,
} from '../../src/lib/secretAttributes';

describe('maskSecretAttributes', () => {
  it('masks a password whatever case it is spelled in', () => {
    const masked = maskSecretAttributes({
      uid: 'jdoe',
      userPassword: 'cleartext-secret',
      UNICODEPWD: 'another-secret',
    });
    expect(masked.userPassword).to.equal('***');
    expect(masked.UNICODEPWD).to.equal('***');
    expect(masked.uid).to.equal('jdoe');
  });

  it('masks every attribute the list names', () => {
    const entry: Record<string, unknown> = {};
    for (const name of SECRET_ATTRIBUTES) entry[name] = 'secret';
    const masked = maskSecretAttributes(entry);
    for (const name of SECRET_ATTRIBUTES) expect(masked[name]).to.equal('***');
  });

  it('keeps non-secret values, arrays included, and does not mutate the input', () => {
    const entry = {
      cn: 'Jane',
      objectClass: ['top', 'inetOrgPerson'],
      userPassword: 'secret',
    };
    const masked = maskSecretAttributes(entry);
    expect(masked.cn).to.equal('Jane');
    expect(masked.objectClass).to.deep.equal(['top', 'inetOrgPerson']);
    expect(masked.userPassword).to.equal('***');
    // The original is left as it was
    expect(entry.userPassword).to.equal('secret');
  });

  it('serializes without exposing the password', () => {
    const json = JSON.stringify(
      maskSecretAttributes({ uid: 'jdoe', userPassword: 'cleartext-secret' })
    );
    expect(json).to.not.include('cleartext-secret');
  });
});

describe('isSecretAttribute', () => {
  it('matches a name case-insensitively and by its braced OID', () => {
    expect(isSecretAttribute('userPassword')).to.equal(true);
    expect(isSecretAttribute('USERPASSWORD')).to.equal(true);
    // userPassword by numeric OID, the form a client can send when the server
    // has not resolved it to the name.
    expect(isSecretAttribute('{2.16.840.1.113730.3.1.24}')).to.equal(true);
    // With an attribute option (a subtype): still the same attribute.
    expect(isSecretAttribute('userPassword;binary')).to.equal(true);
    // Surrounding whitespace does not hide it.
    expect(isSecretAttribute(' userPassword ')).to.equal(true);
    expect(isSecretAttribute('cn')).to.equal(false);
  });

  it('matches userPassword by its short OID, option or braces notwithstanding', () => {
    expect(isSecretAttribute('2.5.4.35')).to.equal(true);
    expect(isSecretAttribute('{2.5.4.35}')).to.equal(true);
    // The option may sit inside the braces: stripping the braces before the
    // option split keeps this from slipping past as a distinct attribute.
    expect(isSecretAttribute('{2.5.4.35;binary}')).to.equal(true);
    expect(isSecretAttribute('2.5.4.35;binary')).to.equal(true);
    // The LDAP password-policy history attribute, by name and by OID.
    expect(isSecretAttribute('pwdHistory')).to.equal(true);
    expect(isSecretAttribute('1.3.6.1.4.1.4203.1.3.4')).to.equal(true);
  });
});

describe('maskSecretChanges', () => {
  it('masks the values of a credential change and leaves the others', () => {
    const masked = maskSecretChanges([
      {
        operation: 'replace',
        modification: { type: 'userPassword', values: ['cleartext-secret'] },
      },
      { operation: 'replace', modification: { type: 'cn', values: ['Jane'] } },
    ]);
    expect(masked[0].modification.values).to.equal('***');
    expect(masked[1].modification.values).to.deep.equal(['Jane']);
    expect(JSON.stringify(masked)).to.not.include('cleartext-secret');
  });

  it('masks a password named by its braced OID', () => {
    const masked = maskSecretChanges([
      {
        operation: 'replace',
        modification: {
          type: '{2.16.840.1.113730.3.1.24}',
          values: ['s3cret'],
        },
      },
    ]);
    expect(masked[0].modification.values).to.equal('***');
  });

  it('masks a password carrying an attribute option', () => {
    const masked = maskSecretChanges([
      {
        operation: 'replace',
        modification: { type: 'userPassword;binary', values: ['s3cret'] },
      },
    ]);
    expect(masked[0].modification.values).to.equal('***');
  });
});

describe('secretValuesOf / secretValuesOfChanges', () => {
  it('collects the credential values of an entry, arrays included', () => {
    expect(
      secretValuesOf({
        uid: 'jdoe',
        userPassword: 'p1',
        pwdHistory: ['h1', 'h2'],
      }).sort()
    ).to.deep.equal(['h1', 'h2', 'p1']);
  });

  it('collects the credential values of a modification list', () => {
    expect(
      secretValuesOfChanges([
        { modification: { type: 'userPassword', values: ['p1'] } },
        { modification: { type: 'cn', values: ['Jane'] } },
      ])
    ).to.deep.equal(['p1']);
  });
});

describe('registerSecretAttributes', () => {
  it('extends the mask to a registered deployment attribute', () => {
    expect(isSecretAttribute('customCredAttr')).to.equal(false);
    registerSecretAttributes(['customCredAttr']);
    expect(isSecretAttribute('customCredAttr')).to.equal(true);
    expect(isSecretAttribute('customCredAttr;binary')).to.equal(true);
    const masked = maskSecretChanges([
      {
        operation: 'replace',
        modification: { type: 'customCredAttr', values: ['x'] },
      },
    ]);
    expect(masked[0].modification.values).to.equal('***');
  });
});

describe('redactSecretValues', () => {
  it('masks every occurrence of a known secret and is a no-op without one', () => {
    expect(
      redactSecretValues(
        "constraint violation: 'cleartext-secret' is too short",
        ['cleartext-secret']
      )
    ).to.not.include('cleartext-secret');
    const untouched = 'entry already exists';
    expect(redactSecretValues(untouched, [])).to.equal(untouched);
  });
});
