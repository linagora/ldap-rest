/**
 * A deleted entry leaves the members of a flat entity, a team mailbox, as it
 * leaves the groups: the next entry created with its DN would be a member.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { expect } from 'chai';

import { DM } from '../../../src/bin';
import type { ModifyRequest, SearchResult } from '../../../src/lib/ldapActions';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

describe('Enterprise rules: the members of a flat entity', function () {
  const tag = `erm${Date.now()}`;
  let server: DM;
  let base: string;
  let branch: string;
  let dir: string;
  let savedSchema: string | undefined;

  const userDn = (name: string): string =>
    `uid=${tag}.${name},ou=users,${base}`;
  const boxDn = (name: string): string => `cn=${name},${branch}`;

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  before(async () => {
    base = process.env.DM_LDAP_BASE as string;
    branch = `ou=${tag},${base}`;
    // The members of the shipped team mailboxes, in `seeAlso`: `refint`
    // cleans `member` by itself, whatever this server does
    const { attributes } = JSON.parse(
      fs.readFileSync('./static/schemas/twake/teamMailboxes.json', 'utf8')
    ) as { attributes: Record<string, { role?: string }> };
    expect(attributes.member.role).to.equal('members');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-members-'));
    const schema = (name: string, member: object): string => {
      const file = path.join(dir, `${name}.json`);
      fs.writeFileSync(
        file,
        JSON.stringify({
          entity: {
            name,
            mainAttribute: 'cn',
            objectClass: ['top', 'device'],
            singularName: name,
            pluralName: `${name}s`,
            base: name === 'kept' ? `ou=${tag}kept,${base}` : branch,
          },
          attributes: {
            objectClass: { type: 'array', items: { type: 'string' } },
            cn: { type: 'string', required: true, role: 'identifier' },
            seeAlso: member,
          },
        })
      );
      return file;
    };
    savedSchema = process.env.DM_LDAP_FLAT_SCHEMA;
    process.env.DM_LDAP_FLAT_SCHEMA = [
      schema('box', attributes.member),
      schema('kept', { ...attributes.member, referentialIntegrity: 'ignore' }),
    ].join(',');
    server = new DM();
    await server.ready;
    await server.ldap.add(branch, {
      objectClass: ['top', 'organizationalUnit'],
      ou: tag,
    });
    await server.ldap.add(`ou=${tag}kept,${base}`, {
      objectClass: ['top', 'organizationalUnit'],
      ou: `${tag}kept`,
    });
    await server.registerPlugin('ldapGroups', new LdapGroups(server));
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin(
      'ldapEnterpriseRules',
      new LdapEnterpriseRules(server)
    );
  });

  beforeEach(async () => {
    for (const name of ['a', 'b'])
      await server.ldap
        .add(userDn(name), {
          objectClass: ['top', 'inetOrgPerson'],
          uid: `${tag}.${name}`,
          cn: name,
          sn: name,
        })
        .catch(() => undefined);
  });

  after(async () => {
    if (savedSchema === undefined) delete process.env.DM_LDAP_FLAT_SCHEMA;
    else process.env.DM_LDAP_FLAT_SCHEMA = savedSchema;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (!server) return;
    for (const dn of [
      boxDn('two'),
      boxDn('one'),
      `cn=two,ou=${tag}kept,${base}`,
      `ou=${tag}kept,${base}`,
      branch,
      userDn('a'),
      userDn('b'),
    ])
      await server.ldap.delete(dn).catch(() => undefined);
  });

  const hold = (dn: string, ...names: string[]): Promise<boolean> =>
    server.ldap.add(dn, {
      objectClass: ['top', 'device'],
      cn: dn.split(',')[0].slice(3),
      seeAlso: names.map(userDn),
    });
  const held = async (dn: string): Promise<string[]> => {
    const { searchEntries } = (await server.ldap.search(
      { paged: false, scope: 'base', attributes: ['seeAlso'] },
      dn
    )) as SearchResult;
    return [searchEntries[0].seeAlso ?? []].flat().map(String);
  };
  const remove = async (name: string): Promise<void> => {
    await server.ldap.delete(userDn(name));
    await server.hookBus.settled();
  };

  it('lose a deleted account', async () => {
    await hold(boxDn('two'), 'a', 'b');
    await remove('a');
    expect(await held(boxDn('two'))).to.deep.equal([userDn('b')]);
  });

  it('keep it when the schema says `ignore`', async () => {
    const dn = `cn=two,ou=${tag}kept,${base}`;
    await hold(dn, 'a', 'b');
    await remove('a');
    expect(await held(dn)).to.have.members([userDn('a'), userDn('b')]);
  });

  it('have the placeholder in place of the last one', async () => {
    await hold(boxDn('one'), 'a');
    const { system } = server.ldap;
    const modify = system.modify;
    // What a `groupOfNames` answers when nothing takes the place
    system.modify = ((dn: string, changes: ModifyRequest, ...rest: []) =>
      dn === boxDn('one') && !changes.add
        ? Promise.reject(Object.assign(new Error('class'), { code: 65 }))
        : modify(dn, changes, ...rest)) as typeof modify;
    try {
      await remove('a');
    } finally {
      system.modify = modify;
    }
    expect(await held(boxDn('one'))).to.deep.equal(['cn=fakeuser']);
  });
});
