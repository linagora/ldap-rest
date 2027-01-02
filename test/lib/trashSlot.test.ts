import { expect } from 'chai';

import {
  trashContainerOf,
  trashDnFor,
  trashDnOfId,
  trashedAtOf,
  deletedAtOf,
  trashOriginOf,
  trashSlotId,
} from '../../src/lib/trashSlot';
import { encodeTrashMetadata } from '../../src/lib/trashSnapshot';

describe('trashSlot', () => {
  const trash = 'ou=trash,dc=example,dc=com';

  it('files entries sharing an RDN in different branches apart', () => {
    const a = trashDnFor('cn=team,ou=OrgA,dc=example,dc=com', trash);
    const b = trashDnFor('cn=team,ou=OrgB,dc=example,dc=com', trash);
    expect(a).to.not.equal(b);
    expect(a.startsWith('cn=team,ou=')).to.equal(true);
    expect(a.endsWith(`,${trash}`)).to.equal(true);
  });

  it('files the same DN, however it is spelled, at the same slot', () => {
    expect(trashDnFor('uid=x,ou=Users,dc=Example,dc=com', trash)).to.equal(
      trashDnFor('uid=x,ou=users, dc=example,dc=com', trash)
    );
  });

  it('reads the id of a slot, filed or flat, and of nothing else', () => {
    const dn = 'uid=x,ou=users,dc=example,dc=com';
    const slot = trashDnFor(dn, trash);
    const container = trashContainerOf(dn, trash);
    const id = trashSlotId(slot, trash)!;
    expect(id).to.equal(`uid=x,${container.split(',')[0]}`);
    expect(trashDnOfId(id, trash)).to.equal(slot);

    expect(trashSlotId(`uid=x,${trash}`, trash)).to.equal('uid=x');
    expect(trashSlotId(trash, trash)).to.equal(undefined);
    expect(trashSlotId(container, trash)).to.equal(undefined);
    expect(trashSlotId(`uid=y,${slot}`, trash)).to.equal(undefined);
    expect(trashSlotId(`uid=y,ou=z,${trash}`, trash)).to.equal(undefined);
  });

  it('accepts as an id only a slot within the trash', () => {
    const key = trashContainerOf('uid=x,ou=users,dc=example,dc=com', trash)
      .split(',')[0]
      .slice('ou='.length);
    expect(trashDnOfId('uid=x', trash)).to.equal(`uid=x,${trash}`);
    expect(trashDnOfId('cn=Doe\\, John', trash)).to.equal(
      `cn=Doe\\, John,${trash}`
    );
    expect(trashDnOfId(`uid=x,ou=${key}`, trash)).to.equal(
      `uid=x,ou=${key},${trash}`
    );
    expect(trashDnOfId('uid=x,ou=users', trash)).to.equal(undefined);
    expect(trashDnOfId(`ou=${key}`, trash)).to.equal(undefined);
    expect(trashDnOfId(`uid=x,ou=${key},ou=y`, trash)).to.equal(undefined);
    expect(trashDnOfId(`uid=x,ou=${key},dc=com`, trash)).to.equal(undefined);
  });

  describe('the origin of a trashed entry', () => {
    const dn = 'uid=x,ou=OrgA,dc=example,dc=com';
    const elsewhere = 'uid=x,ou=OrgB,dc=example,dc=com';
    const slot = trashDnFor(dn, trash);
    const line = (origin: string): string =>
      encodeTrashMetadata(origin, new Date());

    it('is the line naming where the entry was filed from', () => {
      expect(trashOriginOf([line(dn)], slot, trash)).to.equal(dn);
      expect(
        trashOriginOf(['own description', line(dn)], slot, trash)
      ).to.equal(dn);
    });

    it('ignores a planted line naming another place', () => {
      expect(trashOriginOf([line(elsewhere)], slot, trash)).to.equal(undefined);
      expect(trashOriginOf([line(elsewhere), line(dn)], slot, trash)).to.equal(
        dn
      );
      expect(
        trashOriginOf([line('uid=y,ou=OrgA,dc=example,dc=com')], slot, trash)
      ).to.equal(undefined);
      expect(trashOriginOf([line('not a dn')], slot, trash)).to.equal(
        undefined
      );
    });

    it('accepts two spellings of the true origin', () => {
      expect(
        trashOriginOf(
          [line(dn), line('UID=x, ou=orga,dc=example,dc=com')],
          slot,
          trash
        )
      ).to.equal(dn);
    });

    it('dates the delete by the earlier of its line and its last write', () => {
      const early = '2026-01-01T00:00:00.000Z';
      const late = '2026-02-01T00:00:00.000Z';
      const at = (
        description: string[],
        modifyTimestamp?: string
      ): string | undefined =>
        deletedAtOf(
          { description, ...(modifyTimestamp ? { modifyTimestamp } : {}) },
          slot,
          trash
        )?.toISOString();
      const dated = (origin: string, date: string): string =>
        encodeTrashMetadata(origin, new Date(date));
      expect(at([dated(dn, early)], '20260201000000Z')).to.equal(early);
      expect(at([dated(dn, late)], '20260101000000Z')).to.equal(early);
      expect(at([dated(elsewhere, early)], '20260201000000Z')).to.equal(late);
      expect(at([`Deleted on someday from ${dn}`], '20260201000000Z')).to.equal(
        late
      );
      expect(at([dated(dn, early)])).to.equal(early);
      expect(at([])).to.equal(undefined);
    });

    it('holds an entry filed flat to its RDN, and refuses two origins', () => {
      const flat = `uid=x,${trash}`;
      expect(trashOriginOf([line(dn)], flat, trash)).to.equal(dn);
      expect(
        trashOriginOf([line(`uid=y,ou=OrgA,dc=example,dc=com`)], flat, trash)
      ).to.equal(undefined);
      expect(trashOriginOf([line(dn), line(elsewhere)], flat, trash)).to.equal(
        undefined
      );
    });
  });

  it('reads the deletion time from modifyTimestamp only', () => {
    expect(
      trashedAtOf({ modifyTimestamp: '20261207172526Z' })?.toISOString()
    ).to.equal('2026-12-07T17:25:26.000Z');
    expect(
      trashedAtOf({
        description: encodeTrashMetadata('uid=x', new Date('2000-01-01')),
      })
    ).to.equal(undefined);
  });
});
