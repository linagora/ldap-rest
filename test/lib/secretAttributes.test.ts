/**
 * The mask used before an entry is written to the logs keeps credential
 * material out of them (GHSA-6wcq-3p3f-jq5r), whatever case the attribute is
 * spelled in, and leaves every other value untouched.
 */
import { expect } from 'chai';

import {
  SECRET_ATTRIBUTES,
  maskSecretAttributes,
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
