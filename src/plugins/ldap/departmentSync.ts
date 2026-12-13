/**
 * @module plugins/ldap/departmentSync
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * Plugin to maintain consistency of department links when organizations are renamed/moved
 * Automatically updates twakeDepartmentLink and twakeDepartmentPath attributes on all
 * resources (users, groups, etc.) when their linked organization DN changes, then,
 * through `core/ldap/enterpriseRules`, every other pointer a loaded schema declares
 * towards the moved organization or an entry below it.
 */

import type { SearchResult } from 'ldapts';

import DmPlugin, { type Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import type { Hooks } from '../../hooks.js';
import { roleAttribute, type Schema } from '../../config/schema.js';
import type { ChangeContext } from '../../lib/changeContext.js';
import {
  getParentDn,
  escapeLdapFilter,
  isDnInBranch,
  normalizeDn,
  parseDn,
  rdnTypes,
  rdnValue,
} from '../../lib/utils.js';

/** The attributes an entry uses to name its organization and copy its path */
interface LinkedAttributes {
  link: string;
  path: string;
}

/**
 * What following a move did: the entries rewritten, and per attribute how
 * many could not be. `*` counts the lookups that failed, whose entries are
 * not known.
 */
export interface FollowReport {
  updated: number;
  failed: { attribute: string; count: number }[];
}

/** A {@link FollowReport} being written */
class Tally {
  updated = 0;
  private readonly failures = new Map<string, number>();

  fail(attribute: string, count = 1): void {
    if (count <= 0) return;
    this.failures.set(attribute, (this.failures.get(attribute) ?? 0) + count);
  }

  report(): FollowReport {
    return {
      updated: this.updated,
      failed: [...this.failures].map(([attribute, count]) => ({
        attribute,
        count,
      })),
    };
  }
}

/**
 * The key of a move, for {@link LdapDepartmentSync.followedBy}: the request
 * that made it, and its two DNs
 */
const moveKey = (
  oldDn: string,
  newDn: string,
  context?: ChangeContext
): string =>
  `${context?.requestId ?? ''}\n${normalizeDn(oldDn)}\n${normalizeDn(newDn)}`;

import {
  organizationOptionsOf,
  type OrganizationOptions,
} from './ldap.options.js';
import type LdapEnterpriseRules from './enterpriseRules.js';

/**
 * Whether a DN names an organization: its first RDN holds an `ou`, whatever
 * the spelling of the type (`OU`, `2.5.4.11`, `OID.2.5.4.11`,
 * `organizationalUnitName`, spaces around the `=`).
 */
function isOrganizationDn(dn: string): boolean {
  try {
    return rdnTypes(dn).includes('ou');
  } catch {
    return false;
  }
}

export default class LdapDepartmentSync extends DmPlugin {
  name = 'ldapDepartmentSync';
  roles: Role[] = ['consistency'] as const;

  private readonly settings: OrganizationOptions;
  private linkAttr: string;
  private pathAttr: string;

  constructor(server: DM) {
    super(server);
    this.settings = organizationOptionsOf(server.config);

    this.linkAttr = this.settings.ldap_organization_link_attribute;
    this.pathAttr = this.settings.ldap_organization_path_attribute;
  }

  /**
   * The attribute holding an organization's path: the `organizationPath` role
   * of the organization schema, then the configured name.
   *
   * Role first, as the enterprise rules read it: a deployment naming the
   * attribute only through the role otherwise saw nothing recomputed, and
   * nothing said so. Resolved on each call, the organization schema being
   * read asynchronously.
   *
   * @returns the attribute name
   */
  private organizationPathAttribute(): string {
    const organizations = this.server.loadedPlugins['ldapOrganizations'] as
      { schema?: Schema } | undefined;
    return (
      roleAttribute(organizations?.schema, 'organizationPath') || this.pathAttr
    );
  }

  /**
   * The link and path attributes of the entries attached to an organization:
   * those every loaded entity schema declares through the `organizationLink`
   * and `organizationPath` roles, then the configured names.
   *
   * @returns distinct pairs, the ones declared by roles first
   */
  private linkedAttributes(): LinkedAttributes[] {
    const schemas: (Schema | undefined)[] = [];
    const flat = this.server.loadedPlugins['ldapFlatGeneric'] as
      { instances?: { schema?: Schema }[] } | undefined;
    for (const instance of flat?.instances || []) schemas.push(instance.schema);
    const groups = this.server.loadedPlugins['ldapGroups'] as
      { schema?: Schema } | undefined;
    schemas.push(groups?.schema);

    const pairs: LinkedAttributes[] = [];
    for (const schema of schemas) {
      const link = roleAttribute(schema, 'organizationLink');
      if (!link) continue;
      pairs.push({
        link,
        path: roleAttribute(schema, 'organizationPath') || this.pathAttr,
      });
    }
    pairs.push({ link: this.linkAttr, path: this.pathAttr });

    const seen = new Set<string>();
    return pairs.filter(({ link, path }) => {
      const key = `${link.toLowerCase()} ${path.toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * The moves whose caller follows them itself, with {@link followMove}, and
   * waits for it: the hook leaves those alone. Taken by the hook once seen.
   */
  private readonly followedBy = new Set<string>();

  hooks: Hooks = {
    /**
     * After an organization is renamed/moved, update all resources
     * (users, groups, etc.) that reference the old DN or its descendants
     * via twakeDepartmentLink
     */
    ldaprenamedone: async (oldDn, newDn, context) => {
      if (this.followedBy.delete(moveKey(oldDn, newDn, context))) return;
      const report = await this.followMove(oldDn, newDn, context);
      if (report.failed.length > 0)
        this.logger.error(
          `Organization moved from ${oldDn} to ${newDn}: entries left behind: ${JSON.stringify(report.failed)}`
        );
    },
  };

  /**
   * Rename an organization and follow it, rather than leaving it to the
   * `ldaprenamedone` hook, which runs once the rename has answered.
   *
   * @param oldDn the organization's DN
   * @param newDn its DN after the move
   * @param rename the rename itself, already authorized
   * @param context change context of the move, to attribute the writes
   * @returns what following it did
   */
  async moveAndFollow(
    oldDn: string,
    newDn: string,
    rename: () => Promise<unknown>,
    context?: ChangeContext
  ): Promise<FollowReport> {
    const key = moveKey(oldDn, newDn, context);
    this.followedBy.add(key);
    try {
      await rename();
    } catch (err) {
      this.followedBy.delete(key);
      throw err;
    }
    return this.followMove(oldDn, newDn, context);
  }

  /**
   * Bring what names a moved organization, or an entry below it, to its new
   * DN: the tree's paths, the links and paths of the entries attached to it,
   * then every other pointer. Run again, it finishes what is left.
   *
   * Only an organization of the tree is followed, told by `oldDn` alone,
   * which the rename has already emptied: an `ou` RDN under the top
   * organization. A user or a group renamed under the tree is left alone.
   * `newDn` is not asked. The route refuses to take an organization out of
   * the tree; one taken out another way has no path there, so the entries
   * attached to it are reported as left behind rather than given none.
   *
   * @param oldDn the organization's DN before the move
   * @param newDn its DN after it
   * @param context change context of the move, to attribute the writes
   * @returns what was rewritten, and what could not be
   */
  async followMove(
    oldDn: string,
    newDn: string,
    context?: ChangeContext
  ): Promise<FollowReport> {
    const tally = new Tally();
    const top = this.settings.ldap_top_organization;
    if (!top || !isDnInBranch(oldDn, top) || !isOrganizationDn(oldDn))
      return tally.report();

    this.logger.info(
      `Organization renamed from ${oldDn} to ${newDn}, synchronizing linked resources...`
    );
    const baseDn = getParentDn(top);
    const step = async (
      attribute: string,
      run: () => Promise<void>
    ): Promise<void> => {
      try {
        await run();
      } catch (err) {
        // A lookup that failed: what it would have found is not known
        tally.fail('*');
        this.logger.error(
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
          `Error synchronizing department links after rename (${attribute}): ${err}`
        );
      }
    };

    // The tree first: the linked entries copy their path from it
    await step(this.organizationPathAttribute(), () =>
      this.updateOrganizationPaths(newDn, tally)
    );
    for (const attrs of this.linkedAttributes()) {
      // Update resources linked to the renamed organization
      await step(attrs.link, () =>
        this.updateLinkedResources(oldDn, newDn, baseDn, attrs, tally)
      );
      // Update resources linked to sub-organizations (descendants)
      // When an org is moved, LDAP automatically moves its children,
      // but their DN changes, so we need to update references
      await step(attrs.link, () =>
        this.updateDescendantReferences(oldDn, newDn, baseDn, attrs, tally)
      );
    }
    // The hand-overs addressed to the tree, and the origins of the entries
    // it let go: judged by the organization they name, so left on the former
    // DN they would be judged on a branch the move took them out of
    for (const attribute of this.transitAttributes())
      await step(attribute, () =>
        this.updateTransitReferences(
          oldDn,
          newDn,
          baseDn,
          attribute,
          tally,
          context
        )
      );
    // After the links: those are rewritten with their path, which the
    // generic rewrite knows nothing of, so it only finds what is left
    await step('*', () =>
      this.rewriteSubtreeReferences(oldDn, newDn, tally, context)
    );
    return tally.report();
  }

  /**
   * Recompute the path of a renamed or moved organization and of every
   * organization below it.
   *
   * A path names an organization's ancestors, root first, its own name last,
   * the top organization left out. Moving or renaming one therefore changes
   * the path of its whole subtree. Only the entries *linked* to the tree used
   * to be updated, from paths the tree itself still held: the organizations
   * kept the path of their former parent, the linked users were rewritten to
   * it, and nothing could correct it since the path is computed by the server.
   *
   * Only organizations already holding a path are written.
   *
   * @param orgDn DN of the organization after the rename
   */
  private async updateOrganizationPaths(
    orgDn: string,
    tally: Tally
  ): Promise<void> {
    const pathAttr = this.organizationPathAttribute();
    const top = this.settings.ldap_top_organization;
    if (!top || !isDnInBranch(orgDn, top)) return;
    const separator = this.settings.ldap_organization_path_separator;

    // As the server: the paths below a renamed organization are kept in step whoever renamed it
    const results = await this.server.ldap.system.search(
      {
        paged: true,
        scope: 'sub',
        filter: `(${pathAttr}=*)`,
        attributes: [pathAttr],
      },
      orgDn
    );
    const organizations: { dn: string; path: string }[] = [];
    for await (const result of results as AsyncGenerator<SearchResult>) {
      for (const entry of result.searchEntries) {
        const dn = String(entry.dn);
        if (!isOrganizationDn(dn)) continue;
        const value = entry[pathAttr];
        organizations.push({
          dn,
          path: String(Array.isArray(value) ? value[0] : value),
        });
      }
    }
    // Parents before their children, so each one reads a parent already fixed
    organizations.sort((a, b) => parseDn(a.dn).length - parseDn(b.dn).length);

    const topKey = normalizeDn(top);
    const computed = new Map<string, string>();
    let updated = 0;
    for (const { dn, path } of organizations) {
      const parent = getParentDn(dn);
      const parentKey = normalizeDn(parent);
      let parentPath: string | undefined;
      if (parentKey !== topKey) {
        parentPath =
          computed.get(parentKey) ?? (await this.readPath(parent)) ?? undefined;
        if (parentPath === undefined) {
          this.logger.warn(
            `Organization ${parent} has no ${pathAttr}: the path of ${dn} is left as it is`
          );
          continue;
        }
      }
      const name = rdnValue(dn);
      const newPath = parentPath ? `${parentPath}${separator}${name}` : name;
      computed.set(normalizeDn(dn), newPath);
      if (newPath === path) continue;
      try {
        // As the server: the paths below a renamed organization are kept in step whoever renamed it
        await this.server.ldap.system.modify(dn, {
          replace: { [pathAttr]: newPath },
        });
        updated++;
        tally.updated++;
      } catch (err) {
        tally.fail(pathAttr);
        this.logger.error(
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
          `Failed to update the path of ${dn} after organization rename: ${err}`
        );
      }
    }
    this.logger.info(
      `Updated the path of ${updated} organizations below ${orgDn}`
    );
  }

  /**
   * Read the path an organization holds.
   *
   * @param dn organization DN
   * @returns its path, or null when it holds none or cannot be read
   */
  private async readPath(dn: string): Promise<string | null> {
    const pathAttr = this.organizationPathAttribute();
    try {
      // As the server: the paths below a renamed organization are kept in step whoever renamed it
      const result = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: [pathAttr] },
        dn
      )) as SearchResult;
      const value = result.searchEntries[0]?.[pathAttr];
      if (value === undefined) return null;
      return String(Array.isArray(value) ? value[0] : value);
    } catch {
      return null;
    }
  }

  /**
   * Update resources that are directly linked to the renamed organization
   */
  private async updateLinkedResources(
    oldDn: string,
    newDn: string,
    baseDn: string,
    attrs: LinkedAttributes,
    tally: Tally
  ): Promise<void> {
    const filter = `(${attrs.link}=${escapeLdapFilter(oldDn)})`;
    this.logger.debug(
      `Searching for resources directly linked to ${oldDn}: ${filter}`
    );

    // As the server: the links to a renamed organization are kept in step whoever renamed it.
    // The trash too, where it lies under the base: a trashed entry may be
    // restored, and must come back linked to the organization as it is
    // named now
    const results = await this.server.ldap.system.search(
      {
        paged: true,
        filter,
        attributes: [attrs.link, attrs.path],
        includeTrash: true,
      },
      baseDn
    );

    let updatedCount = 0;

    for await (const result of results as AsyncGenerator<SearchResult>) {
      for (const entry of result.searchEntries) {
        const entryDn = String(entry.dn);

        try {
          // Get the new department path from the new organization
          const newPath = await this.getDepartmentPath(newDn);

          // Update the entry
          // As the server: the links to a renamed organization are kept in step whoever renamed it
          await this.server.ldap.system.modify(entryDn, {
            replace: {
              [attrs.link]: newDn,
              [attrs.path]: newPath,
            },
          });

          updatedCount++;
          tally.updated++;
          this.logger.debug(
            `Updated ${entryDn}: ${attrs.link}=${newDn}, ${attrs.path}=${newPath}`
          );
        } catch (err) {
          tally.fail(attrs.link);
          this.logger.error(
            // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
            `Failed to update ${entryDn} after organization rename: ${err}`
          );
        }
      }
    }

    this.logger.info(
      `Updated ${updatedCount} resources directly linked to the renamed organization`
    );
  }

  /**
   * Update resources linked to sub-organizations that were moved
   * When ou=IT moves from ou=IT,ou=Departments to ou=IT,ou=Tech,
   * its child ou=Dev,ou=IT,ou=Departments becomes ou=Dev,ou=IT,ou=Tech
   * We need to update resources pointing to the old child DN
   */
  private async updateDescendantReferences(
    oldParentDn: string,
    newParentDn: string,
    baseDn: string,
    attrs: LinkedAttributes,
    tally: Tally
  ): Promise<void> {
    // Find all resources that have the linkAttr attribute
    // We'll filter for descendants in code since LDAP wildcards don't work well here
    const filter = `(${attrs.link}=*)`;
    this.logger.debug(
      `Searching for resources linked to descendants of ${oldParentDn}: ${filter}`
    );

    // As the server: the links to a renamed organization are kept in step whoever renamed it.
    // The trash too, where it lies under the base: a trashed entry may be
    // restored, and must come back linked to the organization as it is
    // named now
    const results = await this.server.ldap.system.search(
      {
        paged: true,
        filter,
        attributes: [attrs.link, attrs.path],
        includeTrash: true,
      },
      baseDn
    );

    let updatedCount = 0;

    for await (const result of results as AsyncGenerator<SearchResult>) {
      for (const entry of result.searchEntries) {
        const entryDn = String(entry.dn);
        const oldLink = entry[attrs.link];
        const oldLinkStr = Array.isArray(oldLink)
          ? String(oldLink[0])
          : String(oldLink);

        // Skip if this is the direct link (already handled above)
        if (normalizeDn(oldLinkStr) === normalizeDn(oldParentDn)) continue;

        // Only process links to the renamed organization or below it, as
        // the directory compares DNs
        if (!isDnInBranch(oldLinkStr, oldParentDn)) continue;

        try {
          // Keep the descendant RDNs as written and place them under the
          // new DN
          // Example: "ou=Dev,ou=IT,ou=Departments" -> "ou=Dev,ou=IT,ou=Tech"
          const newLink = this.replaceDnTail(
            oldLinkStr,
            oldParentDn,
            newParentDn
          );

          // Get the new department path from the new organization
          const newPath = await this.getDepartmentPath(newLink);

          // Update the entry
          // As the server: the links to a renamed organization are kept in step whoever renamed it
          await this.server.ldap.system.modify(entryDn, {
            replace: {
              [attrs.link]: newLink,
              [attrs.path]: newPath,
            },
          });

          updatedCount++;
          tally.updated++;
          this.logger.debug(
            `Updated descendant link ${entryDn}: ${attrs.link}=${newLink}, ${attrs.path}=${newPath}`
          );
        } catch (err) {
          tally.fail(attrs.link);
          this.logger.error(
            // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
            `Failed to update descendant reference ${entryDn}: ${err}`
          );
        }
      }
    }

    this.logger.info(
      `Updated ${updatedCount} resources linked to descendants of the renamed organization`
    );
  }

  /**
   * The attributes an entry in transit names an organization in: the one it
   * left (`--authz-transit-origin-attribute`) and the one it is handed over
   * to (`--authz-transit-target-attribute`), when set.
   */
  private transitAttributes(): string[] {
    const seen = new Set<string>();
    return [
      this.server.config.authz_transit_origin_attribute,
      this.server.config.authz_transit_target_attribute,
    ]
      .map(attribute => String(attribute ?? '').trim())
      .filter(attribute => {
        const key = attribute.toLowerCase();
        if (!attribute || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }

  /**
   * Point at the new DN the transit attribute of every entry naming the
   * moved organization or one below it.
   *
   * The server's bookkeeping: the entry is handed over to the same
   * organization, renamed, so the write announces no new hand-over.
   *
   * @param oldDn the organization's DN before the move
   * @param newDn its DN after it
   * @param baseDn where entries in transit are looked for
   * @param attribute the transit attribute
   * @param tally what was rewritten, and what could not be
   * @param context change context of the move, to attribute the writes
   */
  private async updateTransitReferences(
    oldDn: string,
    newDn: string,
    baseDn: string,
    attribute: string,
    tally: Tally,
    context?: ChangeContext
  ): Promise<void> {
    // As the server: the hand-overs to a moved organization are kept in step whoever moved it.
    // The trash too: a trashed entry may be restored in transit
    const results = await this.server.ldap.system.search(
      {
        paged: true,
        filter: `(${attribute}=*)`,
        attributes: [attribute],
        includeTrash: true,
      },
      baseDn
    );
    for await (const result of results as AsyncGenerator<SearchResult>) {
      for (const entry of result.searchEntries) {
        const entryDn = String(entry.dn);
        const values = ([] as unknown[]).concat(entry[attribute] ?? []);
        const named = values.map(String).filter(value => {
          try {
            return isDnInBranch(value, oldDn);
          } catch {
            return false;
          }
        });
        if (named.length === 0) continue;
        try {
          // As the server: the hand-overs to a moved organization are kept in step whoever moved it
          await this.server.ldap.system.modify(
            entryDn,
            {
              replace: {
                [attribute]: values
                  .map(String)
                  .map(value =>
                    named.includes(value)
                      ? this.replaceDnTail(value, oldDn, newDn)
                      : value
                  ),
              },
            },
            undefined,
            { context: { ...context, bookkeeping: true } }
          );
          tally.updated++;
        } catch (err) {
          tally.fail(attribute);
          this.logger.error(
            `Organization moved from ${oldDn} to ${newDn}: ${attribute} of ${entryDn} left on the former DN: ${String(err)}`
          );
        }
      }
    }
  }

  /**
   * Point every other reference to the moved organization, or to an entry
   * below it, at its new DN: the pointers the loaded schemas declare — a
   * group's delegation among them — and the member and owner lists, as the
   * enterprise rules find them for a flat rename.
   *
   * A pointer is matched by equality only, the directory having no substring
   * rule for DNs, so each entry of the moved subtree is asked for by its
   * former DN, rebuilt from its new one: one search per entry and per
   * attribute that could name it. Several former DNs could share a search,
   * `(|(attr=dn1)(attr=dn2)…)`, should a deployment keep many entries under
   * its organizations.
   *
   * Written with the server's rights: the move was authorized, and the
   * entries naming it are often outside what its author may write.
   *
   * @param oldDn the organization's DN before the move
   * @param newDn its DN after it
   * @param context change context of the move, to attribute these writes
   */
  private async rewriteSubtreeReferences(
    oldDn: string,
    newDn: string,
    tally: Tally,
    context?: ChangeContext
  ): Promise<void> {
    const rules = this.requirePlugin<LdapEnterpriseRules>(
      'ldapEnterpriseRules'
    );
    if (!rules) return;

    // As the server: the references to a moved organization are kept in step whoever moved it
    const results = await this.server.ldap.system.search(
      { paged: true, scope: 'sub', attributes: ['dn'] },
      newDn
    );
    const moved: string[] = [];
    for await (const result of results as AsyncGenerator<SearchResult>)
      for (const entry of result.searchEntries) moved.push(String(entry.dn));

    let updated = 0;
    const unfinished: string[] = [];
    // One entry at a time: each call already spreads its lookups and writes
    // over the directory's query limit
    for (const dn of moved) {
      try {
        const report = await rules.rewriteReferences(
          [],
          this.replaceDnTail(dn, newDn, oldDn),
          dn,
          undefined,
          context
        );
        updated += report.updated;
        tally.updated += report.updated;
        for (const failure of report.failed)
          tally.fail(failure.attribute, failure.count);
        if (report.failed.length > 0) unfinished.push(dn);
      } catch (err) {
        tally.fail('*');
        unfinished.push(dn);
        this.logger.error(
          `Organization moved from ${oldDn} to ${newDn}: could not look for the references to the former DN of ${dn}: ${String(err)}`
        );
      }
    }
    if (unfinished.length > 0)
      this.logger.error(
        `Organization moved from ${oldDn} to ${newDn}: references left on the former DN of ${unfinished.join('; ')}`
      );
    const summary = `Updated ${updated} other references to the moved organization ${newDn} and the entries below it`;
    if (updated > 0) this.logger.info(summary);
    else this.logger.debug(summary);
  }

  /**
   * Put the descendant RDNs of `dn` under `newDn`: the last RDNs of `dn`
   * are those of `oldDn`. The RDNs kept are spelled as `dn` spells them, and
   * compared as DNs, so an escaped comma in a value is never a separator.
   *
   * @param dn link naming `oldDn` or one of its descendants
   * @param oldDn the organization's DN before the rename
   * @param newDn the organization's DN after it
   * @returns the link naming the same descendant under `newDn`
   */
  private replaceDnTail(dn: string, oldDn: string, newDn: string): string {
    const parts = parseDn(dn);
    const oldLength = parseDn(oldDn).length;
    return [...parts.slice(0, parts.length - oldLength), newDn].join(',');
  }

  /**
   * Get department path from an organization DN
   * Fetches the path attribute directly from the organization entry
   */
  private async getDepartmentPath(orgDn: string): Promise<string> {
    const pathAttr = this.organizationPathAttribute();
    try {
      // As the server: the path an entry is given is its organization's, whoever may read it
      const result = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: [pathAttr, 'ou', 'o'] },
        orgDn
      )) as SearchResult;

      if (!result.searchEntries || result.searchEntries.length === 0) {
        throw new Error(`Organization ${orgDn} not found`);
      }

      const org = result.searchEntries[0];

      // Return the path attribute if it exists
      if (org[pathAttr]) {
        const path = org[pathAttr];
        return Array.isArray(path) ? String(path[0]) : String(path);
      }

      // Fallback: construct path from ou or o attribute
      const ou = org.ou || org.o;
      if (ou) {
        const name = Array.isArray(ou) ? String(ou[0]) : String(ou);
        return `/${name}`;
      }

      // Last resort: use the DN
      this.logger.warn(
        `Organization ${orgDn} has no ${pathAttr} attribute, using DN`
      );
      return orgDn;
    } catch (err) {
      throw new Error(`Failed to fetch organization ${orgDn}: ${String(err)}`, {
        cause: err,
      });
    }
  }
}
