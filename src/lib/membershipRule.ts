/**
 * @module lib/membershipRule
 *
 * The rule of a rule-based group: its restricted JSON form, its strict
 * validation, its evaluation against one account, and the LDAP filter
 * selecting the accounts it may match. See
 * `docs/usage/plugins/ldap/rule-groups.md`.
 * @group Libraries
 */
import { BadRequestError, type Refusal } from './errors.js';
import type { AttributeValue } from './ldapActions.js';
import {
  escapeLdapFilter,
  isDnInBranch,
  isDnSyntax,
  normalizeDn,
  parseDn,
} from './utils.js';

export const RULE_FIELDS = [
  'organization',
  'position',
  'personalTitle',
  'state',
  'mailDomain',
] as const;
export type RuleField = (typeof RULE_FIELDS)[number];

/** The account schema role each field reads */
export const FIELD_ROLES: Record<RuleField, string> = {
  organization: 'organizationLink',
  position: 'position',
  personalTitle: 'personalTitle',
  state: 'accountStatus',
  mailDomain: 'primaryEmail',
};

export const RULE_LIMITS = {
  /** Characters of the stored JSON */
  length: 65536,
  conditions: 20,
  /** Accounts in `include`, and in `exclude` */
  accounts: 500,
  /** Characters of one condition value */
  value: 1024,
} as const;

export interface RuleCondition {
  field: RuleField;
  value: string;
  /** Organization only: the organizations below it match too */
  subOrganizations?: boolean;
}

export interface MembershipRule {
  match: 'all' | 'any';
  conditions: RuleCondition[];
  include?: string[];
  exclude?: string[];
}

/** What a rule is judged and evaluated against: the account entity */
export interface RuleContext {
  /** The account attribute each field reads, for those the schema declares */
  attributes: Partial<Record<RuleField, string>>;
  /** The named states of the `state` attribute */
  states: Record<string, string>;
  /** The branch the accounts lie in */
  accounts: string;
  /** The branch an organization condition must lie in */
  organizations: string;
}

const DOMAIN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const DN_FIELDS: RuleField[] = ['organization', 'position', 'personalTitle'];

/** What a refused rule tells a client besides its sentence */
export type RuleFault = Pick<Refusal, 'condition' | 'field' | 'value'>;

/**
 * A refused rule: its sentence, and `invalidRule` with the condition, field
 * and value at fault when there are, for a client to show next to them.
 */
export function invalidRule(
  message: string,
  fault: RuleFault = {}
): BadRequestError {
  return new BadRequestError(`Invalid membership rule: ${message}`, {
    code: 'invalidRule',
    ...fault,
  });
}

const invalid = invalidRule;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function onlyKeys(
  value: Record<string, unknown>,
  allowed: string[],
  where: string,
  fault?: RuleFault
): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key))
      throw invalid(`unknown key "${key}" ${where}`, fault);
}

/** Whether two values name the same thing: as DNs when both are, else caseless */
function sameValue(a: string, b: string): boolean {
  try {
    if (isDnSyntax(a) && isDnSyntax(b))
      return normalizeDn(a) === normalizeDn(b);
  } catch {
    // Not comparable as DNs: compared as text below
  }
  return a.toLowerCase() === b.toLowerCase();
}

function inBranch(dn: string, base: string): boolean {
  try {
    return isDnInBranch(dn, base);
  } catch {
    return false;
  }
}

function sameDn(a: string, b: string): boolean {
  try {
    return normalizeDn(a) === normalizeDn(b);
  } catch {
    return false;
  }
}

function accountList(
  value: unknown,
  key: string,
  context: RuleContext
): string[] | undefined {
  if (value === undefined) return undefined;
  const field = { field: key };
  if (!Array.isArray(value))
    throw invalid(`"${key}" must be an array of DNs`, field);
  if (value.length > RULE_LIMITS.accounts)
    throw invalid(
      `"${key}" holds at most ${RULE_LIMITS.accounts} accounts`,
      field
    );
  const seen = new Map<string, string>();
  for (const dn of value) {
    if (
      typeof dn !== 'string' ||
      dn.length > RULE_LIMITS.value ||
      !isDnSyntax(dn)
    )
      throw invalid(`"${key}" holds a value that is not a DN`, field);
    if (!inBranch(dn, context.accounts) || sameDn(dn, context.accounts))
      throw invalid(`${dn} is not an account of ${context.accounts}`, {
        ...field,
        value: dn,
      });
    seen.set(normalizeDn(dn), dn);
  }
  return seen.size ? [...seen.values()] : undefined;
}

function condition(
  value: unknown,
  index: number,
  context: RuleContext
): RuleCondition {
  const where = `in condition ${index + 1}`;
  const at: RuleFault = { condition: index + 1 };
  if (!isPlainObject(value))
    throw invalid(`condition ${index + 1} is not an object`, at);
  onlyKeys(value, ['field', 'value', 'subOrganizations'], where, at);
  const field = value.field;
  if (typeof field !== 'string' || !RULE_FIELDS.includes(field as RuleField))
    throw invalid(
      `"field" ${where} must be one of ${RULE_FIELDS.join(', ')}`,
      at
    );
  const name = field as RuleField;
  at.field = name;
  if (!context.attributes[name])
    throw invalid(
      `the accounts declare no attribute with the ${FIELD_ROLES[name]} role, "${name}" cannot be used`,
      at
    );
  const given = value.value;
  if (
    typeof given !== 'string' ||
    !given.trim() ||
    given.length > RULE_LIMITS.value
  )
    throw invalid(
      `"value" ${where} must be a non-empty string of at most ${RULE_LIMITS.value} characters`,
      at
    );
  let text: string = given;
  if (value.subOrganizations !== undefined) {
    if (name !== 'organization')
      throw invalid(
        `"subOrganizations" ${where} applies to organization only`,
        at
      );
    if (typeof value.subOrganizations !== 'boolean')
      throw invalid(`"subOrganizations" ${where} must be a boolean`, at);
  }
  const atValue: RuleFault = { ...at, value: text };
  if (DN_FIELDS.includes(name) && !isDnSyntax(text))
    throw invalid(`"value" ${where} must be a DN`, atValue);
  if (name === 'organization' && !inBranch(text, context.organizations))
    throw invalid(
      `${text} is not an organization of ${context.organizations}`,
      atValue
    );
  if (name === 'state' && !Object.hasOwn(context.states, text))
    throw invalid(
      `"${text}" is not a state; known: ${Object.keys(context.states).join(', ')}`,
      atValue
    );
  if (name === 'mailDomain') {
    text = text.toLowerCase();
    if (!DOMAIN.test(text))
      throw invalid(`"${text}" is not a domain name`, { ...at, value: text });
  }
  return {
    field: name,
    value: text,
    ...(value.subOrganizations === true ? { subOrganizations: true } : {}),
  };
}

/**
 * Read a rule, as a client sends it (an object, or its JSON) or as the
 * directory holds it, and refuse anything that is not exactly the restricted
 * form.
 *
 * @throws BadRequestError naming what is wrong
 */
export function parseRule(
  input: unknown,
  context: RuleContext
): MembershipRule {
  let value = input;
  if (typeof value === 'string') {
    if (value.length > RULE_LIMITS.length)
      throw invalid(`longer than ${RULE_LIMITS.length} characters`);
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      throw invalid('not JSON');
    }
  }
  if (!isPlainObject(value)) throw invalid('not an object');
  onlyKeys(value, ['match', 'conditions', 'include', 'exclude'], 'in the rule');
  if (value.match !== 'all' && value.match !== 'any')
    throw invalid('"match" must be "all" or "any"');
  if (!Array.isArray(value.conditions) || value.conditions.length === 0)
    throw invalid('"conditions" must be a non-empty array');
  if (value.conditions.length > RULE_LIMITS.conditions)
    throw invalid(`at most ${RULE_LIMITS.conditions} conditions`);
  const rule: MembershipRule = {
    match: value.match,
    conditions: value.conditions.map((c, i) => condition(c, i, context)),
  };
  const include = accountList(value.include, 'include', context);
  const exclude = accountList(value.exclude, 'exclude', context);
  if (include) rule.include = include;
  if (exclude) rule.exclude = exclude;
  if (serializeRule(rule).length > RULE_LIMITS.length)
    throw invalid(`longer than ${RULE_LIMITS.length} characters`);
  return rule;
}

/** The rule as stored: one spelling for one rule */
export function serializeRule(rule: MembershipRule): string {
  return JSON.stringify({
    match: rule.match,
    conditions: rule.conditions.map(c => ({
      field: c.field,
      value: c.value,
      ...(c.subOrganizations ? { subOrganizations: true } : {}),
    })),
    ...(rule.include?.length ? { include: rule.include } : {}),
    ...(rule.exclude?.length ? { exclude: rule.exclude } : {}),
  });
}

/**
 * The organizations whose conditions keep every account the rule selects
 * inside them, or `undefined` when the rule reaches beyond any organization:
 * `all` with an organization among its conditions, or `any` of organizations
 * only.
 */
export function confiningOrganizations(
  rule: MembershipRule
): string[] | undefined {
  const organizations = rule.conditions
    .filter(c => c.field === 'organization')
    .map(c => c.value);
  if (organizations.length === 0) return undefined;
  if (rule.match === 'any' && organizations.length !== rule.conditions.length)
    return undefined;
  return organizations;
}

/** The values of an attribute, whatever case the entry spells its name in */
export function valuesOf(
  entry: Record<string, unknown>,
  attribute: string
): string[] {
  const wanted = attribute.toLowerCase();
  const key = Object.keys(entry).find(k => k.toLowerCase() === wanted);
  const value = key === undefined ? undefined : (entry[key] as AttributeValue);
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]).map(v => String(v));
}

function holds(
  c: RuleCondition,
  entry: Record<string, unknown>,
  context: RuleContext
): boolean {
  const attribute = context.attributes[c.field];
  if (!attribute) return false;
  const values = valuesOf(entry, attribute);
  switch (c.field) {
    case 'organization':
      return values.some(link =>
        c.subOrganizations ? inBranch(link, c.value) : sameDn(link, c.value)
      );
    case 'state': {
      const stored = context.states[c.value];
      return stored !== undefined && values.some(v => sameValue(v, stored));
    }
    case 'mailDomain':
      return values.some(
        mail => mail.slice(mail.lastIndexOf('@') + 1).toLowerCase() === c.value
      );
    default:
      return values.some(v => sameValue(v, c.value));
  }
}

/**
 * Whether an account belongs to a rule group: excluded, never; included,
 * always; otherwise as its conditions say.
 *
 * @param entry the account, its `dn` included
 */
export function matchesRule(
  rule: MembershipRule,
  entry: Record<string, unknown>,
  context: RuleContext
): boolean {
  const dn = String(entry.dn);
  if (rule.exclude?.some(other => sameDn(other, dn))) return false;
  if (rule.include?.some(other => sameDn(other, dn))) return true;
  const verdicts = rule.conditions.map(c => holds(c, entry, context));
  return rule.match === 'all'
    ? verdicts.every(Boolean)
    : verdicts.some(Boolean);
}

/**
 * The LDAP filter of the accounts a rule's conditions select, every value
 * escaped. A directory matches no DN by its branch, so an organization taken
 * with its sub-organizations is the list of them, which the caller resolves
 * into `below`.
 *
 * @param classes the account classes, each one required
 * @param below the organizations under each organization condition, by its value
 */
export function ruleFilter(
  rule: MembershipRule,
  context: RuleContext,
  classes: string[],
  below: Map<string, string[]> = new Map()
): string {
  const equal = (attribute: string, value: string): string =>
    `(${attribute}=${escapeLdapFilter(value)})`;
  const parts = rule.conditions.map(c => {
    const attribute = context.attributes[c.field] as string;
    switch (c.field) {
      case 'organization': {
        const orgs = [
          c.value,
          ...(c.subOrganizations ? (below.get(c.value) ?? []) : []),
        ];
        return orgs.length === 1
          ? equal(attribute, c.value)
          : `(|${orgs.map(o => equal(attribute, o)).join('')})`;
      }
      case 'state':
        return equal(attribute, context.states[c.value]);
      case 'mailDomain':
        return `(${attribute}=*${escapeLdapFilter(`@${c.value}`)})`;
      default:
        return equal(attribute, c.value);
    }
  });
  const conditions =
    rule.match === 'all' ? parts.join('') : `(|${parts.join('')})`;
  const required = classes
    .filter(name => name.toLowerCase() !== 'top')
    .map(name => equal('objectClass', name))
    .join('');
  return `(&${required}${conditions})`;
}

/** The DNs a rule names, each one of them */
export function namedDns(rule: MembershipRule): string[] {
  return [
    ...rule.conditions
      .filter(c => DN_FIELDS.includes(c.field))
      .map(c => c.value),
    ...(rule.include ?? []),
    ...(rule.exclude ?? []),
  ];
}

/**
 * The rule following an entry renamed or moved from `oldDn` to `newDn`: each
 * DN it names at or below `oldDn` is rewritten under `newDn`. `undefined`
 * when it names none.
 */
export function rebaseRule(
  rule: MembershipRule,
  oldDn: string,
  newDn: string
): MembershipRule | undefined {
  if (!namedDns(rule).some(dn => inBranch(dn, oldDn))) return undefined;
  const depth = parseDn(oldDn).length;
  const rebase = (dn: string): string => {
    if (!inBranch(dn, oldDn)) return dn;
    const rdns = parseDn(dn);
    return [...rdns.slice(0, rdns.length - depth), newDn].join(',');
  };
  return {
    match: rule.match,
    conditions: rule.conditions.map(c =>
      DN_FIELDS.includes(c.field) ? { ...c, value: rebase(c.value) } : c
    ),
    ...(rule.include ? { include: rule.include.map(rebase) } : {}),
    ...(rule.exclude ? { exclude: rule.exclude.map(rebase) } : {}),
  };
}
