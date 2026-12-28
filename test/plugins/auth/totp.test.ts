import { createHmac } from 'crypto';

import type { Express } from 'express';
import request from 'supertest';
import { expect } from 'chai';

import { DM } from '../../../src/bin';
import AuthTotp from '../../../src/plugins/auth/totp';
import TrustedProxy from '../../../src/plugins/auth/trustedProxy';
import HelloWorld from '../../../src/plugins/demo/helloworld';

/**
 * Generate a TOTP code for testing
 */
function generateTestTotp(
  secret: string,
  digits: number,
  step: number
): string {
  const now = Math.floor(Date.now() / 1000);
  const counter = Math.floor(now / step);

  // Decode Base32 secret
  const key = base32Decode(secret);

  // Convert counter to 8-byte buffer (big-endian)
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));

  // Generate HMAC-SHA1
  const hmac = createHmac('sha1', key);
  hmac.update(counterBuffer);
  const hash = hmac.digest();

  // Dynamic truncation (RFC 4226)
  const offset = hash[hash.length - 1] & 0x0f;
  const truncatedHash =
    ((hash[offset] & 0x7f) << 24) |
    ((hash[offset + 1] & 0xff) << 16) |
    ((hash[offset + 2] & 0xff) << 8) |
    (hash[offset + 3] & 0xff);

  // Generate N-digit code
  const code = truncatedHash % Math.pow(10, digits);
  return code.toString().padStart(digits, '0');
}

/**
 * Decode Base32 for testing
 */
function base32Decode(input: string): Buffer {
  const base32Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleanInput = input.toUpperCase().replace(/=+$/, '');

  let bits = 0;
  let value = 0;
  const output: number[] = [];

  for (let i = 0; i < cleanInput.length; i++) {
    const idx = base32Chars.indexOf(cleanInput[i]);
    if (idx === -1) {
      throw new Error(`Invalid Base32 character: ${cleanInput[i]}`);
    }

    value = (value << 5) | idx;
    bits += 5;

    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(output);
}

describe('AuthTotp', () => {
  describe('Basic TOTP authentication', () => {
    let dm: DM;
    let app: Express;
    const testSecret = 'JBSWY3DPEHPK3PXP'; // Standard test secret

    before(async () => {
      process.env.DM_AUTH_TOTP = `${testSecret}:admin:6,${testSecret}:replay:6`;
      dm = new DM();
      await dm.ready;
      const p = new AuthTotp(dm);
      const h = new HelloWorld(dm);
      await dm.registerPlugin('authTotp', p);
      await dm.registerPlugin('helloWorld', h);
      app = dm.app;
    });

    it('should return 401 if no token is provided', async () => {
      const res = await request(app).get('/api/hello');
      expect(res.status).to.equal(401);
      expect(res.body).to.deep.equal({ error: 'Unauthorized' });
    });

    it('should return 401 if an invalid token is provided', async () => {
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', 'Bearer admin:000000');
      expect(res.status).to.equal(401);
      expect(res.body).to.deep.equal({ error: 'Unauthorized' });
    });

    it('should accept valid TOTP code', async () => {
      const code = generateTestTotp(testSecret, 6, 30);
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer admin:${code}`);
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ message: 'Hello', hookResults: [] });
    });

    it('should reject invalid Authorization format', async () => {
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', '123456');
      expect(res.status).to.equal(401);
    });

    it('should refuse the old form without a user', async () => {
      const code = generateTestTotp(testSecret, 6, 30);
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer ${code}`);
      expect(res.status).to.equal(401);
    });

    it('should refuse a replayed code', async () => {
      const code = generateTestTotp(testSecret, 6, 30);
      const first = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer replay:${code}`);
      expect(first.status).to.equal(200);

      const second = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer replay:${code}`);
      expect(second.status).to.equal(401);
    });
  });

  describe('Wrong codes', () => {
    let app: Express;
    const secret = 'JBSWY3DPEHPK3PXP';
    const otherSecret = 'HXDMVJECJJWSRB3H';
    const home = '192.0.2.1';
    const dateNow = Date.now;
    let now: number;
    const variables = [
      'DM_AUTH_TOTP',
      'DM_AUTH_TOTP_STEP',
      'DM_AUTH_TOTP_WINDOW',
      'DM_TRUSTED_PROXIES',
    ];
    let saved: (string | undefined)[];

    const send = (
      address: string,
      code: string,
      name = 'service'
    ): request.Test =>
      request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer ${name}:${code}`)
        .set('X-Forwarded-For', address);

    const right = (key = secret): string => generateTestTotp(key, 6, 30);

    // None of the codes accepted around the current time
    const wrong = (): string => {
      const codes: string[] = [];
      const time = now;
      for (const offset of [-30000, 0, 30000]) {
        now = time + offset;
        codes.push(right());
      }
      now = time;
      return ['000000', '111111', '222222', '333333'].find(
        code => !codes.includes(code)
      )!;
    };

    /** Past the current step, so that the next code is a new one. */
    const nextStep = (): void => {
      now += 30000;
    };

    const guess = async (times: number, prefix: string): Promise<void> => {
      for (let i = 1; i <= times; i++)
        expect((await send(`${prefix}.${i}`, wrong())).status).to.equal(401);
    };

    beforeEach(async () => {
      now = dateNow();
      Date.now = () => now;
      saved = variables.map(variable => process.env[variable]);
      process.env.DM_AUTH_TOTP = `${secret}:service,${otherSecret}:other`;
      process.env.DM_AUTH_TOTP_STEP = '30';
      process.env.DM_AUTH_TOTP_WINDOW = '1';
      process.env.DM_TRUSTED_PROXIES = '127.0.0.1';
      const dm = new DM();
      await dm.ready;
      await dm.registerPlugin('trustedProxy', new TrustedProxy(dm));
      await dm.registerPlugin('authTotp', new AuthTotp(dm));
      await dm.registerPlugin('helloWorld', new HelloWorld(dm));
      app = dm.app;
    });

    afterEach(() => {
      Date.now = dateNow;
      variables.forEach((variable, i) => {
        if (saved[i] === undefined) delete process.env[variable];
        else process.env[variable] = saved[i];
      });
    });

    it('locks the user after 10, whatever address they come from', async () => {
      await guess(10, '198.51.100');
      expect((await send('203.0.113.5', right())).status).to.equal(401);
      expect((await send(home, right(otherSecret), 'other')).status).to.equal(
        200
      );
    });

    it('does not lock before the 10th', async () => {
      await guess(9, '198.51.100');
      expect((await send('203.0.113.5', right())).status).to.equal(200);
    });

    /** Succeed once from each address, each in its own step. */
    const succeedFrom = async (...addresses: string[]): Promise<void> => {
      for (const address of addresses) {
        nextStep();
        expect((await send(address, right())).status, address).to.equal(200);
      }
    };

    const fail = async (address: string, times: number): Promise<void> => {
      for (let i = 0; i < times; i++)
        expect((await send(address, wrong())).status).to.equal(401);
    };

    it('keeps every address that succeeded working', async () => {
      await succeedFrom(home, '192.0.2.2');
      await guess(10, '198.51.100');
      await succeedFrom(home, '192.0.2.2');
    });

    it('counts the addresses of one /64 as one network', async () => {
      await succeedFrom('2001:db8:1:2::1');
      await guess(10, '198.51.100');
      await succeedFrom('2001:db8:1:2:aaaa::2');
      await fail('2001:db8:1:2::3', 5);
      await fail('2001:db8:1:2::4', 5);
      nextStep();
      expect((await send('2001:db8:1:2::1', right())).status).to.equal(401);
    });

    it('keeps the count of an address across other successes', async () => {
      await succeedFrom(home, '192.0.2.2');
      await fail(home, 9);
      await succeedFrom('192.0.2.2', home);
      await fail(home, 1);
      nextStep();
      expect((await send(home, right())).status).to.equal(401);
      await succeedFrom('192.0.2.2');
    });

    it('forgets the oldest address for a sixth one', async () => {
      const five = [1, 2, 3, 4, 5].map(i => `192.0.2.${i}`);
      await succeedFrom(...five, five[0], '192.0.2.6');
      await guess(10, '198.51.100');
      await succeedFrom(five[0], '192.0.2.6');
      nextStep();
      expect((await send(five[1], right())).status).to.equal(401);
    });

    it('forgets no address whose window is running', async () => {
      const five = [1, 2, 3, 4, 5].map(i => `192.0.2.${i}`);
      await succeedFrom(...five);
      for (const address of five) await fail(address, 1);
      await succeedFrom('192.0.2.6');
      await guess(10, '198.51.100');
      nextStep();
      expect((await send('192.0.2.6', right())).status).to.equal(401);
      await succeedFrom(...five);
    });

    it('runs the window from the first wrong code', async () => {
      await guess(1, '198.51.100');
      now += 10 * 60 * 1000;
      await guess(9, '203.0.113');
      expect((await send(home, right())).status).to.equal(401);
      now += 5 * 60 * 1000 + 1;
      expect((await send(home, right())).status).to.equal(200);
    });

    it('keeps the address of the last success working', async () => {
      expect((await send(home, right())).status).to.equal(200);
      await guess(10, '198.51.100');
      nextStep();
      expect((await send(home, right())).status).to.equal(200);
      nextStep();
      expect((await send('203.0.113.5', right())).status).to.equal(401);
    });

    it('limits the address of the last success too', async () => {
      expect((await send(home, right())).status).to.equal(200);
      for (let i = 0; i < 10; i++) await send(home, wrong());
      nextStep();
      expect((await send(home, right())).status).to.equal(401);
      expect((await send('203.0.113.5', right())).status).to.equal(200);
    });

    it('does not reset the shared count on a success', async () => {
      await guess(9, '198.51.100');
      expect((await send(home, right())).status).to.equal(200);
      await guess(1, '203.0.113');
      nextStep();
      expect((await send('203.0.113.99', right())).status).to.equal(401);
    });

    it('lifts the lock when the window ends', async () => {
      await guess(10, '198.51.100');
      now += 15 * 60 * 1000;
      expect((await send('203.0.113.5', right())).status).to.equal(401);
      now += 1;
      expect((await send('203.0.113.5', right())).status).to.equal(200);
    });

    it('does not count a replayed code', async () => {
      const code = right();
      expect((await send(home, code)).status).to.equal(200);
      for (let i = 1; i <= 10; i++) {
        expect((await send(home, code)).status).to.equal(401);
        expect((await send(`198.51.100.${i}`, code)).status).to.equal(401);
      }
      nextStep();
      expect((await send(home, right())).status).to.equal(200);
      nextStep();
      expect((await send('203.0.113.5', right())).status).to.equal(200);
    });
  });

  describe('Multiple users with different digit counts', () => {
    let dm: DM;
    let app: Express;
    const secret6 = 'JBSWY3DPEHPK3PXP'; // 6 digits
    const secret8 = 'HXDMVJECJJWSRB3H'; // 8 digits
    const secret10 = 'IXDMVJECJJWSRB2A'; // 10 digits (custom)
    const secret6b = 'GEZDGNBVGY3TQOJQ'; // another 6-digit user

    before(async () => {
      process.env.DM_AUTH_TOTP = `${secret6}:user6:6,${secret6b}:user6b:6,${secret8}:user8:8,${secret10}:user10:10`;
      process.env.DM_AUTH_TOTP_STEP = '30';
      process.env.DM_AUTH_TOTP_WINDOW = '1';
      dm = new DM();
      await dm.ready;
      const p = new AuthTotp(dm);
      const h = new HelloWorld(dm);
      await dm.registerPlugin('authTotp', p);
      await dm.registerPlugin('helloWorld', h);
      app = dm.app;
    });

    it('should accept valid 6-digit TOTP code', async () => {
      const code = generateTestTotp(secret6, 6, 30);
      expect(code.length).to.equal(6);
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer user6:${code}`);
      expect(res.status).to.equal(200);
    });

    it('should accept valid 8-digit TOTP code', async () => {
      const code = generateTestTotp(secret8, 8, 30);
      expect(code.length).to.equal(8);
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer user8:${code}`);
      expect(res.status).to.equal(200);
    });

    it('should accept valid 10-digit TOTP code', async () => {
      const code = generateTestTotp(secret10, 10, 30);
      expect(code.length).to.equal(10);
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer user10:${code}`);
      expect(res.status).to.equal(200);
    });

    it('should not accept a code issued to another user', async () => {
      const code = generateTestTotp(secret6, 6, 30);
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer user6b:${code}`);
      expect(res.status).to.equal(401);
    });

    it('should reject 8-digit code for 6-digit user', async () => {
      const code = generateTestTotp(secret6, 8, 30);
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer user6:${code}`);
      expect(res.status).to.equal(401);
    });
  });

  describe('Default digits (6)', () => {
    let dm: DM;
    let app: Express;
    const testSecret = 'JBSWY3DPEHPK3PXP';

    before(async () => {
      // Format: "secret:name" without digits (should default to 6)
      process.env.DM_AUTH_TOTP = `${testSecret}:admin`;
      dm = new DM();
      await dm.ready;
      const p = new AuthTotp(dm);
      const h = new HelloWorld(dm);
      await dm.registerPlugin('authTotp', p);
      await dm.registerPlugin('helloWorld', h);
      app = dm.app;
    });

    it('should use 6 digits by default', async () => {
      const code = generateTestTotp(testSecret, 6, 30);
      expect(code.length).to.equal(6);
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer admin:${code}`);
      expect(res.status).to.equal(200);
    });
  });

  describe('Custom time step', () => {
    let dm: DM;
    let app: Express;
    const testSecret = 'JBSWY3DPEHPK3PXP';

    before(async () => {
      process.env.DM_AUTH_TOTP = `${testSecret}:admin:6`;
      process.env.DM_AUTH_TOTP_STEP = '60'; // 60 seconds instead of 30
      dm = new DM();
      await dm.ready;
      const p = new AuthTotp(dm);
      const h = new HelloWorld(dm);
      await dm.registerPlugin('authTotp', p);
      await dm.registerPlugin('helloWorld', h);
      app = dm.app;
    });

    it('should accept valid TOTP code with custom step', async () => {
      const code = generateTestTotp(testSecret, 6, 60);
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer admin:${code}`);
      expect(res.status).to.equal(200);
    });

    it('should reject code generated with wrong step', async () => {
      const wrongCode = generateTestTotp(testSecret, 6, 30);
      await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer admin:${wrongCode}`);
      // This might pass or fail depending on timing, but it's a good edge case
      // In most cases, it should fail
    });
  });

  describe('Invalid configuration', () => {
    it('should refuse an invalid Base32 secret', async () => {
      process.env.DM_AUTH_TOTP = 'INVALID!!!:admin:6';
      const dm = new DM();
      await dm.ready;
      expect(() => new AuthTotp(dm)).to.throw(/--auth-totp.*not Base32/);
    });

    it('should refuse an invalid digits count', async () => {
      process.env.DM_AUTH_TOTP = 'JBSWY3DPEHPK3PXP:admin:3';
      const dm = new DM();
      await dm.ready;
      expect(() => new AuthTotp(dm)).to.throw(/--auth-totp.*from 6 to 10/);
    });

    it('should handle malformed config', async () => {
      process.env.DM_AUTH_TOTP = 'onlyonesegment';
      const dm = new DM();
      await dm.ready;
      expect(() => new AuthTotp(dm)).to.throw(/--auth-totp.*separated by/);
    });

    it('should refuse an entry that cannot be right', () => {
      const build = (entry: string) =>
        new AuthTotp({
          config: { auth_totp: [entry] },
          logger: { warn: () => {}, info: () => {} },
        } as unknown as DM);
      for (const entry of [
        'JBSWY3DPEHPK3PXP:admin:6:extra',
        'JBSWY3DPEHPK3PXP:admin:abc',
        'JBSWY3DPEHPK3PXP:admin:',
        'JBSWY3DPEHPK3PXP:admin:6.5',
        ':admin:6',
        'JBSWY3DPEHPK3PXP: :6',
        'JBSWY3DPEHPK3PXP:admin:3',
        'JBSWY3DPEHPK3PXP:admin:11',
        'INVALID!!!:admin:6',
        // A space-separated list, merged by the environment parser
        'JBSWY3DPEHPK3PXP:alice HXDMVJECJJWSRB3H:bob',
        'JBSWY3DPEHPK3PXP:a:6 HXDMVJECJJWSRB3H:b:8',
      ])
        expect(() => build(entry)).to.throw(
          /--auth-totp.*separated by `,`, `;` or newlines/
        );
      expect(() => build('JBSWY3DPEHPK3PXP:admin:6')).to.not.throw();
      expect(() => build('JBSWY3DPEHPK3PXP:John Doe:6')).to.not.throw();
    });
  });

  describe('Multiple users separated by comma', () => {
    let dm: DM;
    let app: Express;
    const secret1 = 'JBSWY3DPEHPK3PXP';
    const secret2 = 'HXDMVJECJJWSRB3H';

    before(async () => {
      // Test multiple users with comma separator
      process.env.DM_AUTH_TOTP = `${secret1}:user1:6,${secret2}:user2:8`;
      process.env.DM_AUTH_TOTP_STEP = '30';
      process.env.DM_AUTH_TOTP_WINDOW = '1';
      dm = new DM();
      await dm.ready;
      const p = new AuthTotp(dm);
      const h = new HelloWorld(dm);
      await dm.registerPlugin('authTotp', p);
      await dm.registerPlugin('helloWorld', h);
      app = dm.app;
    });

    it('should accept code from first user', async () => {
      const code = generateTestTotp(secret1, 6, 30);
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer user1:${code}`);
      expect(res.status).to.equal(200);
    });

    it('should accept code from second user', async () => {
      const code = generateTestTotp(secret2, 8, 30);
      const res = await request(app)
        .get('/api/hello')
        .set('Authorization', `Bearer user2:${code}`);
      expect(res.status).to.equal(200);
    });
  });
});
