import { expect } from 'chai';

import {
  bareAddress,
  canonicalIp,
  rateLimitKey,
  requestClientIp,
} from '../../src/lib/ipAddress';

describe('canonicalIp', () => {
  const cases: Array<[string, string[]]> = [
    // IPv4 and IPv4-mapped IPv6, in every spelling, as dotted IPv4
    [
      '203.0.113.7',
      [
        '203.0.113.7',
        '::ffff:203.0.113.7',
        '::FFFF:203.0.113.7',
        '0:0:0:0:0:ffff:203.0.113.7',
        '0:0:0:0:0:FFFF:CB00:7107',
        '::ffff:cb00:7107',
        '0000:0000:0000:0000:0000:ffff:cb00:7107',
        '203.0.113.7:4711',
        '[203.0.113.7]',
        '[::ffff:203.0.113.7]:443',
        ' 203.0.113.7 ',
      ],
    ],
    // embedded IPv4, hex or dotted
    ['10.1.2.3', ['::FFFF:A01:203', '::ffff:0a01:0203', '::ffff:10.1.2.3']],
    // case, compression, leading zeros, brackets, port, zone index
    [
      '2001:db8::bad',
      [
        '2001:db8::bad',
        '2001:DB8::BAD',
        '2001:0db8:0:0:0:0:0:0bad',
        '2001:0DB8:0000:0000:0000:0000:0000:0BAD',
        '2001:db8:0::0:bad',
        '[2001:db8::bad]',
        '[2001:db8::bad]:443',
        '2001:db8::bad%1',
        '2001:db8::bad%eth0',
        '[2001:db8::bad%eth0]:443',
      ],
    ],
    [
      'fe80::1',
      [
        'fe80::1',
        'FE80::1',
        'fe80:0:0:0:0:0:0:1',
        'fe80:0:0:0:0:0:0.0.0.1',
        '[fe80::1]',
        'fe80::1%eth0',
        'fe80::1%1',
        // Unbracketed, a port cannot be told from the zone index, which is
        // dropped with it: the address is still the one written
        'fe80::1%eth0:443',
      ],
    ],
    ['2001:db8::1:0:0:1', ['2001:db8::1:0:0:1%1', '2001:db8::1:0:0:1%eth0']],
  ];

  for (const [canonical, spellings] of cases)
    it(`writes every spelling of ${canonical} as ${canonical}`, () => {
      for (const spelling of spellings)
        expect(canonicalIp(spelling), spelling).to.equal(canonical);
    });

  describe('RFC 5952 text', () => {
    for (const [spelling, canonical] of [
      ['0:0:0:0:0:0:0:0', '::'],
      ['0:0:0:0:0:0:0:1', '::1'],
      ['1:0:0:0:0:0:0:0', '1::'],
      // a single zero group is not compressed
      ['2001:db8:0:1:1:1:1:1', '2001:db8:0:1:1:1:1:1'],
      // the longest run is compressed
      ['2001:0:0:1:0:0:0:1', '2001:0:0:1::1'],
      // the first one on a tie
      ['2001:db8:0:0:1:0:0:1', '2001:db8::1:0:0:1'],
      [
        'ABCD:EF01:2345:6789:ABCD:EF01:2345:6789',
        'abcd:ef01:2345:6789:abcd:ef01:2345:6789',
      ],
      // an IPv4 tail that is not a mapping is written in hexadecimal
      ['::10.0.0.1', '::a00:1'],
      ['64:ff9b::192.0.2.33', '64:ff9b::c000:221'],
      // a mapping is the last 32 bits only after ::ffff
      ['::ffff:0:203.0.113.7', '::ffff:0:cb00:7107'],
      ['1::ffff:203.0.113.7', '1::ffff:cb00:7107'],
    ])
      it(`writes ${spelling} as ${canonical}`, () => {
        expect(canonicalIp(spelling)).to.equal(canonical);
      });
  });

  it('is idempotent', () => {
    for (const text of ['203.0.113.7', '::', '::1', '2001:db8::bad', 'fe80::1'])
      expect(canonicalIp(canonicalIp(text) as string)).to.equal(text);
  });

  it('refuses a text that is not an address', () => {
    for (const text of [
      '',
      ' ',
      'unknown',
      '1.2.3',
      '010.0.0.1',
      '256.0.0.1',
      '1.2.3.4%1',
      '2001:db8::1%',
      ':::',
      '[203.0.113.7',
      '[2001:db8::bad]x',
      '2001:db8::bad:443x',
      '203.0.113.7:',
      'example.org:443',
    ])
      expect(canonicalIp(text), JSON.stringify(text)).to.equal(undefined);
  });
});

describe('bareAddress', () => {
  it('strips brackets and port, keeps the address as written', () => {
    expect(bareAddress('[2001:DB8::BAD]:443')).to.equal('2001:DB8::BAD');
    expect(bareAddress('203.0.113.7:4711')).to.equal('203.0.113.7');
    expect(bareAddress('::ffff:203.0.113.7')).to.equal('::ffff:203.0.113.7');
    expect(bareAddress('fe80::1%eth0')).to.equal('fe80::1%eth0');
    expect(bareAddress('unknown')).to.equal(undefined);
  });
});

describe('requestClientIp', () => {
  const req = (
    clientIp: string | undefined,
    remoteAddress?: string
  ): { clientIp?: string; socket: { remoteAddress?: string } } => ({
    clientIp,
    socket: { remoteAddress },
  });

  it('prefers the address trustedProxy published, canonical', () => {
    expect(requestClientIp(req('2001:DB8::BAD%1', '::ffff:10.0.0.1'))).to.equal(
      '2001:db8::bad'
    );
  });

  it('falls back to the TCP peer, canonical', () => {
    expect(requestClientIp(req(undefined, '::ffff:203.0.113.7'))).to.equal(
      '203.0.113.7'
    );
  });

  it('answers unknown without an address, and keeps a text it cannot read', () => {
    expect(requestClientIp(req(undefined))).to.equal('unknown');
    expect(requestClientIp(req('unknown'))).to.equal('unknown');
  });
});

describe('rateLimitKey', () => {
  it('gives the addresses of one IPv6 /64 one key', () => {
    expect(rateLimitKey('2001:db8::1')).to.equal('2001:db8::/64');
    expect(rateLimitKey('2001:db8::ffff:ffff:ffff:ffff')).to.equal(
      '2001:db8::/64'
    );
    expect(rateLimitKey('2001:db8:0:1::1')).to.equal('2001:db8:0:1::/64');
  });

  it('gives an IPv4 address its own key, however it is written', () => {
    expect(rateLimitKey('203.0.113.7')).to.equal('203.0.113.7');
    expect(rateLimitKey('::ffff:203.0.113.7')).to.equal('203.0.113.7');
    expect(rateLimitKey('0:0:0:0:0:FFFF:CB00:7107')).to.equal('203.0.113.7');
  });

  it('keys a NAT64 well-known prefix on the IPv4 address it carries', () => {
    const key = rateLimitKey('64:ff9b::203.0.113.7');
    expect(key).to.equal('64:ff9b::cb00:7107');
    expect(rateLimitKey('64:FF9B::CB00:7107')).to.equal(key);
    expect(rateLimitKey('64:ff9b::203.0.113.8')).to.not.equal(key);
    // Any other translation prefix is an IPv6 network like another
    expect(rateLimitKey('64:ff9b:1::203.0.113.7')).to.equal('64:ff9b:1::/64');
  });

  it('keeps a text that is not an address as it is', () => {
    expect(rateLimitKey('unknown')).to.equal('unknown');
  });
});
