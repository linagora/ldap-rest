/**
 * @module plugins/ldap/ruleGroups
 *
 * Groups whose members follow a rule: the rule is stored on the group, in
 * `--rule-group-attribute`, and the server keeps the group's plain `member`
 * values up to date, on every write of an account and by a periodic full
 * recompute. Members of a rule group are not edited by hand.
 *
 * See `docs/usage/plugins/ldap/rule-groups.md` and
 * `docs/architecture/adr/0009-rule-groups.md`.
 */
import { Type, type Static } from '@sinclair/typebox';
import type { Express, Request } from 'express';

import DmPlugin, { defineRoute, type Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import { roleAttribute, type Schema } from '../../config/schema.js';
import type { Hooks } from '../../hooks.js';
import {
  BadRequestError,
  ConflictError,
  isAuthzRefusal,
  type Refusal,
} from '../../lib/errors.js';
import type {
  AttributesList,
  ModifyRequest,
  SearchResult,
} from '../../lib/ldapActions.js';
import { extractLdapCode } from '../../lib/ldapCodes.js';
import {
  confiningOrganizations,
  FIELD_ROLES,
  invalidRule,
  matchesRule,
  namedDns,
  parseRule,
  rebaseRule,
  RULE_FIELDS,
  RULE_LIMITS,
  ruleFilter,
  serializeRule,
  valuesOf,
  type MembershipRule,
  type RuleContext,
  type RuleField,
} from '../../lib/membershipRule.js';
import {
  escapeDnValue,
  escapeLdapFilter,
  isDnInBranch,
  isDummyMemberDn,
  normalizeDn,
} from '../../lib/utils.js';

import { groupsOptionsOf, organizationOptionsOf } from './ldap.options.js';
import { ruleGroupsOptions } from './ruleGroups.options.js';

/** The part of a flat entity this plugin reads */
interface AccountEntity {
  pluralName: string;
  base: string;
  mainAttribute: string;
  objectClass: string[];
  schema?: Schema;
}

/** The part of the groups plugin this plugin reads */
interface GroupsPlugin {
  base?: string;
  schema?: Schema;
}

type Entry = Record<string, unknown> & { dn: string };

interface RuleGroup {
  dn: string;
  raw: string;
  members: string[];
}

const MEMBER = 'member';

/** The refusal of a hand edit of a rule group's members */
const COMPUTED_MEMBERS: Refusal = {
  code: 'ruleGroupMembers',
  attribute: MEMBER,
};

/** The refusal of a rule selecting no account, the group left empty */
const NO_MATCH: Refusal = { code: 'ruleMatchesNone' };
const ROLE = 'membershipRule';
/** Entries a preview lists when the caller names no limit */
const PREVIEW_DEFAULT = 20;
/** The RDN value of the account a rule's authorization is judged on */
const PROBE = 'membership-rule-probe';

export const PreviewBody = Type.Object({
  rule: Type.Unknown(),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

export const PreviewResponse = Type.Object({
  count: Type.Integer(),
  entries: Type.Array(
    Type.Object({
      dn: Type.String(),
      id: Type.String(),
      displayName: Type.Optional(Type.String()),
      mail: Type.Optional(Type.String()),
    })
  ),
});

function sameDn(a: string, b: string): boolean {
  try {
    return normalizeDn(a) === normalizeDn(b);
  } catch {
    return a === b;
  }
}

function dnKey(dn: string): string {
  try {
    return normalizeDn(dn);
  } catch {
    return dn;
  }
}

function inBranch(dn: string, base: string): boolean {
  try {
    return isDnInBranch(dn, base);
  } catch {
    return false;
  }
}

/** The values a change gives an attribute, and whether it touches it at all */
function changed(
  changes: ModifyRequest,
  attribute: string
): { touched: boolean; values: string[] } {
  const wanted = attribute.toLowerCase();
  const values: string[] = [];
  let touched = false;
  for (const part of [changes.add, changes.replace]) {
    const key = Object.keys(part ?? {}).find(k => k.toLowerCase() === wanted);
    if (key === undefined) continue;
    touched = true;
    values.push(...valuesOf(part as Record<string, unknown>, key));
  }
  const removed = Array.isArray(changes.delete)
    ? changes.delete
    : Object.keys(changes.delete ?? {});
  if (removed.some(name => name.toLowerCase() === wanted)) touched = true;
  return { touched, values };
}

/** `entry` without `attribute`, whatever case it is spelled in */
function without<T extends Record<string, unknown>>(
  entry: T | undefined,
  attribute: string
): T {
  const wanted = attribute.toLowerCase();
  return Object.fromEntries(
    Object.entries(entry ?? {}).filter(([k]) => k.toLowerCase() !== wanted)
  ) as T;
}

export default class LdapRuleGroups extends DmPlugin {
  static optionDefinitions = ruleGroupsOptions;

  name = 'ldapRuleGroups';
  roles: Role[] = ['api', 'configurable', 'consistency'] as const;
  configApiKey = 'ruleGroups';

  dependencies = {
    ldapGroups: 'core/ldap/groups',
    ldapFlatGeneric: 'core/ldap/flatGeneric',
    onLdapChange: 'core/ldap/onChange',
  };

  readonly attribute: string;
  private readonly accounts: string;
  private readonly interval: number;
  private readonly top: string;
  private timer?: ReturnType<typeof setInterval>;
  /** Set while a full recompute runs, so a slow one is not overlapped */
  private running = false;

  constructor(server: DM) {
    super(server);
    const options = this.options(ruleGroupsOptions);
    this.attribute = options.rule_group_attribute;
    this.accounts = options.rule_group_accounts;
    this.interval = options.rule_group_recompute_interval;
    if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(this.attribute))
      throw new Error(
        `${this.name}: --rule-group-attribute must name the group attribute holding the rule`
      );
    if (!this.accounts)
      throw new Error(
        `${this.name}: --rule-group-accounts must name the entity whose accounts rules select`
      );
    if (this.interval !== 0 && this.interval < 60)
      throw new Error(
        `${this.name}: --rule-group-recompute-interval must be 0 (off) or at least 60 seconds`
      );
    this.top = organizationOptionsOf(this.config).ldap_top_organization;
    // A rule naming no organization is judged as a write on the top one
    if (!this.top)
      throw new Error(`${this.name}: --ldap-top-organization is required`);
  }

  init(): void {
    this.declareAttribute();
    if (this.interval === 0) return;
    this.timer = setInterval(
      () => this.recomputeSafely(),
      this.interval * 1000
    );
    this.timer.unref?.();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Without the account entity no rule can be read, and without a group base
   * no rule group can be found: both are refused at startup.
   */
  assertComposition(): void {
    if (!this.entity())
      throw new Error(
        `${this.name}: --rule-group-accounts names "${this.accounts}", which no loaded --ldap-flat-schema declares`
      );
    if (!this.groups()?.base)
      throw new Error(`${this.name}: core/ldap/groups has no group base`);
    this.declareAttribute();
  }

  hooks: Hooks = {
    ldapaddrequest: async ([dn, entry, req]) => {
      if (req) entry = await this.ruleOnCreate(dn, entry, req);
      return [dn, entry, req];
    },

    ldapmodifyrequest: async ([dn, changes, op, req]) => {
      if (req) changes = await this.ruleOnModify(dn, changes, req);
      return [dn, changes, op, req];
    },

    onLdapEntryChange: async (_dn, before, after, context) => {
      // Followed once the whole move or rename is, on onOrganizationMoved or
      // onReferencesRewritten
      if (context?.organizationMove || context?.renameCascade) return;
      await this.followAccount(
        before as Entry | null,
        after as Entry | null
      ).catch(err =>
        this.logger.error(`${this.name}: membership not followed:`, err)
      );
    },

    onLdapMove: async (oldDn, newDn, entry) => {
      await this.followAccount(
        { ...entry, dn: oldDn },
        { ...entry, dn: newDn }
      ).catch(err =>
        this.logger.error(`${this.name}: membership not followed:`, err)
      );
    },

    ldaprenamedone: async (oldDn, newDn, context) => {
      // Followed once the references are rewritten, on onReferencesRewritten
      if (context?.renameCascade) return;
      await this.followRename(oldDn, newDn).catch(err =>
        this.logger.error(`${this.name}: rules not rebased:`, err)
      );
    },

    onOrganizationMoved: async (oldDn, newDn) => {
      await this.followOrganization(oldDn, newDn).catch(err =>
        this.logger.error(`${this.name}: move not followed:`, err)
      );
    },

    onReferencesRewritten: async (oldDn, newDn) => {
      await this.followRename(oldDn, newDn, true).catch(err =>
        this.logger.error(`${this.name}: rules not rebased:`, err)
      );
      await this.followRenamedAccount(oldDn, newDn).catch(err =>
        this.logger.error(`${this.name}: membership not followed:`, err)
      );
    },
  };

  api(app: Express): void {
    /**
     * @openapi
     * summary: Preview the members of a membership rule
     * description: |
     *   Answers the accounts a membership rule selects, as the caller sees
     *   them: an account the caller may not read is neither listed nor
     *   counted. Nothing is saved. The rule is the one a rule group holds
     *   in `--rule-group-attribute`, see
     *   docs/usage/plugins/ldap/rule-groups.md; an invalid one answers 400.
     * tags:
     *   - Groups
     * requestBody:
     *   required: true
     *   content:
     *     application/json:
     *       example:
     *         rule:
     *           match: all
     *           conditions:
     *             - field: organization
     *               value: ou=Sales,ou=organization,dc=example,dc=com
     *               subOrganizations: true
     *             - field: state
     *               value: enabled
     *           exclude:
     *             - uid=bob,ou=users,dc=example,dc=com
     *         limit: 20
     * responses:
     *   '200':
     *     description: How many accounts match, and the first of them.
     *     content:
     *       application/json:
     *         example:
     *           count: 2
     *           entries:
     *             - dn: uid=alice,ou=users,dc=example,dc=com
     *               id: alice
     *               displayName: Alice Moreau
     *               mail: alice@example.com
     *   '400':
     *     description: Invalid rule.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    defineRoute(app, {
      method: 'post',
      path: `${this.config.api_prefix}/v1/ldap/groups/rule-preview`,
      body: PreviewBody,
      responses: { 200: PreviewResponse },
      handler: async ({ req, res, body }) => {
        res.json(await this.preview(body.rule, body.limit, req));
      },
    });
  }

  getConfigApiData(): Record<string, unknown> {
    const entity = this.entity();
    const context = this.context();
    const fields: Record<string, unknown> = {};
    for (const field of RULE_FIELDS) {
      const attribute = context?.attributes[field];
      if (!attribute) continue;
      fields[field] =
        field === 'state'
          ? { attribute, states: Object.keys(context.states) }
          : { attribute };
    }
    return {
      enabled: true,
      attribute: this.attribute,
      accounts: entity?.pluralName ?? this.accounts,
      recomputeInterval: this.interval,
      fields,
      limits: RULE_LIMITS,
      endpoints: {
        preview: `${this.config.api_prefix}/v1/ldap/groups/rule-preview`,
      },
    };
  }

  /** Recompute every rule group now; the periodic task calls this */
  async recomputeAll(): Promise<{
    groups: number;
    added: number;
    removed: number;
  }> {
    const context = this.context();
    const totals = { groups: 0, added: 0, removed: 0 };
    if (!context) return totals;
    for (const group of await this.ruleGroups(true)) {
      const rule = this.storedRule(group, context);
      if (!rule) continue;
      try {
        const { added, removed } = await this.recompute(group, rule);
        totals.groups += 1;
        totals.added += added;
        totals.removed += removed;
      } catch (err) {
        this.logger.warn(
          `${this.name}: ${group.dn} not recomputed: ${String(err)}`
        );
      }
    }
    if (totals.added || totals.removed)
      this.logger.info(
        `${this.name}: recomputed ${totals.groups} rule group(s), ${totals.added} member(s) added, ${totals.removed} removed`
      );
    return totals;
  }

  private recomputeSafely(): void {
    if (this.running) return;
    this.running = true;
    this.recomputeAll()
      .catch((err: unknown) =>
        this.logger.warn(`${this.name}: recompute failed: ${String(err)}`)
      )
      .finally(() => {
        this.running = false;
      });
  }

  private groups(): GroupsPlugin | undefined {
    return this.server.loadedPlugins['ldapGroups'] as GroupsPlugin | undefined;
  }

  private entity(): AccountEntity | undefined {
    const flat = this.server.loadedPlugins['ldapFlatGeneric'] as
      { instances?: AccountEntity[] } | undefined;
    return flat?.instances?.find(i => i.pluralName === this.accounts);
  }

  /** What rules are read against, from the account schema's roles */
  private context(): RuleContext | undefined {
    const entity = this.entity();
    if (!entity) return undefined;
    const attributes: Partial<Record<RuleField, string>> = {};
    for (const field of RULE_FIELDS) {
      const name = roleAttribute(entity.schema, FIELD_ROLES[field]);
      if (name) attributes[field] = name;
    }
    const states = attributes.state
      ? (entity.schema?.attributes[attributes.state]?.states ?? {})
      : {};
    return {
      attributes,
      states: Object.fromEntries(
        Object.entries(states).map(([k, v]) => [k, String(v)])
      ),
      accounts: entity.base,
      organizations: this.top,
    };
  }

  private requireContext(): { context: RuleContext; entity: AccountEntity } {
    const entity = this.entity();
    const context = this.context();
    if (!entity || !context)
      throw new Error(`${this.name}: no account entity "${this.accounts}"`);
    return { context, entity };
  }

  /**
   * Declare the rule attribute in the group schema, so the group routes
   * accept it and a client finds it by its role.
   */
  private declareAttribute(): void {
    const schema = this.groups()?.schema;
    if (!schema) return;
    const key = Object.keys(schema.attributes).find(
      k => k.toLowerCase() === this.attribute.toLowerCase()
    );
    const declared = key ? schema.attributes[key] : undefined;
    if (key) delete schema.attributes[key];
    schema.attributes[this.attribute] = {
      label: { en: 'Membership rule', fr: 'Règle d’appartenance' },
      ...declared,
      type: 'string',
      role: ROLE,
      maxLength: RULE_LIMITS.length,
    };
  }

  private placeholder(): string {
    return groupsOptionsOf(this.config).group_dummy_user;
  }

  private assertGroupDn(dn: string): void {
    const base = this.groups()?.base as string;
    if (!inBranch(dn, base) || sameDn(dn, base))
      throw new BadRequestError(
        `${this.attribute} is held by a group of ${base} only`,
        { code: 'invalidRule', attribute: this.attribute }
      );
  }

  /** A rule sent by a caller: read strictly, judged, and its DNs checked */
  private async acceptRule(
    raw: string[],
    req: Request
  ): Promise<MembershipRule> {
    if (raw.length !== 1)
      throw new BadRequestError(`${this.attribute} holds one rule`, {
        code: 'invalidRule',
        attribute: this.attribute,
      });
    const { context } = this.requireContext();
    const rule = parseRule(raw[0], context);
    await this.authorizeRule(rule, req);
    await this.checkNamedEntries(rule, req);
    return rule;
  }

  /**
   * A local administrator saves a rule only if every organization it is
   * confined to is one they write; a rule reaching beyond any organization
   * is judged as a write on the top organization. Each is asked of the
   * authorization plugins as the creation of an account linked there.
   */
  private async authorizeRule(
    rule: MembershipRule,
    req: Request
  ): Promise<void> {
    const { entity } = this.requireContext();
    const link = organizationOptionsOf(
      this.config
    ).ldap_organization_link_attribute;
    const probe = `${entity.mainAttribute}=${escapeDnValue(PROBE)},${entity.base}`;
    const targets = confiningOrganizations(rule) ?? [this.top];
    for (const organization of targets)
      await this.server.ldap.authorize('ldapaddrequest', [
        probe,
        {
          objectClass: entity.objectClass,
          ...(link ? { [link]: organization } : {}),
        },
        req,
      ]);
  }

  /**
   * The entries a rule names exist: a typo would otherwise empty the group
   * in silence. An included account must also be one the caller reads, as a
   * member added by hand is.
   */
  private async checkNamedEntries(
    rule: MembershipRule,
    req: Request
  ): Promise<void> {
    for (const [index, c] of rule.conditions.entries()) {
      if (!['organization', 'position', 'personalTitle'].includes(c.field))
        continue;
      if (!(await this.exists(c.value)))
        throw invalidRule(`${c.value} does not exist`, {
          condition: index + 1,
          field: c.field,
          value: c.value,
        });
    }
    for (const dn of rule.include ?? []) {
      let found = false;
      try {
        const res = (await this.server.ldap.search(
          { paged: false, scope: 'base', attributes: ['1.1'] },
          dn,
          req
        )) as SearchResult;
        found = res.searchEntries.length > 0;
      } catch (err) {
        if (isAuthzRefusal(err)) throw err;
        if (extractLdapCode(err) !== 32) throw err;
      }
      if (!found)
        throw invalidRule(`account ${dn} not found`, {
          field: 'include',
          value: dn,
        });
    }
  }

  private async exists(dn: string): Promise<boolean> {
    try {
      // As the server: the rule was judged first, this only shapes the answer
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['1.1'] },
        dn
      )) as SearchResult;
      return res.searchEntries.length > 0;
    } catch (err) {
      if (extractLdapCode(err) === 32) return false;
      throw err;
    }
  }

  /**
   * A group created with a rule is created with its members, computed in the
   * same write; members sent with it are refused.
   */
  private async ruleOnCreate(
    dn: string,
    entry: AttributesList,
    req: Request
  ): Promise<AttributesList> {
    const raw = valuesOf(entry, this.attribute);
    if (raw.length === 0) return entry;
    this.assertGroupDn(dn);
    const rule = await this.acceptRule(raw, req);
    const placeholder = this.placeholder();
    const sent = valuesOf(entry, MEMBER);
    if (sent.some(m => !isDummyMemberDn(m, placeholder)))
      throw new ConflictError(
        `The members of a rule group are computed by the server: ${dn} cannot be created with members`,
        COMPUTED_MEMBERS
      );
    const member = [
      ...sent,
      ...(await this.computeMembers(rule)).map(e => e.dn),
    ];
    if (member.length === 0) {
      if (!placeholder)
        throw new BadRequestError(
          'No account matches the rule, and a group cannot be empty without --group-dummy-user',
          NO_MATCH
        );
      member.push(placeholder);
    }
    return {
      ...without(without(entry, this.attribute), MEMBER),
      [this.attribute]: serializeRule(rule),
      [MEMBER]: member,
    };
  }

  /**
   * A rule set on a group brings the group's members in the same write; a
   * hand edit of the members of a rule group is refused. Taking the rule
   * away leaves the members as they are, the group static again.
   */
  private async ruleOnModify(
    dn: string,
    changes: ModifyRequest,
    req: Request
  ): Promise<ModifyRequest> {
    const rule = changed(changes, this.attribute);
    const members = changed(changes, MEMBER);
    if (!rule.touched && !members.touched) return changes;
    if (rule.touched && rule.values.length === 0) return changes;
    if (!rule.touched) {
      if (await this.holdsRule(dn))
        throw new ConflictError(
          `The members of ${dn} are computed by the server from its rule`,
          COMPUTED_MEMBERS
        );
      return changes;
    }
    this.assertGroupDn(dn);
    if (members.touched)
      throw new ConflictError(
        `The members of a rule group are computed by the server: ${dn} cannot be given members with its rule`,
        COMPUTED_MEMBERS
      );
    const accepted = await this.acceptRule(rule.values, req);
    const current = await this.currentMembers(dn);
    const next: ModifyRequest = {
      ...changes,
      add: without(changes.add, this.attribute),
      replace: {
        ...without(changes.replace, this.attribute),
        [this.attribute]: serializeRule(accepted),
      },
    };
    if (Object.keys(next.add as AttributesList).length === 0) delete next.add;
    if (current === undefined) return next;
    const diff = this.diff(
      current,
      (await this.computeMembers(accepted)).map(e => e.dn)
    );
    if (diff.add.length) next.add = { ...next.add, [MEMBER]: diff.add };
    if (diff.remove.length)
      next.delete = {
        ...(Array.isArray(changes.delete)
          ? Object.fromEntries(changes.delete.map(name => [name, []]))
          : changes.delete),
        [MEMBER]: diff.remove,
      };
    return next;
  }

  /** See {@link DmPlugin.computesReference}: the `member` of a rule group */
  async computesReference(holder: string, attribute: string): Promise<boolean> {
    return attribute.toLowerCase() === MEMBER && this.holdsRule(holder);
  }

  private async holdsRule(dn: string): Promise<boolean> {
    try {
      // As the server: the write was judged first, this only shapes the answer
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: [this.attribute] },
        dn
      )) as SearchResult;
      const entry = res.searchEntries[0];
      return Boolean(entry && valuesOf(entry, this.attribute).length);
    } catch {
      // The write itself meets what made the read fail
      return false;
    }
  }

  private async currentMembers(dn: string): Promise<string[] | undefined> {
    try {
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: [MEMBER] },
        dn
      )) as SearchResult;
      const entry = res.searchEntries[0];
      return entry ? valuesOf(entry, MEMBER) : undefined;
    } catch (err) {
      if (extractLdapCode(err) === 32) return undefined;
      throw err;
    }
  }

  /**
   * What brings `current` to `wanted`. The placeholder stays, as the groups
   * plugin keeps it, and comes back only when the group would be left empty.
   */
  private diff(
    current: string[],
    wanted: string[]
  ): { add: string[]; remove: string[] } {
    const placeholder = this.placeholder();
    const held = new Map(current.map(m => [dnKey(m), m]));
    const want = new Map(wanted.map(m => [dnKey(m), m]));
    const add = [...want].filter(([k]) => !held.has(k)).map(([, m]) => m);
    const remove = [...held]
      .filter(([k, m]) => !want.has(k) && !isDummyMemberDn(m, placeholder))
      .map(([, m]) => m);
    if (held.size - remove.length + add.length === 0) {
      if (!placeholder)
        throw new BadRequestError(
          'No account matches the rule, and a group cannot be empty without --group-dummy-user',
          NO_MATCH
        );
      add.push(placeholder);
    }
    return { add, remove };
  }

  /**
   * The accounts a rule selects: as the server, or as the caller when a
   * request is given, so that a preview counts only what the caller reads.
   */
  private async computeMembers(
    rule: MembershipRule,
    req?: Request
  ): Promise<Entry[]> {
    const { context, entity } = this.requireContext();
    const ldap = req ? this.server.ldap : this.server.ldap.system;
    const attributes = [
      entity.mainAttribute,
      ...Object.values(context.attributes),
      ...this.displayAttributes(entity),
    ];
    const found = new Map<string, Entry>();
    const filter = ruleFilter(
      rule,
      context,
      entity.objectClass,
      await this.subOrganizations(rule)
    );
    const pages = (await ldap.search(
      { scope: 'sub', filter, attributes, paged: { pageSize: 500 } },
      entity.base,
      req
    )) as AsyncGenerator<SearchResult>;
    for await (const page of pages)
      for (const entry of page.searchEntries as Entry[])
        if (matchesRule(rule, entry, context))
          found.set(dnKey(entry.dn), entry);
    const classes = this.classFilter(entity);
    for (const dn of rule.include ?? []) {
      if (found.has(dnKey(dn)) || rule.exclude?.some(x => sameDn(x, dn)))
        continue;
      try {
        const res = (await ldap.search(
          { paged: false, scope: 'base', filter: classes, attributes },
          dn,
          req
        )) as SearchResult;
        const entry = res.searchEntries[0] as Entry | undefined;
        if (entry) found.set(dnKey(entry.dn), entry);
      } catch (err) {
        if (extractLdapCode(err) !== 32) throw err;
      }
    }
    return [...found.values()];
  }

  private displayAttributes(entity: AccountEntity): string[] {
    return [
      roleAttribute(entity.schema, 'displayName'),
      roleAttribute(entity.schema, 'primaryEmail'),
    ].filter((a): a is string => Boolean(a));
  }

  private classFilter(entity: AccountEntity): string {
    const classes = entity.objectClass.filter(c => c.toLowerCase() !== 'top');
    return `(&${classes.map(c => `(objectClass=${escapeLdapFilter(c)})`).join('')})`;
  }

  /**
   * The organizations below each organization a rule takes with its
   * sub-organizations, read as the server: they only widen a filter whose
   * results are judged as the caller.
   */
  private async subOrganizations(
    rule: MembershipRule
  ): Promise<Map<string, string[]>> {
    const below = new Map<string, string[]>();
    const classes = organizationOptionsOf(
      this.config
    ).ldap_organization_class.filter(c => c.toLowerCase() !== 'top');
    const filter = classes.length
      ? `(|${classes.map(c => `(objectClass=${escapeLdapFilter(c)})`).join('')})`
      : '(objectClass=*)';
    for (const c of rule.conditions) {
      if (c.field !== 'organization' || !c.subOrganizations) continue;
      if (below.has(c.value)) continue;
      const dns: string[] = [];
      try {
        const pages = (await this.server.ldap.system.search(
          {
            scope: 'sub',
            filter,
            attributes: ['1.1'],
            paged: { pageSize: 500 },
          },
          c.value
        )) as AsyncGenerator<SearchResult>;
        for await (const page of pages)
          for (const entry of page.searchEntries)
            if (!sameDn(entry.dn, c.value)) dns.push(entry.dn);
      } catch (err) {
        if (extractLdapCode(err) !== 32) throw err;
      }
      below.set(c.value, dns);
    }
    return below;
  }

  private async preview(
    raw: unknown,
    limit: number | undefined,
    req: Request
  ): Promise<Static<typeof PreviewResponse>> {
    const { context, entity } = this.requireContext();
    const rule = parseRule(raw, context);
    const matched = await this.computeMembers(rule, req);
    const [display, mail] = [
      roleAttribute(entity.schema, 'displayName'),
      roleAttribute(entity.schema, 'primaryEmail'),
    ];
    const entries = matched
      .map(entry => {
        const first = (attribute?: string): string | undefined =>
          attribute ? valuesOf(entry, attribute)[0] : undefined;
        const displayName = first(display);
        const address = first(mail);
        return {
          dn: entry.dn,
          id: first(entity.mainAttribute) ?? '',
          ...(displayName !== undefined ? { displayName } : {}),
          ...(address !== undefined ? { mail: address } : {}),
        };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    return {
      count: entries.length,
      entries: entries.slice(0, limit ?? PREVIEW_DEFAULT),
    };
  }

  /**
   * Every rule group of the group base, as the server; those in the trash
   * only with `includeTrash`
   */
  private async ruleGroups(
    withMembers: boolean,
    includeTrash = false
  ): Promise<RuleGroup[]> {
    const base = this.groups()?.base;
    if (!base) return [];
    const pages = (await this.server.ldap.system.search(
      {
        scope: 'sub',
        filter: `(${this.attribute}=*)`,
        attributes: withMembers ? [this.attribute, MEMBER] : [this.attribute],
        paged: { pageSize: 500 },
        includeTrash,
      },
      base
    )) as AsyncGenerator<SearchResult>;
    const groups: RuleGroup[] = [];
    for await (const page of pages)
      for (const entry of page.searchEntries) {
        const raw = valuesOf(entry, this.attribute)[0];
        if (raw)
          groups.push({
            dn: entry.dn,
            raw,
            members: withMembers ? valuesOf(entry, MEMBER) : [],
          });
      }
    return groups;
  }

  /** A stored rule, or undefined, said once in the log, when it is invalid */
  private storedRule(
    group: RuleGroup,
    context: RuleContext
  ): MembershipRule | undefined {
    try {
      return parseRule(group.raw, context);
    } catch (err) {
      this.logger.warn(
        `${this.name}: ${group.dn} holds an invalid rule, left as it is: ${err instanceof Error ? err.message : String(err)}`
      );
      return undefined;
    }
  }

  private async recompute(
    group: RuleGroup,
    rule: MembershipRule
  ): Promise<{ added: number; removed: number }> {
    const wanted = (await this.computeMembers(rule)).map(e => e.dn);
    const { add, remove } = this.diff(group.members, wanted);
    await this.writeMembers(group.dn, add, remove, group.members);
    const placeholder = this.placeholder();
    return {
      added: add.filter(m => !isDummyMemberDn(m, placeholder)).length,
      removed: remove.length,
    };
  }

  /**
   * Add and remove members as the server, against the members held: the
   * directory refuses an add of a value already there and a delete of one
   * that is not, and the directory's referential integrity, or the groups
   * plugin, may have made the change already. A write meeting another one
   * reads the members again, once.
   *
   * @param current the members just read, if they were
   */
  private async writeMembers(
    dn: string,
    add: string[],
    remove: string[],
    current?: string[],
    retry = true
  ): Promise<void> {
    if (add.length === 0 && remove.length === 0) return;
    const held = current ?? (await this.currentMembers(dn));
    if (held === undefined) return;
    const keys = new Set(held.map(dnKey));
    const nextAdd = add.filter(m => !keys.has(dnKey(m)));
    const nextRemove = remove.filter(m => keys.has(dnKey(m)));
    const placeholder = this.placeholder();
    if (keys.size - nextRemove.length + nextAdd.length === 0 && placeholder)
      nextAdd.push(placeholder);
    if (nextAdd.length === 0 && nextRemove.length === 0) return;
    const changes: ModifyRequest = {};
    if (nextAdd.length) changes.add = { [MEMBER]: nextAdd };
    if (nextRemove.length) changes.delete = { [MEMBER]: nextRemove };
    try {
      await this.server.ldap.system.modify(dn, changes);
    } catch (err) {
      const code = extractLdapCode(err);
      if (!retry || (code !== 16 && code !== 20 && code !== 65)) throw err;
      await this.writeMembers(dn, add, remove, undefined, false);
    }
  }

  /** Whether an entry is one of the accounts rules select */
  private isAccount(entry: Entry | null, entity: AccountEntity): boolean {
    if (!entry?.dn) return false;
    if (!inBranch(entry.dn, entity.base) || sameDn(entry.dn, entity.base))
      return false;
    const held = valuesOf(entry, 'objectClass').map(c => c.toLowerCase());
    return entity.objectClass
      .map(c => c.toLowerCase())
      .every(c => c === 'top' || held.includes(c));
  }

  /** Whether a write changed anything a rule reads */
  private relevant(before: Entry, after: Entry, context: RuleContext): boolean {
    const norm = (entry: Entry, attribute: string): string =>
      valuesOf(entry, attribute)
        .map(v => v.toLowerCase())
        .sort()
        .join('\n');
    return Object.values(context.attributes).some(
      attribute => norm(before, attribute) !== norm(after, attribute)
    );
  }

  /**
   * Follow one account through a write: each rule group it enters or leaves
   * gets that one member added or removed. Only the rule groups are read,
   * and only those whose verdict changed are written; what this misses, the
   * periodic recompute catches.
   *
   * A rule is read again just before its group is written, and the account
   * judged on it: a rename may have rewritten the rule since it was listed,
   * and the copy would take out an account that follows the new name.
   */
  private async followAccount(
    before: Entry | null,
    after: Entry | null
  ): Promise<void> {
    const entity = this.entity();
    const context = this.context();
    if (!entity || !context) return;
    const was = this.isAccount(before, entity) ? before : null;
    const is = this.isAccount(after, entity) ? after : null;
    if (!was && !is) return;
    const moved = Boolean(was && is && !sameDn(was.dn, is.dn));
    if (was && is && !moved && !this.relevant(was, is, context)) return;
    const judge = (group: RuleGroup): { add: string[]; remove: string[] } => {
      const rule = this.storedRule(group, context);
      if (!rule) return { add: [], remove: [] };
      const wasIn = was ? matchesRule(rule, was, context) : false;
      const isIn = is ? matchesRule(rule, is, context) : false;
      return {
        add: isIn && is && (moved || !wasIn) ? [is.dn] : [],
        remove: wasIn && was && (moved || !isIn) ? [was.dn] : [],
      };
    };
    for (const group of await this.ruleGroups(false)) {
      let { add, remove } = judge(group);
      if (add.length === 0 && remove.length === 0) continue;
      try {
        const raw = await this.freshRule(group.dn);
        if (!raw) continue;
        if (raw !== group.raw) ({ add, remove } = judge({ ...group, raw }));
        await this.writeMembers(group.dn, add, remove);
      } catch (err) {
        this.logger.warn(
          `${this.name}: ${group.dn} not updated for ${(is ?? was)!.dn}: ${String(err)}`
        );
      }
    }
  }

  /**
   * An account renamed by its route: its new DN takes the place of the old
   * one in the rule groups it is in. Called once the rules naming it follow
   * it, so that one including or excluding it is read with its new DN.
   */
  private async followRenamedAccount(
    oldDn: string,
    newDn: string
  ): Promise<void> {
    const entity = this.entity();
    const context = this.context();
    if (!entity || !context || !inBranch(newDn, entity.base)) return;
    const entry = await this.freshEntry(newDn, [
      'objectClass',
      ...Object.values(context.attributes),
    ]);
    if (entry)
      await this.followAccount(
        { ...entry, dn: oldDn },
        { ...entry, dn: newDn }
      );
  }

  /**
   * A rule group back from the trash: its members, left as they were while
   * it was there, are computed again from its rule. Any other entry is left
   * alone; a restored account joins its groups as any account arriving does.
   */
  private async recomputeRestored(dn: string): Promise<void> {
    const context = this.context();
    if (!context) return;
    let entry: Entry | undefined;
    try {
      // As the server: the restore was judged, this keeps the group in step
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: [this.attribute, MEMBER] },
        dn
      )) as SearchResult;
      entry = res.searchEntries[0];
    } catch (err) {
      if (extractLdapCode(err) !== 32) throw err;
    }
    const raw = entry ? valuesOf(entry, this.attribute)[0] : undefined;
    if (!entry || !raw) return;
    const group: RuleGroup = { dn, raw, members: valuesOf(entry, MEMBER) };
    const rule = this.storedRule(group, context);
    if (rule) await this.recompute(group, rule);
  }

  /**
   * The rule a group holds now, past the cache.
   *
   * @param dn group to read
   * @returns its rule as stored, or undefined when it has none or is gone
   */
  private async freshRule(dn: string): Promise<string | undefined> {
    const entry = await this.freshEntry(dn, [this.attribute]);
    return entry ? valuesOf(entry, this.attribute)[0] : undefined;
  }

  /** An entry as it is now, past the cache; undefined when it is gone */
  private async freshEntry(
    dn: string,
    attributes: string[]
  ): Promise<Entry | undefined> {
    this.server.ldap.invalidateCache(dn);
    try {
      // As the server: what follows is written as the server
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes },
        dn
      )) as SearchResult;
      return res.searchEntries[0];
    } catch (err) {
      if (extractLdapCode(err) === 32) return undefined;
      throw err;
    }
  }

  /**
   * An entry renamed or moved: the rules naming it, or an entry below it,
   * follow it, and their groups are recomputed. A move into or out of the
   * trash is a delete or a restore, not a new name. An organization
   * `core/ldap/departmentSync` follows is left to {@link followOrganization},
   * once the links of its accounts name it as it now is: recomputed now, its
   * groups would lose every account of the subtree until then.
   *
   * @param oldDn the entry's DN before
   * @param newDn its DN now
   * @param skipped whether the writes of the accounts naming the entry were
   *   skipped (`renameCascade`): the groups whose rule named the new DN
   *   already, one deleted earlier say, gain these accounts as well
   */
  private async followRename(
    oldDn: string,
    newDn: string,
    skipped = false
  ): Promise<void> {
    const trash = this.config.trash_base;
    if (trash && (inBranch(oldDn, trash) || inBranch(newDn, trash))) {
      if (inBranch(oldDn, trash) && !inBranch(newDn, trash))
        await this.recomputeRestored(newDn);
      return;
    }
    if (this.followedByDepartmentSync(oldDn)) return;
    await this.rebaseRules(oldDn, newDn, !skipped);
    if (skipped)
      await this.recomputeWhere(
        rule => namedDns(rule).some(dn => inBranch(dn, newDn)),
        `${oldDn} was renamed to ${newDn}`
      );
  }

  /**
   * An organization moved, and its subtree followed: the rules naming it, or
   * an organization below it, follow it, then every rule group naming an
   * organization the accounts left or joined is recomputed, once. The writes
   * of the follow itself were skipped (`organizationMove`); a retry of a
   * move that answered 207 comes here again, and repairs what it left.
   */
  private async followOrganization(
    oldDn: string,
    newDn: string
  ): Promise<void> {
    await this.rebaseRules(oldDn, newDn, false);
    // In the subtree, or above it, where it was or where it is now
    const touched = (org: string): boolean =>
      inBranch(org, newDn) || inBranch(oldDn, org) || inBranch(newDn, org);
    await this.recomputeWhere(
      rule =>
        rule.conditions.some(
          c => c.field === 'organization' && touched(String(c.value))
        ),
      `${oldDn} moved to ${newDn}`
    );
  }

  /**
   * Recompute the rule groups whose rule is concerned, one after the other.
   *
   * @param concerned tells it of a rule
   * @param after what happened, for the log of a group that fails
   */
  private async recomputeWhere(
    concerned: (rule: MembershipRule) => boolean,
    after: string
  ): Promise<void> {
    const context = this.context();
    if (!context) return;
    for (const group of await this.ruleGroups(true)) {
      const rule = this.storedRule(group, context);
      if (!rule || !concerned(rule)) continue;
      try {
        await this.recompute(group, rule);
      } catch (err) {
        this.logger.warn(
          `${this.name}: ${group.dn} not recomputed after ${after}: ${String(err)}`
        );
      }
    }
  }

  /**
   * Whether `core/ldap/departmentSync` follows the move of this entry, and
   * tells it on `onOrganizationMoved`.
   */
  private followedByDepartmentSync(dn: string): boolean {
    const sync = this.server.loadedPlugins.ldapDepartmentSync as
      { follows?(dn: string): boolean } | undefined;
    return sync?.follows?.(dn) ?? false;
  }

  /**
   * Rewrite the rules naming a renamed entry, or an entry below it. The rule
   * of a trashed group follows too, so that a restore brings it back naming
   * the entry as it is named now; its members are left as they are until the
   * restore, which recomputes them.
   *
   * Each rule is read again just before it is rewritten: the recomputes in
   * between take seconds, and another move may have rewritten it meanwhile
   * (a child organization moved at the same time). Rebasing the copy listed
   * first would overwrite that move's work.
   *
   * @param oldDn the entry's DN before
   * @param newDn its DN now
   * @param recompute whether to recompute each group rewritten
   */
  private async rebaseRules(
    oldDn: string,
    newDn: string,
    recompute: boolean
  ): Promise<void> {
    const trash = this.config.trash_base;
    const context = this.context();
    if (!context) return;
    for (const listed of await this.ruleGroups(false, true)) {
      const stale = this.storedRule(listed, context);
      if (!stale || !rebaseRule(stale, oldDn, newDn)) continue;
      try {
        const raw = await this.freshRule(listed.dn);
        if (!raw) continue;
        const group: RuleGroup = { ...listed, raw };
        const rule = this.storedRule(group, context);
        const rebased = rule && rebaseRule(rule, oldDn, newDn);
        if (!rebased) continue;
        await this.server.ldap.system.modify(group.dn, {
          replace: { [this.attribute]: serializeRule(rebased) },
        });
        if (!recompute || (trash && inBranch(group.dn, trash))) continue;
        group.members = (await this.currentMembers(group.dn)) ?? [];
        await this.recompute(group, rebased);
      } catch (err) {
        this.logger.warn(
          `${this.name}: the rule of ${listed.dn} could not follow ${oldDn} to ${newDn}: ${String(err)}`
        );
      }
    }
  }
}
