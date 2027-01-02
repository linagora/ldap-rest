/**
 * A rename of an entry a loaded schema names, as a state or as a default, is
 * refused: the schema would keep naming the old DN, and accounts rewritten to
 * the new one would no longer be enabled (#1025).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import { declaredState } from '../../../src/config/schema';
import { entityBindings, schemaNaming } from '../../../src/lib/entityBindings';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

describe('Flat entity rename, DN named by a schema', function () {
  const STATE = 'rnsEnabled';
  const NEW_STATE = 'rnsActive';
  const FALLBACK = 'rnsDefault';
  const OTHER = 'rnsOther';
  const ALICE = 'rns.alice';
  let base: string;
  let statusBranch: string;
  let dir: string;
  let server: DM;

  const stateDn = (cn: string): string => `cn=${cn},${statusBranch}`;

  /** A server whose user schema names `enabled` as its enabled state */
  const start = async (
    enabled: string,
    rules = true
  ): Promise<ReturnType<typeof supertest>> => {
    const file = path.join(dir, `users-${enabled}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        extends: 'ldap-rest:twake/users.json',
        attributes: {
          twakeAccountStatus: {
            default: stateDn(enabled),
            states: { enabled: stateDn(enabled), flag: 'TRUE' },
          },
          // Named as a default only, in a list
          twakeDeliveryMode: { default: [stateDn(FALLBACK)] },
        },
      })
    );
    server = new DM();
    await server.ready;
    server.config.ldap_flat_schema = [
      file,
      './static/schemas/twake/nomenclature/twakeAccountStatus.json',
    ];
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    if (rules)
      await server.registerPlugin(
        'ldapEnterpriseRules',
        new LdapEnterpriseRules(server)
      );
    server.setupErrorMiddleware();
    return supertest(server.app);
  };

  const rename = (
    request: ReturnType<typeof supertest>,
    id: string,
    newId: string
  ): supertest.Test =>
    request
      .post(`/api/v1/ldap/accountStatuses/${id}/rename`)
      .type('json')
      .send({ newId });

  const clean = async (): Promise<void> => {
    for (const dn of [
      `uid=${ALICE},ou=users,${base}`,
      ...[STATE, NEW_STATE, FALLBACK, OTHER, `${OTHER}2`].map(stateDn),
    ])
      await server.ldap.delete(dn).catch(() => undefined);
  };

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
    base = process.env.DM_LDAP_BASE as string;
    statusBranch = `ou=twakeAccountStatus,ou=nomenclature,${base}`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-schema-'));
  });

  after(async () => {
    if (server) await clean();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(async function () {
    this.timeout(20000);
    server = new DM();
    await server.ready;
    await clean();
    for (const cn of [STATE, FALLBACK, OTHER])
      await server.ldap.add(stateDn(cn), {
        objectClass: ['top', 'applicationProcess'],
        cn,
      });
    await server.ldap.add(`uid=${ALICE},ou=users,${base}`, {
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid: ALICE,
      cn: ALICE,
      sn: 'Rename',
      mail: `${ALICE}@example.com`,
      twakeDepartmentLink: `ou=users,${base}`,
      twakeDepartmentPath: 'users',
      twakeAccountStatus: stateDn(STATE),
    });
  });

  const statusOfAlice = async (): Promise<unknown> => {
    const res = (await server.ldap.search(
      { paged: false, scope: 'base', attributes: ['twakeAccountStatus'] },
      `uid=${ALICE},ou=users,${base}`
    )) as { searchEntries: Record<string, unknown>[] };
    return res.searchEntries[0].twakeAccountStatus;
  };

  for (const rules of [true, false])
    it(`refuses to rename a state${rules ? '' : ', without enterpriseRules'}`, async () => {
      const request = await start(STATE, rules);
      const res = await rename(request, STATE, NEW_STATE);
      expect(res.status, JSON.stringify(res.body)).to.equal(409);
      expect(res.body.error).to.match(/twakeAccountStatus.*user schema/);
      expect(await statusOfAlice()).to.equal(stateDn(STATE));
      expect(
        (await request.get(`/api/v1/ldap/accountStatuses/${STATE}`)).status
      ).to.equal(200);
    });

  it('refuses to rename a default', async () => {
    const request = await start(STATE);
    const res = await rename(request, FALLBACK, NEW_STATE);
    expect(res.status, JSON.stringify(res.body)).to.equal(409);
    expect(res.body.error).to.match(/twakeDeliveryMode/);
  });

  it('repairs a half-done rename with the reverse one', async () => {
    const request = await start(STATE);
    const uid = `uid=${ALICE},ou=users,${base}`;
    // Renamed and one account rewritten, as before the refusal
    await server.ldap.rename(stateDn(STATE), stateDn(NEW_STATE));
    await server.ldap.modify(uid, {
      replace: { twakeAccountStatus: stateDn(NEW_STATE) },
    });

    const again = await rename(request, STATE, NEW_STATE);
    expect(again.status, JSON.stringify(again.body)).to.equal(409);

    const res = await rename(request, NEW_STATE, STATE);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body.referencesUpdated).to.equal(1);
    expect(await statusOfAlice()).to.equal(stateDn(STATE));
  });

  it('reads the schema of twakeGroups', async () => {
    await start(STATE);
    const plugins = server.loadedPlugins as unknown as Record<string, unknown>;
    plugins.twakeGroups = {
      schema: { attributes: { kind: { default: stateDn(OTHER) } } },
    };
    expect(schemaNaming(server, stateDn(OTHER))).to.deep.equal({
      label: 'Twake group',
      attribute: 'kind',
    });
  });

  it('renames an entry no schema names', async () => {
    const request = await start(STATE);
    const res = await rename(request, OTHER, `${OTHER}2`);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
  });

  it('lets a rename changing only the case through', async () => {
    const request = await start(STATE);
    const res = await rename(request, STATE, STATE.toUpperCase());
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    // The account still reads as the state the schema declares
    const { twakeAccountStatus } = entityBindings(server).find(
      ({ label }) => label === 'user'
    )!.schema.attributes;
    expect(declaredState(twakeAccountStatus, await statusOfAlice())).to.equal(
      stateDn(STATE)
    );
  });

  it('renames once the schema names the new DN', async () => {
    const request = await start(NEW_STATE);
    const res = await rename(request, STATE, NEW_STATE);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body.referencesUpdated).to.equal(1);
    expect(await statusOfAlice()).to.equal(stateDn(NEW_STATE));
  });
});
