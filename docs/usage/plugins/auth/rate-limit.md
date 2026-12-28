# Rate Limiting

Prevent brute force attacks by limiting the number of failed authentications per client address (per /64 for IPv6).

## Configuration

```bash
--plugin core/auth/rateLimit \
--rate-limit-window-ms 900000 \
--rate-limit-max 100
```

**Environment Variables:**

```bash
DM_RATE_LIMIT_WINDOW_MS=900000   # Time window in milliseconds (default: 900000 = 15 minutes)
DM_RATE_LIMIT_MAX=100            # Maximum failed attempts per window (default: 100)
```

## How It Works

1. Tracks failed authentication attempts per client address, or per /64
   network for IPv6
2. Reserves a slot when an attempt is admitted, so a parallel burst cannot
   exceed the limit before the first answer is counted
3. Uses a fixed window: the counter resets after the configured window
4. Returns `429 Too Many Requests` when the failed attempts reach the limit
5. Automatically respects `X-Forwarded-For` when behind trusted proxy

An attempt reserves a slot when it is admitted. At most `rate_limit_max` minus
the failures already counted requests are in flight at once per client address.
A burst of successful requests waits for a slot instead of being refused; up to
1000 requests wait per address and 10000 across all addresses. Beyond that, the
client gets a `429` whose error is `Too many concurrent requests`. Without
`core/auth/trustedProxy`, all clients behind a proxy share one address, so the
whole service is capped at `rate_limit_max` concurrent requests.

## Use Cases

- **Brute Force Prevention**: Limit authentication attempts
- **API Protection**: Prevent abuse of API endpoints
- **DDoS Mitigation**: Basic protection against flood attacks
- **Fair Usage**: Ensure equitable API access

## Combining with Trusted Proxy

For correct IP detection behind reverse proxies:

```bash
--plugin core/auth/trustedProxy \
--trusted-proxy "127.0.0.1" \
--plugin core/auth/rateLimit \
--rate-limit-max 100
```

The limiter reads the client address `trustedProxy` publishes on the request
(`req.clientIp`). That plugin walks `X-Forwarded-For` from the right, skips
the addresses it trusts as proxies, and takes the first one it does not, so a
value a client writes at the left of the chain never becomes its key. Without
`trustedProxy`, the limiter uses the TCP peer and a reverse proxy makes every
client share one counter; the plugin says so at startup:

```
Auth rate limiting ignores X-Forwarded-For because core/auth/trustedProxy is
not loaded and uses the TCP peer: requests through a proxy share one counter.
```

Either way the key is the canonical text of the address, so one client has
one counter however its address is written: IPv4 and IPv4-mapped IPv6
addresses (`::ffff:203.0.113.7`) as dotted IPv4 (`203.0.113.7`), any other
IPv6 address in [RFC 5952](https://www.rfc-editor.org/rfc/rfc5952) form (lower
case, no leading zeros, longest run of zero groups compressed), without zone
index, brackets or port.

An IPv6 client usually holds a whole /64 and can change address within it, so
all the addresses of one /64 share one counter, logged as `2001:db8::/64`.
Everything said here per client address applies per /64 for IPv6. IPv4 clients,
IPv4-mapped ones included, keep one counter per address.

So do IPv4 clients translated under the NAT64 well-known prefix `64:ff9b::/96`,
counted apart from the same IPv4 address arriving directly. Under another,
network-specific, translation prefix, the clients of one /64 share a counter.

At most 10000 counters are kept. When they are full, a new one replaces the
oldest counter that has not reached the limit; counters that have reached it are
kept first, up to half of the total.

Load `trustedProxy` when a reverse proxy sits in front. It is no longer
necessary for the proxy to overwrite the header: appending
(`$proxy_add_x_forwarded_for`) is read correctly.

## Security Considerations

- Always use with `trustedProxy` plugin behind reverse proxies
- Consider different limits for different endpoints
- Monitor for legitimate users hitting limits
- Combine with CrowdSec for IP reputation
- The limit counts attempts when they are admitted, not when they fail: a
  parallel burst cannot exceed `rate_limit_max` while the answers are still in
  flight. A burst of successful requests waits for a free slot instead of being
  refused.
