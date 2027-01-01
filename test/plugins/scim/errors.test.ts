import { expect } from 'chai';

import {
  ScimError,
  scimErrorFromException,
} from '../../../src/plugins/scim/errors';
import { setDebug } from '../../../src/lib/expressFormatedResponses';
import {
  BadRequestError,
  ConflictError,
  HttpError,
} from '../../../src/lib/errors';

const withCode = <T extends Error>(err: T, code: number): T =>
  Object.assign(err, { code });

describe('SCIM errors from LDAP refusals', () => {
  it('should name a schema refusal answered 400 by ldapActions an invalid value', () => {
    const body = scimErrorFromException(
      withCode(new BadRequestError('mailQuota: attribute type undefined'), 17)
    );
    expect(body).to.include({ status: '400', scimType: 'invalidValue' });
    expect(body.detail).to.match(/mailQuota/);
  });

  it('should translate a bare schema refusal the same way', () => {
    const body = scimErrorFromException(
      withCode(new Error('mail: value #0 invalid per syntax'), 21)
    );
    expect(body).to.include({ status: '400', scimType: 'invalidValue' });
  });

  it('should leave the other HTTP errors as they are', () => {
    expect(
      scimErrorFromException(withCode(new ConflictError('held'), 65))
    ).to.not.have.property('scimType');
    expect(
      scimErrorFromException(new BadRequestError('bad'))
    ).to.not.have.property('scimType');
    expect(scimErrorFromException(new HttpError('down', 503)).status).to.equal(
      '503'
    );
  });

  it('should keep a failure that is not a refusal a 500', () => {
    const body = scimErrorFromException(withCode(new Error('other'), 80));
    expect(body.status).to.equal('500');
  });

  it('should read the status of an HTTP error wrapped as a cause', () => {
    const body = scimErrorFromException(
      new Error('Failed to add: ConflictError: held', {
        cause: new ConflictError('held'),
      })
    );
    expect(body).to.include({
      status: '409',
      detail: 'Failed to add: ConflictError: held',
    });
    expect(body).to.not.have.property('scimType');
  });

  it('should name a wrapped schema refusal an invalid value', () => {
    const body = scimErrorFromException(
      new Error('Failed to add', {
        cause: withCode(new BadRequestError('mail: invalid'), 17),
      })
    );
    expect(body).to.include({ status: '400', scimType: 'invalidValue' });
  });
});

describe('SCIM 5xx answers', () => {
  const secret = 'connect ECONNREFUSED 10.0.0.1:389';
  const faults = [
    new Error(secret),
    new HttpError(secret, 503),
    new ScimError(500, secret),
    new Error('Failed to add', { cause: new HttpError(secret, 502) }),
  ];

  afterEach(() => setDebug(false));

  it('should not name the failure', () => {
    setDebug(false);
    for (const fault of faults)
      expect(scimErrorFromException(fault).detail).to.equal(
        'An error occurred'
      );
  });

  it('should name it under --debug', () => {
    setDebug(true);
    expect(scimErrorFromException(new HttpError(secret, 503))).to.include({
      status: '503',
      detail: secret,
    });
    expect(scimErrorFromException(new Error(secret)).detail).to.equal(secret);
  });

  it('should keep the message of a 4xx', () => {
    setDebug(false);
    expect(
      scimErrorFromException(new BadRequestError('bad value')).detail
    ).to.equal('bad value');
  });
});
