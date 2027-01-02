/**
 * @module lib/ppolicyLock
 *
 * Whether the directory enforces the ppolicy lock this server writes. slapd
 * stores `pwdAccountLockedTime` whatever the account's policy says, and reads
 * it only under a policy whose `pwdLockout` is TRUE: under another, or none,
 * an account locked that way still signs in, and nothing tells it.
 */
import type { SearchResult } from 'ldapts';
import type winston from 'winston';

import type ldapActions from './ldapActions.js';
import { extractLdapCode } from './ldapCodes.js';

const LOCK_ATTRIBUTE = 'pwdaccountlockedtime';

/** Warns of the locks the directory does not enforce. */
export class PpolicyLockCheck {
  private warnedUnknown = false;

  /**
   * @param ldap the directory
   * @param logger where to warn
   * @param lockAttribute attribute the lock is written in: another than
   *   `pwdAccountLockedTime` is not the overlay's, and not checked
   * @param defaultPolicy `--ppolicy-default-dn`, read at each check
   */
  constructor(
    private readonly ldap: ldapActions,
    private readonly logger: winston.Logger,
    private readonly lockAttribute: string,
    private readonly defaultPolicy: () => string | undefined
  ) {}

  /**
   * Check the lock just written on an account. Never throws: the lock is
   * written, and only its effect is in doubt.
   *
   * @param dn the account
   */
  async check(dn: string): Promise<void> {
    if (this.lockAttribute.toLowerCase() !== LOCK_ATTRIBUTE) return;
    const locked = `${dn} is locked with ${this.lockAttribute}, which the directory`;
    try {
      const assigned = (await this.read(dn, 'pwdPolicySubentry'))?.value;
      const policy = assigned || this.defaultPolicy();
      const lockout =
        policy &&
        (await this.read(policy, 'pwdLockout', '(objectClass=pwdPolicy)'));
      if (lockout) {
        if (lockout.value?.toUpperCase() !== 'TRUE')
          this.logger.warn(
            `${locked} ignores: its password policy ${policy} does not set ` +
              `pwdLockout to TRUE. The account can still sign in`
          );
        return;
      }
      if (assigned) {
        // slapd applies no policy then, the default one neither
        this.logger.warn(
          `${locked} ignores when its password policy ${assigned} does not ` +
            `exist, and this server finds none there. The account can ` +
            `probably still sign in`
        );
        return;
      }
    } catch (error) {
      this.logger.warn(
        `${locked} enforces only under a password policy that sets pwdLockout ` +
          `to TRUE. Its policy could not be read: ${String(error)}`
      );
      return;
    }
    if (this.warnedUnknown) return;
    this.warnedUnknown = true;
    this.logger.warn(
      `${locked} enforces only under a password policy that sets pwdLockout ` +
        `to TRUE: none is known for this account (pwdPolicySubentry, ` +
        `--ppolicy-default-dn). Check that a locked account cannot sign in. ` +
        `This warning is not repeated`
    );
  }

  /** An attribute of an entry, or undefined when there is no such entry. */
  private async read(
    dn: string,
    attribute: string,
    filter = '(objectClass=*)'
  ): Promise<{ value?: string } | undefined> {
    try {
      // As the server: the question is what the directory enforces, whoever
      // wrote the lock
      const { searchEntries } = (await this.ldap.system.search(
        { paged: false, scope: 'base', filter, attributes: [attribute] },
        dn
      )) as SearchResult;
      if (!searchEntries[0]) return undefined;
      const value = [searchEntries[0][attribute] ?? []].flat()[0];
      return { value: value === undefined ? undefined : String(value) };
    } catch (error) {
      if (extractLdapCode(error) === 32) return undefined;
      throw error;
    }
  }
}
