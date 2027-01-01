/**
 * @module lib/faultLog
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * The server faults of one request that runs many writes (SCIM `/Bulk`, CSV
 * import): with the directory down, each fails for the same reason.
 * @group Libraries
 */
import type winston from 'winston';

/** Most distinct messages one request says at `error` */
const MAX_DISTINCT = 10;

/** One per request: it remembers what it has said */
export class FaultLog {
  private readonly seen = new Set<string>();
  private count = 0;

  constructor(
    private readonly logger: winston.Logger,
    private readonly what: string
  ) {}

  /**
   * Log a fault: at `error` the first time its message is seen, at `debug`
   * then, and past `MAX_DISTINCT` messages.
   *
   * @param message what failed, the key telling causes apart
   * @param err the failure
   * @param where which part of the request, said before the message
   */
  log(message: string, err: unknown, where?: string): void {
    this.count++;
    const line = where ? `${where}: ${message}` : message;
    if (this.seen.has(message) || this.seen.size >= MAX_DISTINCT) {
      this.logger.debug(line);
      return;
    }
    this.seen.add(message);
    this.logger.error(line, err);
  }

  /** Say how many there were, when there were several */
  end(): void {
    if (this.count > 1)
      this.logger.warn(`${this.what}: ${this.count} server faults`);
  }
}
