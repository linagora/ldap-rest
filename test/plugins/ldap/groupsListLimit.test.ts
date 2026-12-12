/**
 * `GET /api/v1/ldap/groups` bounded as the flat lists are: `limit`,
 * `X-Result-Truncated`, `ids`, and `422` for a list the directory refuses.
 * The listing itself is shared with the flat lists and tested there
 * (flatListLimit.test.ts); this holds the groups route to it.
 */
import { expect } from 'chai';
import supertest from 'supertest';
import type { SearchResult } from 'ldapts';

import { DM } from '../../../src/bin';
import LdapGroups from '../../../src/plugins/ldap/groups';
import type { Hooks } from '../../../src/hooks';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

const NAMES = ['gll-sal1', 'gll-sal2', 'gll-sal3', 'gll-other'];

const sizeLimitExceeded = (): AsyncGenerator<SearchResult> =>
  (async function* () {
    await Promise.resolve();
    throw Object.assign(new Error('Size Limit Exceeded'), { code: 4 });
    // eslint-disable-next-line no-unreachable
    yield { searchEntries: [], searchReferences: [] } as SearchResult;
  })() as AsyncGenerator<SearchResult>;

describe('Groups list, limited', function () {
  let server: DM;
  let plugin: LdapGroups;
  let request: ReturnType<typeof supertest>;
  let realSearch: DM['ldap']['search'];
  let schema: string | undefined;

  const list = (query: string): supertest.Test =>
    request.get(`/api/v1/ldap/groups?${query}`);

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS, 'DM_LDAP_GROUP_BASE']);
  });

  before(async function () {
    this.timeout(20000);
    schema = process.env.DM_GROUP_SCHEMA;
    process.env.DM_GROUP_SCHEMA = '';
    server = new DM();
    await server.ready;
    plugin = new LdapGroups(server);
    await server.registerPlugin('ldapGroups', plugin);
    server.setupErrorMiddleware();
    realSearch = server.ldap.search.bind(server.ldap);
    request = supertest(server.app);
    for (const cn of NAMES) {
      await plugin.deleteGroup(cn).catch(() => undefined);
      await plugin.addGroup(cn, []);
    }
  });

  afterEach(() => {
    if (server) server.ldap.search = realSearch;
  });

  after(async () => {
    for (const cn of NAMES)
      await plugin?.deleteGroup(cn).catch(() => undefined);
    if (schema === undefined) delete process.env.DM_GROUP_SCHEMA;
    else process.env.DM_GROUP_SCHEMA = schema;
  });

  it('returns `limit` groups and says others were left out', async () => {
    const res = await list('match=gll-sal&attribute=cn&limit=2');
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(Object.keys(res.body)).to.have.lengthOf(2);
    for (const cn of Object.keys(res.body)) expect(cn).to.match(/^gll-sal/);
    expect(res.headers['x-result-truncated']).to.equal('true');
  });

  it('leaves a whole answer unflagged, with or without `limit`', async () => {
    for (const query of [
      'match=gll-sal&attribute=cn&limit=3',
      'match=gll-sal&attribute=cn',
    ]) {
      const res = await list(query);
      expect(res.status).to.equal(200);
      expect(res.body).to.have.all.keys('gll-sal1', 'gll-sal2', 'gll-sal3');
      expect(res.headers).to.not.have.property('x-result-truncated');
    }
  });

  it('keeps the projection, and keys the list when it leaves `cn` out', async () => {
    const res = await list('match=gll-sal&attribute=cn&attributes=dn&limit=6');
    expect(res.status).to.equal(200);
    expect(res.body).to.have.all.keys('gll-sal1', 'gll-sal2', 'gll-sal3');
    expect(res.body['gll-sal1']).to.not.have.property('member');
  });

  it('counts only the groups the caller may see', async () => {
    const hide: NonNullable<Hooks['ldapsearchfilter']> = ([chunk, ...rest]) => [
      {
        ...chunk,
        searchEntries: chunk.searchEntries.filter(
          e => String(e.cn) !== 'gll-sal1'
        ),
      },
      ...rest,
    ];
    const saved = server.hookBus.subscribers('ldapsearchfilter');
    server.hookBus.set('ldapsearchfilter', ...[hide]);
    try {
      const res = await list('match=gll-sal&attribute=cn&limit=2');
      expect(res.body).to.have.all.keys('gll-sal2', 'gll-sal3');
      expect(res.headers).to.not.have.property('x-result-truncated');
    } finally {
      server.hookBus.set(
        'ldapsearchfilter',
        ...(saved as NonNullable<Hooks['ldapsearchfilter']>[])
      );
    }
  });

  it('reads the groups `ids` names, and only those', async () => {
    const res = await list('ids=gll-sal1,gll-other,gll-nobody,,');
    expect(res.status).to.equal(200);
    expect(res.body).to.have.all.keys('gll-sal1', 'gll-other');
  });

  it('combines `ids` with `match` and `limit`', async () => {
    const res = await list(
      'ids=gll-sal1,gll-sal2,gll-other&match=gll-sal&attribute=cn&limit=1'
    );
    expect(res.status).to.equal(200);
    expect(Object.keys(res.body)).to.have.lengthOf(1);
    expect(Object.keys(res.body)[0]).to.match(/^gll-sal[12]$/);
    expect(res.headers['x-result-truncated']).to.equal('true');
  });

  it('reads nothing when `ids` names nothing', async () => {
    const res = await list('ids=,');
    expect(res.status).to.equal(200);
    expect(res.body).to.deep.equal({});
  });

  it('refuses a bad `limit`, and more identifiers than it reads at once', async () => {
    for (const limit of ['0', '-1', 'abc'])
      expect((await list(`limit=${limit}`)).status, limit).to.equal(400);
    const ids = Array.from({ length: 201 }, (_, i) => `g${i}`).join(',');
    expect((await list(`ids=${ids}`)).status).to.equal(400);
  });

  it('answers 422 to a list the directory refuses, without `limit`', async () => {
    server.ldap.search = (() =>
      Promise.resolve(
        sizeLimitExceeded()
      )) as unknown as typeof server.ldap.search;
    const res = await list('');
    expect(res.status).to.equal(422);
    expect(res.body.error).to.match(/size limit was exceeded.*pass `limit`/);
  });

  it('answers what it has with `limit`, flagged, when the directory refuses', async () => {
    server.ldap.search = ((options: { sizeLimit?: number }) =>
      Promise.resolve(
        options.sizeLimit
          ? ({
              searchEntries: [
                {
                  dn: `cn=gll-sal1,${process.env.DM_LDAP_GROUP_BASE}`,
                  cn: ['gll-sal1'],
                },
              ],
              searchReferences: [],
            } as unknown as SearchResult)
          : sizeLimitExceeded()
      )) as unknown as typeof server.ldap.search;
    const res = await list('limit=5');
    expect(res.status).to.equal(200);
    expect(res.body).to.have.all.keys('gll-sal1');
    expect(res.headers['x-result-truncated']).to.equal('true');
    // The same through `ids`, and a 422 for it without `limit`
    const byIds = await list('ids=gll-sal1,gll-sal2&limit=5');
    expect(byIds.status).to.equal(200);
    expect(byIds.body).to.have.all.keys('gll-sal1');
    expect(byIds.headers['x-result-truncated']).to.equal('true');
    expect((await list('ids=gll-sal1,gll-sal2')).status).to.equal(422);
  });
});
