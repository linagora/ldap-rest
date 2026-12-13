/**
 * An account prepared ahead of its start must not be usable, not even
 * between two requests: a creation may name the account's state, among the
 * states the schema declares, though the status attribute is otherwise the
 * server's to fill. Any other value is refused, and a change still goes
 * through `/status`.
 */
import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import {
  assertClientMaySet,
  declaredState,
  declaredStates,
  type Schema,
} from '../../../src/config/schema';
import type { SearchResult } from '../../../src/lib/ldapActions';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

describe('Account status at creation', function () {
  describe('the guard', () => {
    const states = {
      enabled: 'cn=active,ou=status,dc=example,dc=com',
      disabled: 'cn=disabled,ou=status,dc=example,dc=com',
    };
    const schema: Schema = {
      strict: false,
      attributes: {
        status: {
          type: 'pointer',
          generated: true,
          role: 'accountStatus',
          states,
        },
        flag: {
          type: 'string',
          generated: true,
          role: 'accountStatus',
          states: { enabled: 'on', disabled: 'off' },
        },
        twakeDepartmentPath: { type: 'string', generated: true },
      },
    };

    it('takes a declared state at creation, however the DN is spelled', () => {
      for (const value of [
        states.disabled,
        'CN=Disabled, OU=status,DC=example,DC=com',
        [states.enabled],
      ])
        expect(() =>
          assertClientMaySet(schema, ['status'], undefined, { status: value })
        ).to.not.throw();
      expect(
        declaredState(
          schema.attributes.status,
          'CN=Disabled, OU=status,DC=example,DC=com'
        )
      ).to.equal(states.disabled);
      expect(declaredState(schema.attributes.flag, 'OFF')).to.equal('off');
      // A text state, under the name spelled in another case
      expect(() =>
        assertClientMaySet(schema, ['FLAG'], undefined, { FLAG: 'On' })
      ).to.not.throw();
    });

    it('refuses any other value, naming the states', () => {
      for (const value of [
        'cn=todelete,ou=status,dc=example,dc=com',
        'disabled',
        '',
        [states.enabled, states.disabled],
        [],
        42,
      ])
        expect(
          () =>
            assertClientMaySet(schema, ['status'], undefined, {
              status: value,
            }),
          JSON.stringify(value)
        ).to.throw(
          /one of the states the schema declares \(enabled, disabled\), not /
        );
      expect(() =>
        assertClientMaySet(schema, ['status'], undefined, { status: 'nope' })
      ).to.throw(/, not "nope"$/);
    });

    it('refuses the state under a name carrying an option', () => {
      // The directory knows no `status;binary`: refused as before
      expect(() =>
        assertClientMaySet(schema, ['status;binary'], undefined, {
          'status;binary': states.disabled,
        })
      ).to.throw(/computed by the server/);
      const values = {
        'status;binary': 'CN=Disabled,OU=status,DC=example,DC=com',
      };
      declaredStates(schema, values);
      expect(values['status;binary']).to.equal(
        'CN=Disabled,OU=status,DC=example,DC=com'
      );
    });

    it('still refuses the state outside a creation, and other computed values', () => {
      expect(() => assertClientMaySet(schema, ['status'])).to.throw(
        /computed by the server/
      );
      expect(() =>
        assertClientMaySet(schema, ['twakeDepartmentPath'], undefined, {
          twakeDepartmentPath: 'x',
        })
      ).to.throw(/computed by the server/);
    });

    it('writes the state as the schema spells it', () => {
      const values: Record<string, unknown> = {
        STATUS: 'CN=Disabled,OU=status,DC=example,DC=com',
        flag: 'OFF',
        cn: 'kept',
      };
      declaredStates(schema, values);
      expect(values).to.deep.equal({
        STATUS: states.disabled,
        flag: 'off',
        cn: 'kept',
      });
    });
  });

  describe('over the API', () => {
    let server: DM;
    let request: ReturnType<typeof supertest>;
    let base: string;
    let deptDn: string;
    let disabled: string;
    let active: string;
    const created = ['statusoff', 'statusdefault', 'statusbad', 'statusmany'];

    const body = (local: string): Record<string, unknown> => ({
      cn: `Status ${local}`,
      sn: 'Status',
      givenName: 'Test',
      displayName: `Status ${local}`,
      mail: `${local}@example.com`,
      employeeNumber: `STA${local.length}${local.charCodeAt(6)}`,
      twakeDepartmentLink: deptDn,
    });

    const statusOf = async (uid: string): Promise<unknown> => {
      const res = (await server.ldap.search(
        { paged: false, scope: 'base', attributes: ['twakeAccountStatus'] },
        `uid=${uid},ou=users,${base}`
      )) as SearchResult;
      return res.searchEntries[0]?.twakeAccountStatus;
    };

    before(function () {
      skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
    });

    before(async () => {
      base = process.env.DM_LDAP_BASE as string;
      deptDn = `ou=StatusOrg,${base}`;
      disabled = `cn=disabled,ou=twakeAccountStatus,ou=nomenclature,${base}`;
      active = `cn=active,ou=twakeAccountStatus,ou=nomenclature,${base}`;
      server = new DM();
      await server.ready;
      server.config.ldap_flat_schema = ['./static/schemas/twake/users.json'];
      for (const uid of created)
        await server.ldap
          .delete(`uid=${uid},ou=users,${base}`)
          .catch(() => undefined);
      await server.ldap
        .add(deptDn, {
          objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
          ou: 'StatusOrg',
          twakeDepartmentPath: 'StatusOrg',
        })
        .catch(() => undefined);
      await server.registerPlugin(
        'ldapFlatGeneric',
        new LdapFlatGeneric(server)
      );
      await server.registerPlugin(
        'ldapEnterpriseRules',
        new LdapEnterpriseRules(server)
      );
      server.setupErrorMiddleware();
      request = supertest(server.app);
    });

    after(async () => {
      if (!server) return;
      for (const uid of created)
        await server.ldap
          .delete(`uid=${uid},ou=users,${base}`)
          .catch(() => undefined);
      await server.ldap.delete(deptDn).catch(() => undefined);
      server.stop();
    });

    it('creates an account in the state the client names', async () => {
      const res = await request
        .post('/api/v1/ldap/users')
        .type('json')
        .send({
          ...body('statusoff'),
          // Spelled otherwise: written as the schema spells it
          twakeAccountStatus: disabled.toUpperCase(),
        });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      expect(await statusOf('statusoff')).to.equal(disabled);
    });

    it('keeps the server default when the client names none', async () => {
      const res = await request
        .post('/api/v1/ldap/users')
        .type('json')
        .send(body('statusdefault'));
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      expect(await statusOf('statusdefault')).to.equal(active);
    });

    it('refuses a value that is not a declared state', async () => {
      for (const [uid, value] of [
        ['statusbad', `cn=other,ou=twakeAccountStatus,ou=nomenclature,${base}`],
        ['statusmany', [disabled, active]],
      ] as [string, unknown][]) {
        const res = await request
          .post('/api/v1/ldap/users')
          .type('json')
          .send({ ...body(uid), twakeAccountStatus: value });
        expect(res.status, JSON.stringify(res.body)).to.equal(400);
        expect(res.body.error).to.match(
          /"twakeAccountStatus" takes at creation one of the states/
        );
        // The value only when it is one: a list is not echoed back
        expect(res.body).to.deep.equal({
          error: res.body.error,
          code: 'invalidState',
          attribute: 'twakeAccountStatus',
          ...(typeof value === 'string' ? { value } : {}),
        });
        expect(await statusOf(uid).catch(() => undefined)).to.equal(undefined);
      }
    });

    it('still refuses the state on a modification', async () => {
      const res = await request
        .put('/api/v1/ldap/users/statusdefault')
        .type('json')
        .send({ replace: { twakeAccountStatus: disabled } });
      expect(res.status).to.equal(400);
      expect(res.body.error).to.match(/computed by the server/);
      expect(await statusOf('statusdefault')).to.equal(active);
    });
  });
});
