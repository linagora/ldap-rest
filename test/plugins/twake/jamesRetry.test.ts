import { expect } from 'chai';
import nock from 'nock';
import type winston from 'winston';

import { DM } from '../../../src/bin';
import James from '../../../src/plugins/twake/james';
import { outboundRequestDuration } from '../../../src/lib/metrics';
import { outboundCalls } from '../../helpers/metrics';
import { answerAfter } from '../../helpers/nock';

/**
 * James reads its users from an LDAP replica that can lag behind the write
 * ldap-rest just made: a call about a user created or renamed a moment ago
 * fails until the replica catches up.
 */
describe('James Plugin - replication lag', () => {
  const url = 'http://james.retry.test:8000';
  const dn = 'uid=lag,ou=users,dc=example,dc=com';
  let dm: DM;
  let james: James;
  let logs: { level: string; entry: Record<string, unknown> }[];

  before(() => {
    nock.disableNetConnect();
  });

  after(() => {
    nock.cleanAll();
    nock.enableNetConnect();
  });

  beforeEach(async () => {
    dm = new DM();
    await dm.ready;
    dm.config.james_webadmin_url = url;
    dm.config.james_retry_attempts = 3;
    dm.config.james_retry_delay = 10;
    james = new James(dm);
    // A rename or an alias also drops the forwards James holds: there are none
    nock(url)
      .get(/^\/address\/forwards\//)
      .reply(200, [])
      .persist();
    logs = [];
    const capture =
      (level: string) =>
      (entry: unknown): void => {
        logs.push({
          level,
          entry:
            typeof entry === 'object' && entry !== null
              ? (entry as Record<string, unknown>)
              : { message: entry },
        });
      };
    james.logger = {
      debug: capture('debug'),
      info: capture('info'),
      warn: capture('warn'),
      error: capture('error'),
    } as unknown as winston.Logger;
  });

  afterEach(() => {
    nock.cleanAll();
  });

  const at = (level: string) => logs.filter(l => l.level === level);

  it('reads its defaults: 5 attempts, 1 s apart and growing', () => {
    const d = new DM();
    d.config.james_webadmin_url = url;
    delete d.config.james_retry_attempts;
    delete d.config.james_retry_delay;
    const plugin = new James(d) as unknown as {
      retryAttempts: number;
      retryDelay: number;
    };
    expect(plugin.retryAttempts).to.equal(5);
    expect(plugin.retryDelay).to.equal(1000);
  });

  it('retries a rename James refuses until it knows the new address', async () => {
    const scope = nock(url)
      .post('/users/old@test.org/rename/new@test.org')
      .query(true)
      .times(2)
      .reply(400, { message: 'new@test.org does not exist' })
      .post('/users/old@test.org/rename/new@test.org')
      .query(true)
      .reply(201, { taskId: 'task-1' });

    await james.hooks.onLdapMailChange!(dn, 'old@test.org', 'new@test.org');

    expect(scope.isDone()).to.be.true;
    expect(at('warn').map(l => l.entry.attempt)).to.deep.equal([1, 2]);
    expect(at('warn').every(l => l.entry.result === 'retry')).to.be.true;
    expect(at('error')).to.have.length(0);
    expect(
      at('info').some(
        l =>
          l.entry.event === 'onLdapMailChange' && l.entry.result === 'success'
      )
    ).to.be.true;
  });

  it('takes an alias that already exists for done, whatever call puts it', async () => {
    // The add puts its aliases as `ldapadddone:alias`, the alias hook as
    // `onLdapAliasChange-add`: a modify adding a mail and an alias runs both
    const scope = nock(url)
      .put('/address/aliases/lag@test.org/sources/alias@test.org')
      .reply(409, { message: 'Alias already exists' });

    await (
      james as unknown as {
        callWebAdminApi: (
          hookname: string,
          url: string,
          method: string,
          dn: string,
          body: null,
          fields: object
        ) => Promise<void>;
      }
    ).callWebAdminApi(
      'ldapadddone:alias',
      `${url}/address/aliases/lag@test.org/sources/alias@test.org`,
      'PUT',
      dn,
      null,
      {}
    );

    expect(scope.isDone()).to.be.true;
    expect(at('error')).to.have.length(0);
    expect(at('debug').map(l => l.entry.result)).to.deep.equal(['ignored']);
  });

  it('gives up after the last attempt, and only then logs an error', async () => {
    const scope = nock(url)
      .put('/quota/users/lag@test.org/size', '1000')
      .times(3)
      .reply(404, { message: 'User not found' });

    await james.hooks.onLdapQuotaChange!(dn, 'lag@test.org', 0, 1000);

    expect(scope.isDone()).to.be.true;
    expect(at('warn')).to.have.length(2);
    expect(at('error')).to.have.length(1);
    expect(at('error')[0].entry).to.include({
      event: 'onLdapQuotaChange',
      http_status: 404,
      attempts: 3,
    });
  });

  it('does not retry a failure the lag does not explain', async () => {
    const scope = nock(url)
      .put('/quota/users/lag@test.org/size', '1000')
      .reply(401);

    await james.hooks.onLdapQuotaChange!(dn, 'lag@test.org', 0, 1000);

    expect(scope.isDone()).to.be.true;
    expect(at('warn')).to.have.length(0);
    expect(at('error')).to.have.length(1);
    expect(at('error')[0].entry).to.include({ http_status: 401 });
    expect(at('error')[0].entry).to.not.have.property('attempts');
  });

  it('counts each attempt under its status, the wait between them left out', async () => {
    const refusedSeconds = async (): Promise<number> =>
      (await outboundRequestDuration.get()).values.find(
        v =>
          v.metricName === 'ldap_rest_outbound_request_duration_seconds_sum' &&
          v.labels.target === 'james' &&
          v.labels.status === '404'
      )?.value ?? 0;
    const before = {
      refused: await outboundCalls('james', '404'),
      refusedSeconds: await refusedSeconds(),
      done: await outboundCalls('james', '204'),
    };
    // Long enough to show in the sum were it counted with the attempt
    dm.config.james_retry_delay = 200;
    james = Object.assign(new James(dm), { logger: james.logger });
    nock(url)
      .put('/address/aliases/lag@test.org/sources/a@test.org')
      .reply(404)
      .put('/address/aliases/lag@test.org/sources/a@test.org')
      .reply(204);
    const started = Date.now();
    await james.hooks.onLdapAliasChange!(
      dn,
      'lag@test.org',
      [],
      ['a@test.org']
    );
    expect(Date.now() - started, 'the retry waited').to.be.at.least(200);
    expect(await outboundCalls('james', '404')).to.equal(before.refused + 1);
    expect(await outboundCalls('james', '204')).to.equal(before.done + 1);
    expect(
      (await refusedSeconds()) - before.refusedSeconds,
      'the wait is not the call'
    ).to.be.below(0.2);
  });

  it('does not retry a server error', async () => {
    const scope = nock(url)
      .put('/address/aliases/lag@test.org/sources/a@test.org')
      .reply(500);

    await james.hooks.onLdapAliasChange!(
      dn,
      'lag@test.org',
      [],
      ['a@test.org']
    );

    expect(scope.isDone()).to.be.true;
    expect(at('warn')).to.have.length(0);
    expect(at('error')).to.have.length(1);
  });

  it('retries an alias added before James knows the user', async () => {
    const scope = nock(url)
      .put('/address/aliases/lag@test.org/sources/a@test.org')
      .reply(404)
      .put('/address/aliases/lag@test.org/sources/a@test.org')
      .reply(204);

    await james.hooks.onLdapAliasChange!(
      dn,
      'lag@test.org',
      [],
      ['a@test.org']
    );

    expect(scope.isDone()).to.be.true;
    expect(at('warn')).to.have.length(1);
    expect(at('error')).to.have.length(0);
  });

  it('does not retry a deletion', async () => {
    const scope = nock(url)
      .delete('/address/aliases/lag@test.org/sources/a@test.org')
      .reply(404);

    await james.hooks.onLdapAliasChange!(
      dn,
      'lag@test.org',
      ['a@test.org'],
      []
    );

    expect(scope.isDone()).to.be.true;
    expect(at('warn')).to.have.length(0);
  });

  it('leaves the other plugins of the Twake family without retries', async () => {
    // A bare TwakePlugin call, as calendar and drive make them: no
    // statuses to retry on, so one attempt whatever the answer
    const scope = nock(url).put('/some/resource').reply(404);
    await (
      james as unknown as {
        callWebAdminApi: (...args: unknown[]) => Promise<void>;
      }
    ).callWebAdminApi('test', `${url}/some/resource`, 'PUT', dn, null, {});
    expect(scope.isDone()).to.be.true;
    expect(at('warn')).to.have.length(0);
    expect(at('error')).to.have.length(1);
  });

  it('frees its concurrency slot while it waits', async () => {
    dm.config.james_concurrency = 1;
    dm.config.james_retry_delay = 300;
    james = Object.assign(new James(dm), { logger: james.logger });
    const order: string[] = [];
    let slowSent!: () => void;
    const slowHasSlot = new Promise<void>(resolve => (slowSent = resolve));
    nock(url)
      .put('/quota/users/slow@test.org/size')
      .reply(() => {
        order.push('slow:404');
        slowSent();
        return [404, ''];
      })
      .put('/quota/users/slow@test.org/size')
      .reply(() => {
        order.push('slow:204');
        return [204, ''];
      })
      .put('/quota/users/other@test.org/size')
      .reply(() => {
        order.push('other:204');
        return [204, ''];
      });

    const slow = james.hooks.onLdapQuotaChange!(dn, 'slow@test.org', 0, 1);
    // Queued behind the first attempt of the slow one. Waiting for that
    // attempt, not for a delay: each call reads the entry in LDAP before it
    // takes a slot, and on a loaded runner that read may outlast any delay
    await slowHasSlot;
    const other = james.hooks.onLdapQuotaChange!(dn, 'other@test.org', 0, 1);
    await Promise.all([slow, other]);

    expect(order).to.deep.equal(['slow:404', 'other:204', 'slow:204']);
  });

  it('times a call from the moment it is sent, the wait for a slot left out', async () => {
    const doneSeconds = async (): Promise<number> =>
      (await outboundRequestDuration.get()).values.find(
        v =>
          v.metricName === 'ldap_rest_outbound_request_duration_seconds_sum' &&
          v.labels.target === 'james' &&
          v.labels.status === '204'
      )?.value ?? 0;
    const before = await doneSeconds();
    dm.config.james_concurrency = 1;
    james = Object.assign(new James(dm), { logger: james.logger });
    nock(url)
      .put('/quota/users/slow@test.org/size')
      .reply(answerAfter(300, 204))
      .put('/quota/users/other@test.org/size')
      .reply(204);
    const slow = james.hooks.onLdapQuotaChange!(dn, 'slow@test.org', 0, 1);
    await new Promise(resolve => setTimeout(resolve, 50));
    const other = james.hooks.onLdapQuotaChange!(dn, 'other@test.org', 0, 1);
    await Promise.all([slow, other]);
    const spent = (await doneSeconds()) - before;
    expect(spent, 'the slow answer').to.be.at.least(0.3);
    expect(spent, 'the queued call waited outside its timing').to.be.below(0.5);
  });

  it('retries the identity of a user James does not know yet', async () => {
    const saved = dm.config.james_signature_template;
    dm.config.james_signature_template = '';
    try {
      const scope = nock(url)
        // Unknown user: the read says 404, like a user without identity
        .get('/users/lag@test.org/identities')
        .query({ default: 'true' })
        .reply(404)
        .post('/users/lag@test.org/identities')
        .reply(404, { message: 'User not found' })
        .get('/users/lag@test.org/identities')
        .query({ default: 'true' })
        .reply(200, [])
        .post('/users/lag@test.org/identities')
        .reply(201, { id: 'new-id' });

      await james.updateJamesIdentity(dn, 'lag@test.org', 'Lag User');

      expect(scope.isDone()).to.be.true;
      expect(at('warn')).to.have.length(1);
      expect(at('warn')[0].entry).to.include({
        step: 'create_identity',
        attempt: 1,
      });
      expect(at('error')).to.have.length(0);
    } finally {
      dm.config.james_signature_template = saved;
    }
  });
});
