import { expect } from 'chai';

import { BadRequestError } from '../../src/lib/errors';
import {
  confiningOrganizations,
  matchesRule,
  parseRule,
  rebaseRule,
  ruleFilter,
  serializeRule,
  type RuleContext,
} from '../../src/lib/membershipRule';

const TOP = 'ou=organization,dc=example,dc=com';
const SALES = `ou=Sales,${TOP}`;
const GERMANY = `ou=Germany,${SALES}`;
const HR = `ou=HR,${TOP}`;
const USERS = 'ou=users,dc=example,dc=com';
const ACTIVE = 'cn=active,ou=status,dc=example,dc=com';
const MANAGER = 'cn=Manager,ou=positions,dc=example,dc=com';

const context: RuleContext = {
  attributes: {
    organization: 'twakeDepartmentLink',
    position: 'title',
    personalTitle: 'personalTitle',
    state: 'twakeAccountStatus',
    mailDomain: 'mail',
  },
  states: {
    enabled: ACTIVE,
    disabled: 'cn=disabled,ou=status,dc=example,dc=com',
  },
  accounts: USERS,
  organizations: TOP,
};

const refused = (input: unknown, ctx = context): string => {
  try {
    parseRule(input, ctx);
  } catch (err) {
    expect(err).to.be.instanceOf(BadRequestError);
    return (err as Error).message;
  }
  throw new Error('accepted');
};

const account = (
  uid: string,
  attrs: Record<string, unknown>
): Record<string, unknown> => ({
  dn: `uid=${uid},${USERS}`,
  ...attrs,
});

describe('membershipRule', () => {
  describe('parseRule', () => {
    it('reads a rule given as an object or as its JSON, in one spelling', () => {
      const rule = {
        match: 'all',
        conditions: [
          { field: 'organization', value: SALES, subOrganizations: true },
          { field: 'mailDomain', value: 'Example.COM' },
        ],
        exclude: [`uid=bob,${USERS}`],
      };
      const parsed = parseRule(rule, context);
      expect(parseRule(JSON.stringify(rule), context)).to.deep.equal(parsed);
      expect(parsed.conditions[1].value).to.equal('example.com');
      expect(JSON.parse(serializeRule(parsed))).to.deep.equal({
        ...rule,
        conditions: [
          rule.conditions[0],
          { field: 'mailDomain', value: 'example.com' },
        ],
      });
    });

    it('refuses anything outside the restricted form', () => {
      expect(refused('not json')).to.match(/not JSON/);
      expect(refused([])).to.match(/not an object/);
      expect(refused({ match: 'all', conditions: [], extra: 1 })).to.match(
        /unknown key "extra"/
      );
      expect(refused({ match: 'some', conditions: [] })).to.match(/"match"/);
      expect(refused({ match: 'all', conditions: [] })).to.match(/non-empty/);
      expect(
        refused({ match: 'all', conditions: [{ field: 'uid', value: 'x' }] })
      ).to.match(/"field"/);
      expect(
        refused({
          match: 'all',
          conditions: [{ field: 'state', value: 'enabled', filter: '(uid=*)' }],
        })
      ).to.match(/unknown key "filter"/);
      expect(
        refused({
          match: 'all',
          conditions: [{ field: 'state', value: 'gone' }],
        })
      ).to.match(/not a state/);
      expect(
        refused({
          match: 'all',
          conditions: [
            { field: 'organization', value: 'ou=Elsewhere,dc=other' },
          ],
        })
      ).to.match(/not an organization of/);
      expect(
        refused({
          match: 'all',
          conditions: [{ field: 'position', value: 'not a dn' }],
        })
      ).to.match(/must be a DN/);
      expect(
        refused({
          match: 'all',
          conditions: [{ field: 'mailDomain', value: '*)(uid=*' }],
        })
      ).to.match(/not a domain name/);
      expect(
        refused({
          match: 'all',
          conditions: [
            { field: 'state', value: 'enabled', subOrganizations: true },
          ],
        })
      ).to.match(/organization only/);
      expect(
        refused({
          match: 'all',
          conditions: [{ field: 'state', value: 'enabled' }],
          include: ['uid=x,ou=elsewhere,dc=example,dc=com'],
        })
      ).to.match(/not an account of/);
      expect(
        refused({
          match: 'all',
          conditions: Array.from({ length: 21 }, () => ({
            field: 'state',
            value: 'enabled',
          })),
        })
      ).to.match(/at most 20 conditions/);
    });

    it('tells a client the condition, field and value at fault', () => {
      const refusal = (input: unknown): unknown => {
        try {
          parseRule(input, context);
        } catch (err) {
          return (err as BadRequestError).refusal;
        }
        throw new Error('accepted');
      };
      expect(refusal('not json')).to.deep.equal({ code: 'invalidRule' });
      expect(
        refusal({
          match: 'all',
          conditions: [
            { field: 'state', value: 'enabled' },
            { field: 'uid', value: 'x' },
          ],
        })
      ).to.deep.equal({ code: 'invalidRule', condition: 2 });
      expect(
        refusal({
          match: 'all',
          conditions: [{ field: 'state', value: 'gone' }],
        })
      ).to.deep.equal({
        code: 'invalidRule',
        condition: 1,
        field: 'state',
        value: 'gone',
      });
      const elsewhere = 'uid=x,ou=elsewhere,dc=example,dc=com';
      expect(
        refusal({
          match: 'all',
          conditions: [{ field: 'state', value: 'enabled' }],
          exclude: [elsewhere],
        })
      ).to.deep.equal({
        code: 'invalidRule',
        field: 'exclude',
        value: elsewhere,
      });
    });

    it('refuses a field the account schema declares no role for', () => {
      expect(
        refused(
          {
            match: 'all',
            conditions: [{ field: 'personalTitle', value: MANAGER }],
          },
          { ...context, attributes: { organization: 'twakeDepartmentLink' } }
        )
      ).to.match(/personalTitle role/);
    });
  });

  describe('matchesRule', () => {
    const alice = account('alice', {
      twakeDepartmentLink: GERMANY,
      twakeAccountStatus: ACTIVE,
      mail: 'alice@Example.com',
      title: MANAGER,
    });
    const carol = account('carol', {
      twakeDepartmentLink: HR,
      twakeAccountStatus: 'cn=disabled,ou=status,dc=example,dc=com',
      mail: 'carol@other.org',
    });

    it('takes an organization with or without its sub-organizations', () => {
      const direct = parseRule(
        { match: 'all', conditions: [{ field: 'organization', value: SALES }] },
        context
      );
      const below = parseRule(
        {
          match: 'all',
          conditions: [
            { field: 'organization', value: SALES, subOrganizations: true },
          ],
        },
        context
      );
      expect(matchesRule(direct, alice, context)).to.equal(false);
      expect(matchesRule(below, alice, context)).to.equal(true);
      expect(matchesRule(below, carol, context)).to.equal(false);
    });

    it('combines with all or any, then include and exclude', () => {
      const conditions = [
        { field: 'state', value: 'enabled' },
        { field: 'mailDomain', value: 'other.org' },
      ];
      const all = parseRule({ match: 'all', conditions }, context);
      const any = parseRule({ match: 'any', conditions }, context);
      expect(matchesRule(all, alice, context)).to.equal(false);
      expect(matchesRule(any, alice, context)).to.equal(true);
      expect(matchesRule(any, carol, context)).to.equal(true);
      const listed = parseRule(
        { match: 'all', conditions, include: [carol.dn], exclude: [alice.dn] },
        context
      );
      expect(matchesRule(listed, carol, context)).to.equal(true);
      const excluded = parseRule(
        { match: 'any', conditions, include: [alice.dn], exclude: [alice.dn] },
        context
      );
      expect(matchesRule(excluded, alice, context)).to.equal(false);
    });

    it('compares a DN value as a DN', () => {
      const rule = parseRule(
        {
          match: 'all',
          conditions: [{ field: 'position', value: MANAGER.toUpperCase() }],
        },
        context
      );
      expect(matchesRule(rule, alice, context)).to.equal(true);
    });
  });

  describe('ruleFilter', () => {
    it('escapes every value and expands sub-organizations', () => {
      const rule = parseRule(
        {
          match: 'any',
          conditions: [
            { field: 'organization', value: SALES, subOrganizations: true },
            {
              field: 'position',
              value: 'cn=a*b\\29(c),ou=positions,dc=example,dc=com',
            },
            { field: 'mailDomain', value: 'example.com' },
          ],
        },
        context
      );
      const filter = ruleFilter(
        rule,
        context,
        ['top', 'twakeAccount'],
        new Map([[SALES, [GERMANY]]])
      );
      expect(filter).to.equal(
        '(&(objectClass=twakeAccount)(|' +
          `(|(twakeDepartmentLink=${SALES})(twakeDepartmentLink=${GERMANY}))` +
          '(title=cn=a\\2ab\\5c29\\28c\\29,ou=positions,dc=example,dc=com)' +
          '(mail=*@example.com)))'
      );
    });
  });

  describe('confiningOrganizations', () => {
    const org = { field: 'organization', value: SALES };
    const state = { field: 'state', value: 'enabled' };
    it('confines a rule to its organizations only when nothing reaches beyond', () => {
      expect(
        confiningOrganizations(
          parseRule({ match: 'all', conditions: [org, state] }, context)
        )
      ).to.deep.equal([SALES]);
      expect(
        confiningOrganizations(
          parseRule({ match: 'any', conditions: [org, state] }, context)
        )
      ).to.equal(undefined);
      expect(
        confiningOrganizations(
          parseRule({ match: 'all', conditions: [state] }, context)
        )
      ).to.equal(undefined);
      expect(
        confiningOrganizations(
          parseRule(
            {
              match: 'any',
              conditions: [org, { field: 'organization', value: HR }],
            },
            context
          )
        )
      ).to.deep.equal([SALES, HR]);
    });
  });

  describe('rebaseRule', () => {
    it('follows a renamed organization and a renamed account', () => {
      const rule = parseRule(
        {
          match: 'all',
          conditions: [
            { field: 'organization', value: GERMANY },
            { field: 'state', value: 'enabled' },
          ],
          include: [`uid=alice,${USERS}`],
        },
        context
      );
      const moved = rebaseRule(rule, SALES, `ou=Ventes,${TOP}`);
      expect(moved?.conditions[0].value).to.equal(
        `ou=Germany,ou=Ventes,${TOP}`
      );
      expect(moved?.include).to.deep.equal([`uid=alice,${USERS}`]);
      const renamed = rebaseRule(
        rule,
        `uid=alice,${USERS}`,
        `uid=alice2,${USERS}`
      );
      expect(renamed?.include).to.deep.equal([`uid=alice2,${USERS}`]);
      expect(rebaseRule(rule, HR, `ou=People,${TOP}`)).to.equal(undefined);
    });

    it('keeps what lies below the renamed entry, whatever the depths', () => {
      const berlin = `ou=Berlin,${GERMANY}`;
      const mitte = `ou=Mitte,${berlin}`;
      const rule = parseRule(
        {
          match: 'any',
          conditions: [
            { field: 'organization', value: GERMANY },
            { field: 'organization', value: berlin },
            { field: 'organization', value: mitte },
          ],
        },
        context
      );
      const values = (oldDn: string, newDn: string): string[] =>
        rebaseRule(rule, oldDn, newDn)!.conditions.map(c => c.value);
      // Renamed in place: same depth
      expect(values(GERMANY, `ou=Ventes,${SALES}`)).to.deep.equal([
        `ou=Ventes,${SALES}`,
        `ou=Berlin,ou=Ventes,${SALES}`,
        `ou=Mitte,ou=Berlin,ou=Ventes,${SALES}`,
      ]);
      // Moved up a level
      expect(values(GERMANY, `ou=DE,${TOP}`)).to.deep.equal([
        `ou=DE,${TOP}`,
        `ou=Berlin,ou=DE,${TOP}`,
        `ou=Mitte,ou=Berlin,ou=DE,${TOP}`,
      ]);
      // An ancestor moved two levels down
      const deeper = `ou=X,ou=Y,${HR}`;
      expect(values(SALES, deeper)).to.deep.equal([
        `ou=Germany,${deeper}`,
        `ou=Berlin,ou=Germany,${deeper}`,
        `ou=Mitte,ou=Berlin,ou=Germany,${deeper}`,
      ]);
      // Moving it twice adds nothing of the former parents
      const once = rebaseRule(rule, GERMANY, `ou=DE,${TOP}`)!;
      expect(
        rebaseRule(once, `ou=DE,${TOP}`, `ou=Germany,${SALES}`)!.conditions.map(
          c => c.value
        )
      ).to.deep.equal([GERMANY, berlin, mitte]);
    });
  });
});
