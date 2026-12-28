import { expect } from 'chai';
import request from 'supertest';
import type { Express, Request, Response } from 'express';

import { DM } from '../../../src/bin';
import type { ChainedHook, Hooks } from '../../../src/hooks';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import RateLimit from '../../../src/plugins/auth/rateLimit';
import TrustedProxy from '../../../src/plugins/auth/trustedProxy';

// Simple auth plugin that accepts "valid-token" and rejects others
class TestAuthPlugin extends AuthBase {
  name = 'testAuth';

  // Set in api(): registering the plugin is what reads its hooks
  hooks: Hooks = {};

  // An authentication round trip takes time; delaying the answer lets parallel
  // attempts be in flight together, as they are against a real authenticator.
  delayMs = 0;

  authMethod(req: DmRequest, res: Response, next: () => void): void {
    const answer = (): void => {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (token === 'valid-token') {
        next();
      } else {
        res.status(401).json({ error: 'Unauthorized' });
      }
    };
    if (this.delayMs > 0) setTimeout(answer, this.delayMs);
    else answer();
  }

  api(app: Express): void {
    // Threaded on, as `afterAuth` does. The tuple is declared rather than
    // written out, so that its type is not inferred from the plugin's own
    // express types, which chai's `supertest` brings in a second copy of.
    this.hooks = {
      afterAuth: (args: Parameters<ChainedHook<[Request, Response]>>[0]) => [
        args[0],
        args[1],
      ],
    };
    // Call parent to set up beforeAuth/afterAuth hooks
    super.api(app);

    // Add our test route
    app.get('/api/test', (req: Request, res: Response) => {
      res.json({ message: 'Success' });
    });
  }
}

describe('Rate Limit Plugin', () => {
  let dm: DM;
  let app: Express;
  let auth: TestAuthPlugin;

  beforeEach(async () => {
    process.env.DM_RATE_LIMIT_WINDOW_MS = '60000'; // 1 minute
    process.env.DM_RATE_LIMIT_MAX = '5'; // 5 attempts max
    process.env.DM_TRUSTED_PROXIES = '127.0.0.1';

    dm = new DM();
    await dm.ready;

    const trustedProxy = new TrustedProxy(dm);
    const rateLimit = new RateLimit(dm);
    auth = new TestAuthPlugin(dm);

    await dm.registerPlugin('trustedProxy', trustedProxy);
    await dm.registerPlugin('rateLimit', rateLimit);
    await dm.registerPlugin('testAuth', auth);

    app = dm.app;
  });

  afterEach(() => {
    delete process.env.DM_TRUSTED_PROXIES;
  });

  it('should allow requests with valid token', async () => {
    const response = await request(app)
      .get('/api/test')
      .set('Authorization', 'Bearer valid-token');

    expect(response.status).to.equal(200);
    expect(response.body.message).to.equal('Success');
  });

  it('should reject requests without valid token', async () => {
    const response = await request(app)
      .get('/api/test')
      .set('Authorization', 'Bearer invalid-token');

    expect(response.status).to.equal(401);
    expect(response.body.error).to.equal('Unauthorized');
  });

  it('should not rate-limit successful requests', async () => {
    // Make 10 successful requests (more than the limit of 5)
    for (let i = 0; i < 10; i++) {
      const response = await request(app)
        .get('/api/test')
        .set('Authorization', 'Bearer valid-token');

      expect(response.status).to.equal(200);
      expect(response.body.message).to.equal('Success');
    }
  });

  it('should rate-limit after multiple failed auth attempts', async () => {
    // Make 5 failed attempts (the max limit)
    for (let i = 0; i < 5; i++) {
      const response = await request(app)
        .get('/api/test')
        .set('Authorization', 'Bearer invalid-token');

      expect(response.status).to.equal(401);
    }

    // The 6th failed attempt should be rate-limited
    const response = await request(app)
      .get('/api/test')
      .set('Authorization', 'Bearer invalid-token');

    expect(response.status).to.equal(429);
    expect(response.body.error).to.include('Too many authentication attempts');
    expect(response.body.retryAfter).to.be.a('number');
  });

  it('should rate-limit based on IP address', async () => {
    // Simulate requests from different IPs using X-Forwarded-For
    // IP 1: Make 5 failed attempts
    for (let i = 0; i < 5; i++) {
      await request(app)
        .get('/api/test')
        .set('Authorization', 'Bearer invalid-token')
        .set('X-Forwarded-For', '192.168.1.1');
    }

    // IP 1: Should be rate-limited
    const response1 = await request(app)
      .get('/api/test')
      .set('Authorization', 'Bearer invalid-token')
      .set('X-Forwarded-For', '192.168.1.1');
    expect(response1.status).to.equal(429);

    // IP 2: Should NOT be rate-limited (different IP)
    const response2 = await request(app)
      .get('/api/test')
      .set('Authorization', 'Bearer invalid-token')
      .set('X-Forwarded-For', '192.168.1.2');
    expect(response2.status).to.equal(401);
  });

  it('keeps the counters of two clients taking turns', async () => {
    const send = (ip: string): request.Test =>
      request(app)
        .get('/api/test')
        .set('Authorization', 'Bearer invalid-token')
        .set('X-Forwarded-For', ip);

    for (let i = 0; i < 5; i++) {
      expect((await send('192.168.1.10')).status).to.equal(401);
      expect((await send('192.168.1.11')).status).to.equal(401);
    }
    expect((await send('192.168.1.10')).status).to.equal(429);
    expect((await send('192.168.1.11')).status).to.equal(429);
  });

  it('does not let a rotating leftmost chain entry evade the limit', async () => {
    const send = (leftmost: string): request.Test =>
      request(app)
        .get('/api/test')
        .set('Authorization', 'Bearer invalid-token')
        .set('X-Forwarded-For', `${leftmost}, 203.0.113.9`);

    for (let i = 0; i < 5; i++)
      expect((await send(`10.0.0.${i}`)).status).to.equal(401);
    expect((await send('10.0.0.99')).status).to.equal(429);
  });

  it('counts every spelling of one address on one counter', async () => {
    const spellings = [
      '203.0.113.7',
      '::ffff:203.0.113.7',
      '0:0:0:0:0:FFFF:CB00:7107',
      '203.0.113.7:4711',
      '[::ffff:203.0.113.7]:443',
    ];
    for (const spelling of spellings) {
      const response = await request(app)
        .get('/api/test')
        .set('Authorization', 'Bearer invalid-token')
        .set('X-Forwarded-For', spelling);
      expect(response.status, spelling).to.equal(401);
    }
    const response = await request(app)
      .get('/api/test')
      .set('Authorization', 'Bearer invalid-token')
      .set('X-Forwarded-For', '::FFFF:CB00:7107');
    expect(response.status).to.equal(429);
  });

  it('counts an IPv6 address with a zone index as the bare address', async () => {
    const spellings = [
      '2001:db8::bad',
      '2001:DB8::BAD',
      '2001:0db8:0:0:0:0:0:0bad',
      '2001:db8::bad%1',
      '[2001:db8::bad%eth0]:443',
    ];
    for (const spelling of spellings) {
      const response = await request(app)
        .get('/api/test')
        .set('Authorization', 'Bearer invalid-token')
        .set('X-Forwarded-For', spelling);
      expect(response.status, spelling).to.equal(401);
    }
    const response = await request(app)
      .get('/api/test')
      .set('Authorization', 'Bearer invalid-token')
      .set('X-Forwarded-For', '2001:db8::bad');
    expect(response.status).to.equal(429);
  });

  it('keys on the canonical peer without trustedProxy', () => {
    const limiter = new RateLimit(dm) as unknown as {
      getClientIp(req: Partial<Request>): string;
    };
    const key = (
      remoteAddress: string | undefined,
      clientIp?: string
    ): string =>
      limiter.getClientIp({
        clientIp,
        socket: { remoteAddress } as Request['socket'],
      });
    expect(key('::ffff:203.0.113.7')).to.equal('203.0.113.7');
    expect(key('203.0.113.7')).to.equal('203.0.113.7');
    expect(key('FE80::1%eth0')).to.equal('fe80::/64');
    expect(key(undefined)).to.equal('unknown');
    expect(key('127.0.0.1', 'unknown')).to.equal('unknown');
  });

  it('should block all requests from rate-limited IP', async () => {
    // Make 5 failed attempts to trigger rate limit
    for (let i = 0; i < 5; i++) {
      await request(app)
        .get('/api/test')
        .set('Authorization', 'Bearer invalid-token');
    }

    // Verify rate-limited for invalid token
    const rateLimitedResponse = await request(app)
      .get('/api/test')
      .set('Authorization', 'Bearer invalid-token');
    expect(rateLimitedResponse.status).to.equal(429);

    // Even with a valid token, rate-limited IP should be blocked
    // (this prevents attackers from continuing after a successful brute force)
    const validResponse = await request(app)
      .get('/api/test')
      .set('Authorization', 'Bearer valid-token');
    expect(validResponse.status).to.equal(429);
    expect(validResponse.body.error).to.include(
      'Too many authentication attempts'
    );
  });

  it('admits at most the limit of parallel failed attempts', async () => {
    auth.delayMs = 20;
    const responses = await Promise.all(
      Array.from({ length: 12 }, () =>
        request(app)
          .get('/api/test')
          .set('Authorization', 'Bearer invalid-token')
      )
    );
    const reached = responses.filter(r => r.status === 401).length;
    expect(reached, 'attempts that reached the authenticator').to.be.at.most(5);
    expect(responses.filter(r => r.status === 429).length).to.be.at.least(7);
  });

  it('lets a burst of successful requests through', async () => {
    auth.delayMs = 20;
    const responses = await Promise.all(
      Array.from({ length: 12 }, () =>
        request(app).get('/api/test').set('Authorization', 'Bearer valid-token')
      )
    );
    expect(responses.map(r => r.status)).to.deep.equal(
      Array.from({ length: 12 }, () => 200)
    );
  });

  const failFrom = (address: string): request.Test =>
    request(app)
      .get('/api/test')
      .set('Authorization', 'Bearer invalid-token')
      .set('X-Forwarded-For', address);

  it('counts the addresses of one IPv6 /64 on one counter', async () => {
    for (let i = 1; i <= 5; i++)
      expect((await failFrom(`2001:db8:1:2::${i}`)).status).to.equal(401);
    expect((await failFrom('2001:db8:1:2:ffff::9')).status).to.equal(429);
    expect((await failFrom('2001:db8:1:3::1')).status).to.equal(401);
  });

  it('shares the in-flight slots across one IPv6 /64', async () => {
    auth.delayMs = 20;
    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, i) => failFrom(`2001:db8:1:2::${i + 1}`))
    );
    expect(responses.filter(r => r.status === 401).length).to.be.at.most(5);
    expect(responses.filter(r => r.status === 429).length).to.be.at.least(7);
  });

  it('keeps one counter per IPv4 address', async () => {
    for (let i = 0; i < 5; i++) await failFrom('203.0.113.1');
    expect((await failFrom('203.0.113.1')).status).to.equal(429);
    expect((await failFrom('::ffff:203.0.113.2')).status).to.equal(401);
  });

  describe('full store', () => {
    type Limiter = {
      recordFailure(ip: string): void;
      counter(ip: string): { count: number } | undefined;
      size(): number;
    };
    const statics = RateLimit as unknown as { MAX_CLIENTS: number };
    const max = statics.MAX_CLIENTS;
    let limiter: Limiter;
    const fail = (ip: string, times = 1): void => {
      for (let i = 0; i < times; i++) limiter.recordFailure(ip);
    };

    beforeEach(() => {
      statics.MAX_CLIENTS = 4;
      limiter = new RateLimit(dm) as unknown as Limiter;
    });

    afterEach(() => {
      statics.MAX_CLIENTS = max;
    });

    it('keeps a limited client while others rotate', () => {
      fail('limited', 5);
      for (let i = 0; i < 20; i++) fail(`rotating-${i}`);
      expect(limiter.counter('limited')?.count).to.equal(5);
      expect(limiter.size()).to.equal(4);
    });

    it('drops an expired limited counter before a live one', () => {
      const dateNow = Date.now;
      const start = dateNow();
      const at = (ms: number): void => {
        Date.now = () => start + ms;
      };
      try {
        at(0);
        fail('seed');
        at(30000);
        fail('expiring', 5);
        // The sweep runs here, before the limited counter expires
        at(61000);
        fail('live-0');
        at(91000);
        for (let i = 1; i <= 3; i++) fail(`live-${i}`);
        expect(limiter.counter('expiring')).to.equal(undefined);
        expect(limiter.counter('live-0')?.count).to.equal(1);
      } finally {
        Date.now = dateNow;
      }
    });

    it('still counts new clients when limited ones fill the store', () => {
      for (let i = 0; i < 6; i++) fail(`limited-${i}`, 5);
      expect(limiter.size()).to.equal(4);
      fail('first');
      fail('second');
      fail('first');
      expect(limiter.counter('first')?.count).to.equal(2);
    });
  });
});
