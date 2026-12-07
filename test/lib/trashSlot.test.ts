import { expect } from 'chai';

import {
  trashContainerOf,
  trashDnFor,
  trashDnOfId,
  trashSlotId,
} from '../../src/lib/trashSlot';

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
});
