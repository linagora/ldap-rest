/**
 * @module lib/ipAddress
 * IP address parsing and canonical text, shared by the plugins that key on
 * the client address (`trustedProxy`, `rateLimit`, `crowdsec`).
 *
 * One address has many spellings: IPv4 or IPv4-mapped IPv6, upper or lower
 * case, compressed or not, leading zeros, a dotted IPv4 tail, brackets and a
 * port, a zone index. {@link canonicalIp} gives every spelling of an address
 * the same text, so that a client is counted, cached and looked up once.
 */
import { isIP } from 'node:net';

/** An address as a number, with its family. */
export interface ParsedIP {
  ip: bigint;
  isIPv6: boolean;
}

/** The high 96 bits of the NAT64 well-known prefix `64:ff9b::/96` (RFC 6052). */
const NAT64_PREFIX = 0x0064ff9bn << 64n;

/** Parse an IPv4 address into a bigint. */
function parseIPv4(ip: string): bigint {
  if (isIP(ip) !== 4) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }

  return ip
    .split('.')
    .reduce((result, part) => (result << 8n) | BigInt(Number(part)), 0n);
}

/** Parse an IPv6 address (no zone index) into a bigint. */
function parseIPv6(ip: string): bigint {
  if (isIP(ip) !== 6) {
    throw new Error(`Invalid IPv6 address: ${ip}`);
  }

  // A dotted tail is two groups: `::ffff:10.0.0.0` is `::ffff:a00:0`
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  let address = ip;
  if (dotted) {
    const tail = parseIPv4(dotted[2]);
    address = `${dotted[1]}${(tail >> 16n).toString(16)}:${(
      tail & 0xffffn
    ).toString(16)}`;
  }

  let groups: string[];
  const parts = address.split('::');
  if (parts.length > 2) {
    throw new Error(`Invalid IPv6 address: ${ip}`);
  }
  if (parts.length === 2) {
    const left = parts[0] ? parts[0].split(':') : [];
    const right = parts[1] ? parts[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0) {
      throw new Error(`Invalid IPv6 address: ${ip}`);
    }
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = address.split(':');
  }

  if (groups.length !== 8) {
    throw new Error(`Invalid IPv6 address: ${ip}`);
  }

  let result = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
      throw new Error(`Invalid IPv6 address: ${ip}`);
    }
    result = (result << 16n) | BigInt(parseInt(group, 16));
  }

  return result;
}

/**
 * Parse an IP address into a bigint for comparison. A zone index names the
 * interface, not the address, and is dropped.
 */
export function parseIP(ip: string): ParsedIP {
  const zone = ip.indexOf('%');
  const address = ip.includes(':') && zone !== -1 ? ip.slice(0, zone) : ip;
  const family = isIP(address);
  if (family === 6) return { ip: parseIPv6(address), isIPv6: true };
  if (family === 4) return { ip: parseIPv4(address), isIPv6: false };
  throw new Error(`Invalid IP address: ${ip}`);
}

/**
 * The IPv4 address an IPv4-mapped IPv6 address carries
 * (`::ffff:a.b.c.d`), or undefined for another address.
 */
export function mappedIPv4(ip: bigint): bigint | undefined {
  return ip >> 32n === 0xffffn ? ip & 0xffffffffn : undefined;
}

/** Dotted text of an IPv4 address. */
function formatIPv4(ip: bigint): string {
  return [24n, 16n, 8n, 0n]
    .map(shift => String((ip >> shift) & 0xffn))
    .join('.');
}

/**
 * RFC 5952 text of an IPv6 address: lower case, no leading zeros, the
 * longest run of two or more zero groups (the first one on a tie)
 * compressed to `::`.
 */
function formatIPv6(ip: bigint): string {
  const groups: number[] = [];
  for (let shift = 112n; shift >= 0n; shift -= 16n)
    groups.push(Number((ip >> shift) & 0xffffn));

  let bestStart = -1;
  let bestLength = 1;
  for (let start = 0; start < 8;) {
    if (groups[start] !== 0) {
      start++;
      continue;
    }
    let end = start;
    while (end < 8 && groups[end] === 0) end++;
    if (end - start > bestLength) {
      bestStart = start;
      bestLength = end - start;
    }
    start = end;
  }

  const hex = (part: number[]): string =>
    part.map(group => group.toString(16)).join(':');
  if (bestStart === -1) return hex(groups);
  return `${hex(groups.slice(0, bestStart))}::${hex(
    groups.slice(bestStart + bestLength)
  )}`;
}

/**
 * The address in a text as proxies write it in `X-Forwarded-For`: a plain
 * IPv4 or IPv6 address (an IPv6 one possibly with a zone index), a
 * bracketed address with or without a port (`[v6]:port`), or an IPv4
 * address with a port (`ip:port`). Brackets and port are stripped, the
 * address is otherwise returned as written. Anything else is undefined.
 */
export function bareAddress(text: string): string | undefined {
  const address = text.trim();
  if (!address) return undefined;
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(address);
  if (bracketed) return isIP(bracketed[1]) === 0 ? undefined : bracketed[1];
  if (isIP(address) !== 0) return address;
  const withPort = /^([^:]+):\d+$/.exec(address);
  return withPort && isIP(withPort[1]) === 4 ? withPort[1] : undefined;
}

/**
 * The canonical text of an address, or undefined if the text is not one.
 *
 * Accepted: any text {@link bareAddress} reads, which covers the peer Node
 * reports and the entries proxies write in `X-Forwarded-For`.
 *
 * Returned: IPv4 and IPv4-mapped IPv6 addresses as dotted IPv4; any other
 * IPv6 address in RFC 5952 form. The zone index, brackets and port are
 * dropped.
 */
export function canonicalIp(text: string): string | undefined {
  const address = bareAddress(text);
  if (address === undefined) return undefined;

  let parsed: ParsedIP;
  try {
    parsed = parseIP(address);
  } catch {
    return undefined;
  }
  if (!parsed.isIPv6) return formatIPv4(parsed.ip);
  const carried = mappedIPv4(parsed.ip);
  return carried === undefined ? formatIPv6(parsed.ip) : formatIPv4(carried);
}

/**
 * The client address a request is keyed and logged under: the one
 * `trustedProxy` publishes, else the TCP peer, in its canonical text, or
 * `unknown` when the peer has no address.
 */
export function requestClientIp(req: {
  clientIp?: string;
  socket: { remoteAddress?: string };
}): string {
  const ip = req.clientIp || req.socket.remoteAddress;
  if (!ip) return 'unknown';
  return canonicalIp(ip) ?? ip;
}

/**
 * The key a client's attempts are counted under: the /64 of an IPv6 address,
 * since one client holds at least that many and can change address at will. An
 * address under the NAT64 well-known prefix `64:ff9b::/96` carries an IPv4
 * client in its last bits, so it is its own key, apart from the direct IPv4
 * one. An IPv4 address, mapped or not, is its dotted text, and a text that is
 * not an address is returned as it is.
 */
export function rateLimitKey(address: string): string {
  const canonical = canonicalIp(address) ?? address;
  if (isIP(canonical) !== 6) return canonical;
  const { ip } = parseIP(canonical);
  if (ip >> 32n === NAT64_PREFIX) return canonical;
  return `${formatIPv6((ip >> 64n) << 64n)}/64`;
}
