/**
 * The trash and the tombstone both move their delete hook to the end of the
 * chain from `afterLoad`, which runs in plugin order: the trash comes just
 * before the tombstone whichever of the two ran first. No directory needed.
 */
import { expect } from 'chai';

import { DM } from '../../../src/bin';
import type { HookFn } from '../../../src/lib/hookBus';
import TrashPlugin from '../../../src/plugins/ldap/trash';
import TwakeTombstone from '../../../src/plugins/twake/tombstone';

describe('Trash: place in the delete chain', () => {
  const build = async (): Promise<{
    dm: DM;
    trash: TrashPlugin;
    tombstone: TwakeTombstone;
    other: HookFn;
  }> => {
    const dm = new DM();
    Object.assign(dm.config, {
      trash_base: 'ou=trash,dc=example,dc=com',
      trash_watched_bases: 'ou=groups,dc=example,dc=com',
      trash_purge_interval: 0,
      twake_lifecycle_deleted_attribute: 'employeeType',
      twake_tombstone_dn: ['^uid=[^,]+,ou=users,dc=example,dc=com$'],
    });
    await dm.ready;
    const tombstone = new TwakeTombstone(dm);
    await dm.registerPlugin('twakeTombstone', tombstone);
    const trash = new TrashPlugin(dm);
    await dm.registerPlugin('trash', trash);
    // A guard subscribed after both, as the parallel batch may leave it
    const other: HookFn = (args: unknown) => args;
    dm.hookBus.subscribe('ldapdeleterequest', other as never);
    return { dm, trash, tombstone, other };
  };

  const tail = (dm: DM): HookFn[] =>
    dm.hookBus.subscribers('ldapdeleterequest').slice(-3) as HookFn[];

  for (const order of ['trash first', 'tombstone first'])
    it(`runs the guards, then the trash, then the tombstone (${order})`, async () => {
      const { dm, trash, tombstone, other } = await build();
      try {
        if (order === 'trash first') {
          trash.afterLoad();
          tombstone.afterLoad();
        } else {
          tombstone.afterLoad();
          trash.afterLoad();
        }
        expect(tail(dm)).to.deep.equal([
          other,
          trash.hooks.ldapdeleterequest,
          tombstone.hooks.ldapdeleterequest,
        ]);
      } finally {
        trash.close();
      }
    });
});
