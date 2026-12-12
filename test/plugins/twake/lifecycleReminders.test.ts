/**
 * The scheduled lifecycle task raises `onLifecycleDue` ahead of a disable or
 * deletion date, once per account, kind, date and delay: across runs and
 * across a restart, recorded in core/storage.
 *
 * The accounts live under a dedicated branch, so the task — which runs as the
 * server over a whole branch — never touches another suite's.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect } from 'chai';

import { DM } from '../../../src/bin';
import type { LifecycleDue } from '../../../src/hooks';
import type { AttributesList } from '../../../src/lib/ldapActions';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import Storage from '../../../src/plugins/storage';
import TwakeLifecycleSchedule, {
  parseReminderDays,
} from '../../../src/plugins/twake/lifecycleSchedule';
import { skipIfMissingEnvVars } from '../../helpers/env';

/** A generalized time at noon UTC, `days` from today. */
function dayFromNow(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}120000Z`;
}

/** Midnight UTC, `days` from today. */
function midnightFromNow(days: number): number {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days);
}

describe('TwakeLifecycleSchedule reminders', function () {
  let base: string;
  let branch: string;
  let activeDn: string;
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  const dn = (uid: string): string => `uid=${uid},${branch}`;

  const DISABLE_10 = 'lcr.disable10';
  const DELETE_5 = 'lcr.delete5';
  const FAR = 'lcr.far';
  const PAST = 'lcr.past';
  const OWN_14 = 'lcr.own14';
  const OWN_NONE = 'lcr.ownnone';
  const OWN_ZERO = 'lcr.ownzero';
  const OWN_HUGE = 'lcr.ownhuge';
  const RETRY = 'lcr.retry';
  const UNTAKEN = 'lcr.untaken';
  const accounts = [
    DISABLE_10,
    DELETE_5,
    FAR,
    PAST,
    OWN_14,
    OWN_NONE,
    OWN_ZERO,
    OWN_HUGE,
    RETRY,
    UNTAKEN,
  ];

  /** A server as a restart builds it: storage, the entity, the schedule. */
  async function start(days: string[]): Promise<{
    server: DM;
    schedule: TwakeLifecycleSchedule;
    storage: Storage;
    raised: LifecycleDue[];
    /** What the subscriber answers: whether it took the reminder */
    take: { value: boolean };
  }> {
    const server = new DM();
    await server.ready;
    server.config.storage_backend = 'file';
    server.config.storage_file_directory = dir;
    server.config.twake_lifecycle_reminder_days = days;
    const storage = new Storage(server);
    await server.registerPlugin('storage', storage);
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    const schedule = new TwakeLifecycleSchedule(server);
    // Only the reminders here: a past date stays, as if its action had failed
    const sweeps = schedule as unknown as Record<string, () => Promise<number>>;
    sweeps.disableDue = sweeps.deleteDue = (): Promise<number> =>
      Promise.resolve(0);
    await server.registerPlugin('twakeLifecycleSchedule', schedule);
    const raised: LifecycleDue[] = [];
    const take = { value: true };
    server.hookBus.subscribe('onLifecycleDue', (due): boolean => {
      raised.push(due);
      return take.value;
    });
    return { server, schedule, storage, raised, take };
  }

  async function stop(storage: Storage): Promise<void> {
    await storage.close();
  }

  const summary = (raised: LifecycleDue[]): string[] =>
    raised
      .map(
        r =>
          `${r.dn.split(',')[0].slice(4)} ${r.kind} ${r.reminderDays} ${r.daysLeft}`
      )
      .sort();

  before(function () {
    skipIfMissingEnvVars(this, ['DM_LDAP_DN', 'DM_LDAP_PWD', 'DM_LDAP_BASE']);
  });

  before(async function () {
    this.timeout(30000);
    base = process.env.DM_LDAP_BASE as string;
    branch = `ou=lcremind,${base}`;
    activeDn = `cn=active,ou=twakeAccountStatus,ou=nomenclature,${base}`;
    dir = await mkdtemp(join(tmpdir(), 'lc-reminders-'));
    for (const name of [
      'DM_PLUGINS',
      'DM_LDAP_FLAT_SCHEMA',
      'DM_TWAKE_LIFECYCLE_SCHEDULE_ENABLED',
    ])
      saved[name] = process.env[name];
    delete process.env.DM_PLUGINS;
    process.env.DM_LDAP_FLAT_SCHEMA =
      './test/fixtures/schemas/lifecycleReminderUsers.json';
    // Driven by run() here, not by its own timer
    process.env.DM_TWAKE_LIFECYCLE_SCHEDULE_ENABLED = 'false';

    const server = new DM();
    await server.ready;
    await server.ldap.delete(branch).catch(() => undefined);
    await server.ldap.add(branch, {
      objectClass: ['top', 'organizationalUnit'],
      ou: 'lcremind',
    });
    const seed: [string, AttributesList][] = [
      [DISABLE_10, { twakeDisableDate: dayFromNow(10) }],
      [DELETE_5, { twakeDeletionDate: dayFromNow(5) }],
      [FAR, { twakeDeletionDate: dayFromNow(60) }],
      [PAST, { twakeDeletionDate: dayFromNow(-1) }],
      [OWN_14, { twakeDeletionDate: dayFromNow(12), description: '14' }],
      [OWN_NONE, { twakeDeletionDate: dayFromNow(5), description: '0' }],
      // A 0 wins over the other values
      [OWN_ZERO, { twakeDeletionDate: dayFromNow(5), description: ['7', '0'] }],
      // Past the option's bound: ignored, the option applies
      [OWN_HUGE, { twakeDeletionDate: dayFromNow(5), description: '4000' }],
    ];
    for (const [uid, extra] of seed) {
      await server.ldap.delete(dn(uid)).catch(() => undefined);
      await server.ldap.add(dn(uid), {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid,
        cn: uid,
        sn: 'Reminder',
        mail: `${uid}@example.com`,
        twakeAccountStatus: activeDn,
        ...extra,
      });
    }
  });

  after(async () => {
    const server = new DM();
    await server.ready;
    for (const uid of accounts)
      await server.ldap.delete(dn(uid)).catch(() => undefined);
    await server.ldap.delete(branch).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('reads the delays as whole days, and refuses anything else', () => {
    expect(parseReminderDays(['30', '7', '30'])).to.deep.equal([7, 30]);
    expect(parseReminderDays([])).to.deep.equal([]);
    for (const bad of ['0', '-7', 'week', '7.5', '3661'])
      expect(() => parseReminderDays([bad])).to.throw(
        /--twake-lifecycle-reminder-days/
      );
  });

  it('with no delay configured, reminds only the accounts that set their own', async function () {
    this.timeout(20000);
    const { schedule, storage, raised } = await start([]);
    try {
      const { reminded } = await schedule.run();
      expect(summary(raised)).to.deep.equal([`${OWN_14} deletion 14 12`]);
      expect(reminded).to.equal(1);
    } finally {
      await stop(storage);
    }
  });

  describe('with delays of 30 and 7 days', () => {
    let first: LifecycleDue[];
    let second: LifecycleDue[];

    before(async function () {
      this.timeout(20000);
      const { schedule, storage, raised } = await start(['30', '7']);
      try {
        await schedule.run();
        first = [...raised];
        raised.length = 0;
        await schedule.run();
        second = [...raised];
      } finally {
        await stop(storage);
      }
    });

    it('reminds each date at the smallest delay its days left reached', () => {
      expect(summary(first)).to.deep.equal([
        `${DELETE_5} deletion 7 5`,
        `${DISABLE_10} disable 30 10`,
        `${OWN_HUGE} deletion 7 5`,
      ]);
    });

    it('gives the day the action is taken, midnight UTC', () => {
      const deletion = first.find(r => r.kind === 'deletion');
      expect(deletion?.dueAt.getTime()).to.equal(midnightFromNow(5));
    });

    it('reminds nothing for a past date, a far one, or an account opting out', () => {
      const uids = first.map(r => r.dn.split(',')[0]);
      for (const uid of [PAST, FAR, OWN_NONE, OWN_ZERO])
        expect(uids).to.not.include(`uid=${uid}`);
    });

    it('does not raise again what another run already raised', () => {
      // OWN_14 was raised by the run with no configured delay
      expect(second).to.deep.equal([]);
    });

    it('raises nothing again after a restart', async function () {
      this.timeout(20000);
      const { schedule, storage, raised } = await start(['30', '7']);
      try {
        const { reminded } = await schedule.run();
        expect(raised).to.deep.equal([]);
        expect(reminded).to.equal(0);
      } finally {
        await stop(storage);
      }
    });

    it('reminds a changed date again, once', async function () {
      this.timeout(20000);
      const { server, schedule, storage, raised } = await start(['30', '7']);
      try {
        await server.ldap.system.modify(dn(DELETE_5), {
          replace: { twakeDeletionDate: dayFromNow(4) },
        });
        await schedule.run();
        await schedule.run();
        expect(summary(raised)).to.deep.equal([`${DELETE_5} deletion 7 4`]);
        expect(raised[0].dueAt.getTime()).to.equal(midnightFromNow(4));
      } finally {
        await stop(storage);
      }
    });

    it('raises again, at the next run, a reminder a subscriber failed', async function () {
      this.timeout(20000);
      const { server, schedule, storage, raised } = await start(['30', '7']);
      try {
        await server.ldap.add(dn(RETRY), {
          objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
          uid: RETRY,
          cn: RETRY,
          sn: 'Reminder',
          twakeAccountStatus: activeDn,
          twakeDeletionDate: dayFromNow(3),
        });
        const failing = (): boolean => {
          throw new Error('broker down');
        };
        // Before the working subscriber: it must not keep it from its turn
        server.hookBus.insert('onLifecycleDue', failing, 0);
        for (let run = 0; run < 2; run++) {
          raised.length = 0;
          expect((await schedule.run()).reminded).to.equal(0);
          expect(summary(raised)).to.deep.equal([`${RETRY} deletion 7 3`]);
        }
        server.hookBus.unsubscribe('onLifecycleDue', failing);
        raised.length = 0;
        expect((await schedule.run()).reminded).to.equal(1);
        expect(summary(raised)).to.deep.equal([`${RETRY} deletion 7 3`]);
        expect((await schedule.run()).reminded).to.equal(0);
      } finally {
        await stop(storage);
      }
    });

    it('records no reminder that no subscriber took, and raises it once one does', async function () {
      this.timeout(20000);
      const { server, schedule, storage, raised, take } = await start([
        '30',
        '7',
      ]);
      try {
        await server.ldap.add(dn(UNTAKEN), {
          objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
          uid: UNTAKEN,
          cn: UNTAKEN,
          sn: 'Reminder',
          twakeAccountStatus: activeDn,
          twakeDeletionDate: dayFromNow(2),
        });
        take.value = false;
        expect((await schedule.run()).reminded).to.equal(0);
        expect((await schedule.run()).reminded).to.equal(0);
        take.value = true;
        raised.length = 0;
        expect((await schedule.run()).reminded).to.equal(1);
        expect(summary(raised)).to.deep.equal([`${UNTAKEN} deletion 7 2`]);
        raised.length = 0;
        await schedule.run();
        expect(raised).to.deep.equal([]);
      } finally {
        await stop(storage);
      }
    });
  });

  it('refuses to start reminders without core/storage', async function () {
    this.timeout(20000);
    const server = new DM();
    await server.ready;
    server.config.twake_lifecycle_reminder_days = ['7'];
    server.config.twake_lifecycle_schedule_enabled = true;
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    const schedule = new TwakeLifecycleSchedule(server);
    expect(() => schedule.assertComposition()).to.throw(/need core\/storage/);
    server.config.twake_lifecycle_reminder_days = [];
    // The entity's accountReminderDays role asks for reminders on its own
    expect(() =>
      new TwakeLifecycleSchedule(server).assertComposition()
    ).to.throw(/need core\/storage/);
    server.config.twake_lifecycle_schedule_enabled = false;
    expect(() =>
      new TwakeLifecycleSchedule(server).assertComposition()
    ).to.not.throw();
  });
});
