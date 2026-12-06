/**
 * @module core/auth/rateLimit
 * Rate limiting plugin to prevent brute-force attacks
 *
 * This plugin adds rate limiting middleware specifically for authentication
 * to protect against brute-force attacks. It should be loaded BEFORE auth plugins.
 *
 * Uses an Express middleware to check rate limits before processing, and
 * a middleware per request. It describes an `afterAuth` hook tracking failed
 * authentication attempts, which it has never registered — the counting is
 * per request, whatever the request turns out to be.
 *
 * @author Xavier Guimard <xguimard@linagora.com>
 */
import type { Express, Request, Response, NextFunction } from 'express';

import DmPlugin, { type Role } from '../../abstract/plugin.js';
import { canonicalIp } from '../../lib/ipAddress.js';

import { rateLimitOptions } from './auth.options.js';

interface RateLimitEntry {
  count: number;
  resetTime: number;
}

export default class RateLimit extends DmPlugin {
  static optionDefinitions = rateLimitOptions;

  name = 'rateLimit';
  roles: Role[] = ['protect'] as const;
  private store: Map<string, RateLimitEntry> = new Map();
  /** Attempts admitted but not answered yet, per address. */
  private inFlight: Map<string, number> = new Map();
  /** Requests waiting for an in-flight attempt to free a slot, per address. */
  private waiters: Map<string, (() => void)[]> = new Map();
  private waiterCount = 0;
  private windowMs: number;
  private maxRequests: number;
  private lastSweep = 0;
  /** Distinct addresses remembered at once, so a rotating header cannot grow the map. */
  private static readonly MAX_CLIENTS = 10000;
  /** Waiters kept per address, so a flood cannot grow the queue without bound. */
  private static readonly MAX_WAITERS_PER_CLIENT = 1000;
  /** Waiters kept across all addresses. */
  private static readonly MAX_WAITERS = 10000;

  constructor(...args: ConstructorParameters<typeof DmPlugin>) {
    super(...args);
    const settings = this.options(rateLimitOptions);
    this.windowMs = settings.rate_limit_window_ms;
    this.maxRequests = settings.rate_limit_max;

    this.logger.info(
      `Auth rate limiting enabled: ${this.maxRequests} failed attempts per ${this.windowMs / 1000} seconds`
    );
  }

  api(app: Express): void {
    // The limiter keys on the client IP `trustedProxy` publishes after
    // reading the proxy chain from the right. Without that plugin the peer is
    // the client, so a header a client writes cannot move the counter.
    if (!this.server.loadedPlugins.trustedProxy)
      this.logger.warn(
        'Auth rate limiting ignores X-Forwarded-For because ' +
          'core/auth/trustedProxy is not loaded and uses the TCP peer: ' +
          'requests through a proxy share one counter. Load ' +
          'core/auth/trustedProxy to key on the client it identifies.'
      );

    // Middleware to check rate limits and track failed authentications
    app.use((req: Request, res: Response, next: NextFunction) => {
      const ip = this.getClientIp(req);
      void this.admit(ip, res)
        .then(admitted => {
          if (!admitted) {
            this.refuse(res, ip);
            return;
          }
          // An attempt is counted as a failure when its answer says so; until
          // then its slot stays reserved so a parallel burst cannot pass the
          // check before the first answer is counted.
          res.on('finish', () => {
            if (res.statusCode === 401 || res.statusCode === 403)
              this.recordFailure(ip);
          });
          res.once('close', () => this.release(ip));
          next();
        })
        .catch((err: unknown) => next(err));
    });
  }

  /**
   * Reserve a slot for an attempt, waiting while the limit is full of
   * unanswered attempts. A refusal is only final when the failures already
   * counted reach the limit: a burst of successful requests waits instead of
   * being refused.
   */
  private async admit(ip: string, res: Response): Promise<boolean> {
    for (;;) {
      const now = Date.now();
      this.prune(now);
      const entry = this.store.get(ip);
      const failed = entry && now <= entry.resetTime ? entry.count : 0;
      if (failed >= this.maxRequests) {
        this.wakeNext(ip);
        return false;
      }
      const busy = this.inFlight.get(ip) ?? 0;
      if (failed + busy < this.maxRequests) {
        if (res.destroyed || res.writableEnded) {
          this.wakeNext(ip);
          return false;
        }
        this.inFlight.set(ip, busy + 1);
        return true;
      }
      if (!(await this.waitForSlot(ip, res))) return false;
    }
  }

  /** Wait for a freed slot; false when the client leaves or the queue is full. */
  private waitForSlot(ip: string, res: Response): Promise<boolean> {
    if (res.destroyed || res.writableEnded) return Promise.resolve(false);
    const queue = this.waiters.get(ip);
    if (
      (queue?.length ?? 0) >= RateLimit.MAX_WAITERS_PER_CLIENT ||
      this.waiterCount >= RateLimit.MAX_WAITERS
    )
      return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      let settled = false;
      const waiter = (): void => {
        if (settled) return;
        settled = true;
        this.waiterCount--;
        res.off('close', onClose);
        resolve(true);
      };
      const onClose = (): void => {
        if (settled) return;
        settled = true;
        this.waiterCount--;
        const list = this.waiters.get(ip);
        if (list) {
          const index = list.indexOf(waiter);
          if (index >= 0) list.splice(index, 1);
          if (list.length === 0) this.waiters.delete(ip);
        }
        resolve(false);
      };
      const list = queue ?? [];
      list.push(waiter);
      this.waiters.set(ip, list);
      this.waiterCount++;
      res.once('close', onClose);
    });
  }

  /** Free the slot of an answered attempt and hand it to the next waiter. */
  private release(ip: string): void {
    const busy = (this.inFlight.get(ip) ?? 1) - 1;
    if (busy > 0) this.inFlight.set(ip, busy);
    else this.inFlight.delete(ip);
    this.wakeNext(ip);
  }

  /** Wake one waiter, which either takes the free slot or passes it on. */
  private wakeNext(ip: string): void {
    const queue = this.waiters.get(ip);
    if (!queue || queue.length === 0) return;
    const waiter = queue.shift()!;
    if (queue.length === 0) this.waiters.delete(ip);
    waiter();
  }

  private recordFailure(ip: string): void {
    const entry = this.store.get(ip);
    const now = Date.now();
    if (!entry || now > entry.resetTime) {
      // Restarting a counter moves it to the end of the eviction order
      if (entry) this.store.delete(ip);
      this.prune(now);
      if (this.store.size >= RateLimit.MAX_CLIENTS) this.evictOldest();
      this.store.set(ip, { count: 1, resetTime: now + this.windowMs });
    } else {
      // Increment existing entry
      entry.count++;
    }

    this.logger.debug(
      `Failed auth from ${ip}: ${this.store.get(ip)?.count}/${this.maxRequests}`
    );
  }

  private refuse(res: Response, ip: string): void {
    if (res.destroyed || res.writableEnded) return;
    const now = Date.now();
    const entry = this.store.get(ip);
    if (entry && now <= entry.resetTime && entry.count >= this.maxRequests) {
      this.logger.warn(
        `Rate limiting ${ip}: ${entry.count}/${this.maxRequests} failed attempts`
      );
      res.status(429).json({
        error: 'Too many authentication attempts, please try again later',
        retryAfter: Math.max(1, Math.ceil((entry.resetTime - now) / 1000)),
      });
      return;
    }
    this.logger.warn(
      `Rate limiting ${ip}: too many requests in flight (${this.maxRequests} admitted)`
    );
    res.status(429).json({
      error: 'Too many concurrent requests, please try again later',
      retryAfter: 1,
    });
  }

  /** Drop expired counters, at most once a window, and keep the map bounded. */
  private prune(now: number): void {
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    for (const [key, entry] of this.store)
      if (now > entry.resetTime) this.store.delete(key);
    while (this.store.size >= RateLimit.MAX_CLIENTS) this.evictOldest();
  }

  /** Drop the oldest counter: `Map` keeps insertion order. */
  private evictOldest(): void {
    const oldest = this.store.keys().next().value;
    if (oldest !== undefined) this.store.delete(oldest);
  }

  private getClientIp(req: Request): string {
    // `trustedProxy` reads the chain and publishes the client it trusts;
    // without it the peer is the client. Either way the key is the
    // canonical text of the address, one per client whatever its spelling.
    const ip = req.clientIp || req.socket.remoteAddress;
    if (!ip) return 'unknown';
    return canonicalIp(ip) ?? ip;
  }
}
