/**
 * How the relying party authenticates to the provider's token endpoint:
 * client_secret_basic, client_secret_post, client_secret_jwt and
 * private_key_jwt. See `docs/usage/plugins/auth/oidc.md`.
 */
import { generateKeyPairSync, KeyObject } from 'crypto';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { expect } from 'chai';
import nock from 'nock';
import { jwtVerify } from 'jose';

import { DM } from '../../../src/bin';
import OpenIDConnect from '../../../src/plugins/auth/openidconnect';
import {
  build,
  login,
  SECRET,
  SESSION_SECRET,
} from '../../helpers/oidcProvider';

const SERVER = 'https://auth.example.com';
const BASE_URL = 'https://app.example.com';

/** A plugin built from explicit settings, without a provider */
const plugin = async (
  settings: Record<string, unknown> = {}
): Promise<OpenIDConnect> => {
  const dm = new DM();
  await dm.ready;
  Object.assign(dm.config, {
    oidc_server: SERVER,
    oidc_client_id: 'client',
    oidc_client_secret: SECRET,
    oidc_session_secret: [SESSION_SECRET],
    base_url: BASE_URL,
    ...settings,
  });
  return new OpenIDConnect(dm);
};

describe('OpenID Connect client authentication', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pkcs1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const sec1 = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .privateKey.export({ type: 'sec1', format: 'pem' })
    .toString();
  const ecPem = generateKeyPairSync('ec', { namedCurve: 'P-384' })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  const shortRsa = `-----BEGIN PRIVATE KEY-----
MIICdwIBADANBgkqhkiG9w0BAQEFAASCAmEwggJdAgEAAoGBALoG7aOC2Hoshl/8
X4efvBQ37a6pxTqOUJyIusiux7xtKePrHAiOobp1/ze7AzjPTSPhfgwumF1HT245
1X93v+fjjkyZMR1oqV+M4YHFITDc87iep3QOmPybMzS3LG+ZTIVNfu2bXTd0wzLC
epBsYW+a9Z6NQuPtQ2HmHnqs8IwbAgMBAAECgYEArANsCh4bfh1dw7Phwc76Yte0
eCWTsimWcKgdzyOOnbVzXsUwDtmUwo4JiMbsm8NUWTFRFIKhcN9Xm1zvBgb88yNo
ttPPF3x6RnI1FdExWFvcHDkZYBJJZkojbSCXBoIG98ZdclaHVywaVwAwoyILXFqt
NIYmHg2GwZQ48CpOXEECQQDldWFJOui+qZethofBIHtDd+pqvzByWuCpzJpZSP0j
HsmsSMv9Gh/dkDUCNOZ7QEWM59MNoRKgUe5eIckTPeKlAkEAz4t54D41slbTRsEb
LRn7VMri5bcE8C8ipz8Za6AqEUa74Kg4t6tLAzyTdDND3lh+e+qEEyNFGhg351Av
AFc3vwJARUSSAdFOwX/g0flysdJkY5GnqmHc9iiI+blSPvHRuPBqYR/4tIdWZ0RJ
PElL6pkUZdz10X92Z/9Tvgbk9HISIQJALrxz14FqyhwvO5GkswVUyYVejugl3ohe
v1bAPLI2hulsyWxYSVPzcmkjs1kQAXPgF7t5vm2E1Bl8DUTLMMJzNQJBAM8E4vBw
2TNLQk+Kwit1ccZIZZrbTWM4P7jerheAsAohGwR/eRND9gRehorw1bnoWWm3gwVS
MmRZooeNuSLFsrw=
-----END PRIVATE KEY-----`;

  describe('configuration', () => {
    it('keeps client_secret_basic by default', async () => {
      const config = (await plugin()).buildConfig();
      expect(config.clientAuthMethod).to.equal('client_secret_basic');
      expect(config.clientSecret).to.equal(SECRET);
      expect(config.clientAssertionSigningKey).to.be.undefined;
    });

    it('passes client_secret_post through', async () => {
      const config = (
        await plugin({ oidc_client_auth_method: 'client_secret_post' })
      ).buildConfig();
      expect(config.clientAuthMethod).to.equal('client_secret_post');
      expect(config.clientSecret).to.equal(SECRET);
    });

    it('passes client_secret_jwt through', async () => {
      const config = (
        await plugin({ oidc_client_auth_method: 'client_secret_jwt' })
      ).buildConfig();
      expect(config.clientAuthMethod).to.equal('client_secret_jwt');
      expect(config.clientSecret).to.equal(SECRET);
    });

    it('passes a PEM key and its algorithm for private_key_jwt', async () => {
      const config = (
        await plugin({
          oidc_client_auth_method: 'private_key_jwt',
          oidc_client_secret: '',
          oidc_client_assertion_signing_key: pem,
          oidc_client_assertion_signing_alg: 'RS256',
        })
      ).buildConfig();
      expect(config.clientAuthMethod).to.equal('private_key_jwt');
      expect(config.clientSecret).to.be.undefined;
      expect(config.clientAssertionSigningKey).to.be.instanceOf(KeyObject);
      expect(
        (config.clientAssertionSigningKey as KeyObject).asymmetricKeyType
      ).to.equal('rsa');
      expect(config.clientAssertionSigningAlg).to.equal('RS256');
    });

    it('takes the algorithm a JWK names', async () => {
      const jwk = {
        ...privateKey.export({ format: 'jwk' }),
        alg: 'RS256',
      };
      const config = (
        await plugin({
          oidc_client_auth_method: 'private_key_jwt',
          oidc_client_secret: '',
          oidc_client_assertion_signing_key: JSON.stringify(jwk),
        })
      ).buildConfig();
      expect(config.clientAssertionSigningKey).to.be.instanceOf(KeyObject);
      expect(config.clientAssertionSigningAlg).to.equal('RS256');
    });

    for (const [settings, message] of [
      [
        { oidc_client_auth_method: 'private_key_jwt' },
        'requires --oidc-client-assertion-signing-key',
      ],
      [
        {
          oidc_client_assertion_signing_key: pem,
          oidc_client_assertion_signing_alg: 'RS256',
        },
        'only for --oidc-client-auth-method private_key_jwt',
      ],
      [
        {
          oidc_client_auth_method: 'private_key_jwt',
          oidc_client_assertion_signing_key: pem,
          oidc_client_assertion_signing_key_file: '/tmp/key.pem',
          oidc_client_assertion_signing_alg: 'RS256',
        },
        'are exclusive',
      ],
      [
        {
          oidc_client_auth_method: 'private_key_jwt',
          oidc_client_assertion_signing_key: 'not a key',
          oidc_client_assertion_signing_alg: 'RS256',
        },
        'is not an unencrypted PEM private key',
      ],
      [
        {
          oidc_client_auth_method: 'private_key_jwt',
          oidc_client_assertion_signing_key: pem,
          oidc_client_assertion_signing_alg: 'ES256',
        },
        'not ec as ES256 requires',
      ],
      [
        {
          oidc_client_auth_method: 'private_key_jwt',
          oidc_client_assertion_signing_key: pem,
          oidc_client_assertion_signing_alg: 'HS256',
        },
        'refused',
      ],
      [
        {
          oidc_client_auth_method: 'private_key_jwt',
          oidc_client_assertion_signing_key: ecPem,
          oidc_client_assertion_signing_alg: 'ES256',
        },
        'uses curve secp384r1, not prime256v1',
      ],
      [
        {
          oidc_client_auth_method: 'private_key_jwt',
          oidc_client_assertion_signing_key: shortRsa,
          oidc_client_assertion_signing_alg: 'RS256',
        },
        'is a 1024-bit RSA key; RS256 needs at least 2048 bits',
      ],
      [
        {
          oidc_client_auth_method: 'client_secret_post',
          oidc_client_secret: '',
        },
        'Missing config parameter oidc_client_secret',
      ],
    ] as Array<[Record<string, unknown>, string]>) {
      it(`refuses ${message}`, async () => {
        let error: unknown;
        try {
          await plugin(settings);
        } catch (err) {
          error = err;
        }
        expect(String(error)).to.include(message);
      });
    }
  });

  describe('token endpoint', () => {
    afterEach(() => nock.cleanAll());

    const issuer = (name: string): string => `http://oidc-${name}.example.test`;

    it('posts the client secret with client_secret_post', async () => {
      const where = issuer('post');
      const request = await build(where, false, undefined, undefined, {
        oidc_client_auth_method: 'client_secret_post',
      });
      let seen: { authorization?: string; body?: URLSearchParams } = {};
      await login(request, where, {}, undefined, (headers, body) => {
        seen = {
          authorization: headers.get('authorization') ?? undefined,
          body,
        };
      });

      expect(seen.authorization).to.be.undefined;
      expect(seen.body?.get('client_id')).to.equal('client');
      expect(seen.body?.get('client_secret')).to.equal(SECRET);
    });

    it('sends Basic credentials by default', async () => {
      const where = issuer('basic');
      const request = await build(where, false);
      let seen: { authorization?: string; body?: URLSearchParams } = {};
      await login(request, where, {}, undefined, (headers, body) => {
        seen = {
          authorization: headers.get('authorization') ?? undefined,
          body,
        };
      });

      expect(seen.authorization).to.match(/^Basic /);
      expect(seen.body?.get('client_id')).to.be.null;
      expect(seen.body?.get('client_secret')).to.be.null;
    });

    it('converts a PKCS#1 key before the library reads it', async () => {
      const where = issuer('pkcs1');
      const request = await build(where, false, undefined, undefined, {
        oidc_client_auth_method: 'private_key_jwt',
        oidc_client_secret: '',
        oidc_client_assertion_signing_key: pkcs1,
        oidc_client_assertion_signing_alg: 'RS256',
      });
      const { cookie } = await login(request, where);
      expect(cookie).to.include('appSession=');
    });

    it('converts a SEC1 key before the library reads it', async () => {
      const where = issuer('sec1');
      const request = await build(where, false, undefined, undefined, {
        oidc_client_auth_method: 'private_key_jwt',
        oidc_client_secret: '',
        oidc_client_assertion_signing_key: sec1,
        oidc_client_assertion_signing_alg: 'ES256',
      });
      const { cookie } = await login(request, where);
      expect(cookie).to.include('appSession=');
    });

    it('signs the assertion with the client secret for client_secret_jwt', async () => {
      const where = issuer('jwt');
      const request = await build(where, false, undefined, undefined, {
        oidc_client_auth_method: 'client_secret_jwt',
      });
      let seen: { authorization?: string; body?: URLSearchParams } = {};
      await login(request, where, {}, undefined, (headers, body) => {
        seen = {
          authorization: headers.get('authorization') ?? undefined,
          body,
        };
      });

      expect(seen.authorization).to.be.undefined;
      expect(seen.body?.get('client_id')).to.equal('client');
      expect(seen.body?.get('client_secret')).to.be.null;
      expect(seen.body?.get('client_assertion_type')).to.equal(
        'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
      );
      const assertion = seen.body?.get('client_assertion') ?? '';
      const { payload, protectedHeader } = await jwtVerify(
        assertion,
        new TextEncoder().encode(SECRET)
      );
      expect(protectedHeader.alg).to.equal('HS256');
      expect(payload.iss).to.equal('client');
      expect(payload.sub).to.equal('client');
      expect(payload.aud).to.equal(where);
    });

    it('signs the assertion with the private key for private_key_jwt', async () => {
      const where = issuer('key');
      const request = await build(where, false, undefined, undefined, {
        oidc_client_auth_method: 'private_key_jwt',
        oidc_client_secret: '',
        oidc_client_assertion_signing_key: pem,
        oidc_client_assertion_signing_alg: 'RS256',
      });
      let seen: { authorization?: string; body?: URLSearchParams } = {};
      await login(request, where, {}, undefined, (headers, body) => {
        seen = {
          authorization: headers.get('authorization') ?? undefined,
          body,
        };
      });

      expect(seen.authorization).to.be.undefined;
      expect(seen.body?.get('client_secret')).to.be.null;
      const assertion = seen.body?.get('client_assertion') ?? '';
      const { payload, protectedHeader } = await jwtVerify(
        assertion,
        publicKey as KeyObject
      );
      expect(protectedHeader.alg).to.equal('RS256');
      expect(payload.iss).to.equal('client');
      expect(payload.sub).to.equal('client');
      expect(payload.aud).to.equal(where);
    });

    it('loads the signing key from a file', async () => {
      const where = issuer('file');
      const file = join(mkdtempSync(join(tmpdir(), 'oidc-key-')), 'key.pem');
      writeFileSync(file, pem);
      const request = await build(where, false, undefined, undefined, {
        oidc_client_auth_method: 'private_key_jwt',
        oidc_client_secret: '',
        oidc_client_assertion_signing_key_file: file,
        oidc_client_assertion_signing_alg: 'RS256',
      });
      const { cookie } = await login(request, where);
      expect(cookie).to.include('appSession=');
    });
  });
});
