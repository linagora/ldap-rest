/**
 * The audit record builder: one record per kind of write, keyed on entryUUID,
 * with the organization at write time, multi-valued changes as added/removed
 * deltas, and password-like and binary attributes redacted to a value-less
 * "changed". Pure, so no directory is needed.
 */
import { expect } from 'chai';
import type { Entry } from 'ldapts';

import {
  buildAuditRecord,
  auditDeltas,
  type AuditTopology,
} from '../../../src/plugins/ldap/auditRecord';
import { enclosingOrganization } from '../../../src/lib/utils';
import { isBinaryAttributeName } from '../../../src/lib/ldapSchema';

const BASE = 'dc=example,dc=com';
const TOP = `ou=organization,${BASE}`;
const GROUPS = `ou=groups,${BASE}`;
const TRASH = `ou=trash,${BASE}`;
const ORG_A = `ou=OrgA,${TOP}`;
const ORG_B = `ou=OrgB,${TOP}`;

const topology: AuditTopology = {
  linkAttr: 'o',
  topOrg: TOP,
  groupBase: GROUPS,
  trashBase: TRASH,
};

const context = { actor: 'alice', source: 'rest', requestId: 'req-1' };

const user = (uid: string, org: string, extra: Partial<Entry> = {}): Entry =>
  ({
    dn: `uid=${uid},ou=users,${BASE}`,
    uid,
    o: org,
    entryUUID: `uuid-${uid}`,
    ...extra,
  }) as Entry;

describe('audit record builder', function () {
  it('records a creation (no before)', function () {
    const after = user('jdoe', ORG_A);
    const rec = buildAuditRecord(
      after.dn as string,
      null,
      after,
      context,
      topology
    );
    expect(rec).to.not.equal(null);
    expect(rec!.operation).to.equal('created');
    expect(rec!.org).to.equal(ORG_A);
    expect(rec!.orgTo).to.equal(undefined);
    expect(rec!.actor).to.equal('alice');
    expect(rec!.source).to.equal('rest');
    expect(rec!.requestId).to.equal('req-1');
    expect(rec!.entryUUID).to.equal('uuid-jdoe');
    expect(rec!.type).to.equal('account');
  });

  it('records a deletion (no after), org read from the before state', function () {
    const before = user('jdoe', ORG_A);
    const rec = buildAuditRecord(
      before.dn as string,
      before,
      null,
      context,
      topology
    );
    expect(rec!.operation).to.equal('deleted');
    expect(rec!.org).to.equal(ORG_A);
    expect(rec!.entryUUID).to.equal('uuid-jdoe');
  });

  it('records a change with added/removed deltas', function () {
    const before = user('jdoe', ORG_A, { title: 'dev' });
    const after = user('jdoe', ORG_A, { title: 'lead' });
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      topology
    );
    expect(rec!.operation).to.equal('changed');
    expect(rec!.deltas.title).to.deep.equal({
      added: ['lead'],
      removed: ['dev'],
    });
  });

  it('records a multi-valued change as the values added and removed, not the whole lists', function () {
    const members = Array.from({ length: 2000 }, (_, i) => `uid=u${i},${BASE}`);
    const before = { dn: `cn=g,${GROUPS}`, cn: 'g', member: members } as Entry;
    const after = {
      dn: `cn=g,${GROUPS}`,
      cn: 'g',
      member: [...members, `uid=new,${BASE}`],
    } as Entry;
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      topology
    );
    expect(rec!.type).to.equal('group');
    expect(rec!.deltas.member).to.deep.equal({ added: [`uid=new,${BASE}`] });
    // The 2000 unchanged members are nowhere in the record.
    expect(JSON.stringify(rec)).to.not.include('uid=u0,');
  });

  it('keys on entryUUID so a rename keeps the same card', function () {
    const before = user('jdoe', ORG_A);
    const after = {
      ...user('jdoe', ORG_A),
      dn: `uid=john,ou=users,${BASE}`,
      uid: 'john',
    } as Entry;
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      topology
    );
    expect(rec!.operation).to.equal('moved');
    expect(rec!.entryUUID).to.equal('uuid-jdoe');
  });

  it('records both organization ends on a move that changes it', function () {
    const before = user('jdoe', ORG_A);
    const after = {
      ...user('jdoe', ORG_B),
      dn: `uid=jdoe,ou=people,${BASE}`,
    } as Entry;
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      topology
    );
    expect(rec!.operation).to.equal('moved');
    expect(rec!.org).to.equal(ORG_A);
    expect(rec!.orgTo).to.equal(ORG_B);
  });

  it('redacts password-like attributes to a value-less changed', function () {
    const before = user('jdoe', ORG_A);
    const after = user('jdoe', ORG_A, { userPassword: '{SSHA}secret-hash' });
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      topology
    );
    expect(rec!.deltas.userPassword).to.deep.equal({ changed: true });
    expect(JSON.stringify(rec)).to.not.include('secret-hash');
  });

  it('redacts an attribute the API never returns', function () {
    const before = user('jdoe', ORG_A, { sn: 'Old', title: 'dev' });
    const after = user('jdoe', ORG_A, { sn: 'New', title: 'lead' });
    const rec = buildAuditRecord(after.dn as string, before, after, context, {
      ...topology,
      isHiddenAttribute: name => name === 'sn',
    });
    expect(rec!.deltas.sn).to.deep.equal({ changed: true });
    expect(rec!.deltas.title.added).to.deep.equal(['lead']);
  });

  it('redacts binary attributes to a value-less changed', function () {
    const before = user('jdoe', ORG_A);
    const after = user('jdoe', ORG_A, {
      jpegPhoto: Buffer.from('not-a-real-photo'),
    } as Partial<Entry>);
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      topology
    );
    expect(rec!.deltas.jpegPhoto).to.deep.equal({ changed: true });
    expect(JSON.stringify(rec)).to.not.include('not-a-real-photo');
  });

  it('redacts a known binary attribute by name, without the live schema', function () {
    // The conservative fallback the audit uses until the schema resolves (and
    // should it never): a well-known binary attribute surfaced as text is still
    // redacted rather than emitted.
    const fallback: AuditTopology = {
      ...topology,
      isBinaryAttribute: isBinaryAttributeName,
    };
    const before = user('jdoe', ORG_A);
    const after = user('jdoe', ORG_A, {
      jpegPhoto: 'text-shaped-photo',
      'userCertificate;binary': 'text-shaped-cert',
    } as Partial<Entry>);
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      fallback
    );
    expect(rec!.deltas.jpegPhoto).to.deep.equal({ changed: true });
    expect(rec!.deltas['userCertificate;binary']).to.deep.equal({
      changed: true,
    });
    expect(JSON.stringify(rec)).to.not.include('text-shaped');
  });

  it('returns null when a modify changed nothing', function () {
    const before = user('jdoe', ORG_A, { title: 'dev' });
    const after = user('jdoe', ORG_A, { title: 'dev' });
    expect(
      buildAuditRecord(after.dn as string, before, after, context, topology)
    ).to.equal(null);
  });

  it('falls back to the enclosing organization branch when no link attribute', function () {
    const noLink: AuditTopology = { topOrg: TOP, groupBase: GROUPS };
    const after = {
      dn: `uid=jdoe,ou=OrgA,${TOP}`,
      uid: 'jdoe',
      entryUUID: 'uuid-jdoe',
    } as Entry;
    const rec = buildAuditRecord(
      after.dn as string,
      null,
      after,
      context,
      noLink
    );
    expect(rec!.org).to.equal(`ou=OrgA,${TOP}`);
  });

  it('computes the enclosing organization from a DN', function () {
    expect(enclosingOrganization(`uid=x,ou=OrgA,${TOP}`, TOP)).to.equal(
      `ou=OrgA,${TOP}`
    );
    expect(enclosingOrganization(`ou=OrgA,${TOP}`, TOP)).to.equal(
      `ou=OrgA,${TOP}`
    );
    expect(enclosingOrganization(`uid=x,ou=users,${BASE}`, TOP)).to.equal(
      undefined
    );
  });

  it('reads entryUUID case-insensitively', function () {
    const after = {
      dn: `uid=jdoe,ou=users,${BASE}`,
      uid: 'jdoe',
      EntryUUID: 'mixed-case',
      o: ORG_A,
    } as Entry;
    const rec = buildAuditRecord(
      after.dn as string,
      null,
      after,
      context,
      topology
    );
    expect(rec!.entryUUID).to.equal('mixed-case');
  });

  it('auditDeltas excludes attributes compared equal', function () {
    const before = { dn: 'uid=x', cn: 'X', sn: 'same' } as Entry;
    const after = { dn: 'uid=x', cn: 'Y', sn: 'same' } as Entry;
    const deltas = auditDeltas(before, after);
    expect(Object.keys(deltas)).to.deep.equal(['cn']);
  });

  it('redacts a password-like attribute named by its OID or options', function () {
    const before = user('jdoe', ORG_A);
    const after = user('jdoe', ORG_A, {
      '{2.5.4.35}': '{SSHA}oid-named-hash',
      'UserPassword;lang-en': '{SSHA}cased-and-optioned',
    } as Partial<Entry>);
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      topology
    );
    expect(rec!.deltas['{2.5.4.35}']).to.deep.equal({ changed: true });
    expect(rec!.deltas['UserPassword;lang-en']).to.deep.equal({
      changed: true,
    });
    expect(JSON.stringify(rec)).to.not.include('hash');
    expect(JSON.stringify(rec)).to.not.include('cased-and-optioned');
  });

  it('redacts a binary value surfaced as a string via the schema', function () {
    const binary: AuditTopology = {
      ...topology,
      isBinaryAttribute: name => name.toLowerCase() === 'usercertificate',
    };
    const before = user('jdoe', ORG_A);
    const after = user('jdoe', ORG_A, {
      userCertificate: 'MIIByte-shaped-text',
    } as Partial<Entry>);
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      binary
    );
    expect(rec!.deltas.userCertificate).to.deep.equal({ changed: true });
    expect(JSON.stringify(rec)).to.not.include('MIIByte-shaped-text');
  });

  it('summarises a delta that exceeds the value cap', function () {
    const capped: AuditTopology = { ...topology, maxDeltaValues: 2 };
    const before = { dn: `cn=g,${GROUPS}`, cn: 'g' } as Entry;
    const after = {
      dn: `cn=g,${GROUPS}`,
      cn: 'g',
      member: ['a', 'b', 'c', 'd'],
    } as Entry;
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      capped
    );
    expect(rec!.deltas.member.added).to.have.length(2);
    expect(rec!.deltas.member.addedCount).to.equal(4);
    expect(rec!.deltas.member.truncated).to.equal(true);
  });

  it('truncates a single oversized value and marks it valueTruncated', function () {
    const capped: AuditTopology = { ...topology, maxValueLength: 8 };
    const before = { dn: `uid=jdoe,ou=users,${BASE}`, uid: 'jdoe' } as Entry;
    const after = {
      dn: `uid=jdoe,ou=users,${BASE}`,
      uid: 'jdoe',
      description: 'x'.repeat(100),
    } as Entry;
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      capped
    );
    expect(rec!.deltas.description.added).to.deep.equal(['xxxxxxxx']);
    // A shortened value is told apart from a sampled list.
    expect(rec!.deltas.description.valueTruncated).to.equal(true);
    expect(rec!.deltas.description.truncated).to.equal(undefined);
  });

  it('reads a move into the trash as a deletion keyed on the original DN', function () {
    const original = `uid=jdoe,ou=users,${BASE}`;
    const before = { ...user('jdoe', ORG_A), dn: original } as Entry;
    const after = { ...before, dn: `uid=jdoe,${TRASH}` } as Entry;
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      topology
    );
    expect(rec!.operation).to.equal('deleted');
    expect(rec!.dn).to.equal(original);
    expect(rec!.org).to.equal(ORG_A);
  });

  it('reads a move out of the trash as a restore keyed on the original DN', function () {
    const original = `uid=jdoe,ou=users,${BASE}`;
    const before = { ...user('jdoe', ORG_A), dn: `uid=jdoe,${TRASH}` } as Entry;
    const after = { ...before, dn: original } as Entry;
    const rec = buildAuditRecord(
      after.dn as string,
      before,
      after,
      context,
      topology
    );
    expect(rec!.operation).to.equal('restored');
    expect(rec!.dn).to.equal(original);
    expect(rec!.org).to.equal(ORG_A);
  });

  it('keeps a purge on the trash DN, placed by the link the entry carries', function () {
    const trashDn = `uid=jdoe,${TRASH}`;
    const before = {
      dn: trashDn,
      uid: 'jdoe',
      o: ORG_A,
      entryUUID: 'uuid-jdoe',
      // The trash metadata is user-writable: never read.
      description: `Deleted on 2024-01-01T00:00:00.000Z from uid=victim,${BASE}`,
    } as Entry;
    const rec = buildAuditRecord(trashDn, before, null, context, topology);
    expect(rec!.operation).to.equal('purged');
    expect(rec!.dn).to.equal(trashDn);
    expect(rec!.entryUUID).to.equal('uuid-jdoe');
    expect(rec!.org).to.equal(ORG_A);
  });

  it('records nothing for a write the caller marked its own bookkeeping', function () {
    const dn = `uid=jdoe,${TRASH}`;
    const before = { dn, uid: 'jdoe', entryUUID: 'uuid-jdoe' } as Entry;
    const after = {
      ...before,
      description: `Deleted on 2024-01-01T00:00:00.000Z from uid=jdoe,ou=users,${BASE}`,
    } as Entry;
    const housekeeping = { ...context, bookkeeping: true };
    expect(
      buildAuditRecord(dn, before, after, housekeeping, topology)
    ).to.equal(null);
    // And the symmetric strip on restore.
    expect(
      buildAuditRecord(
        `uid=jdoe,ou=users,${BASE}`,
        { ...after, dn: `uid=jdoe,ou=users,${BASE}` } as Entry,
        { ...before, dn: `uid=jdoe,ou=users,${BASE}` } as Entry,
        housekeeping,
        topology
      )
    ).to.equal(null);
  });

  it('records a real edit even when it looks like trash metadata', function () {
    // The drop is driven by the bookkeeping flag, never by the content: a user
    // editing their own description to a metadata-shaped string is recorded.
    const dn = `uid=jdoe,ou=users,${BASE}`;
    const before = {
      dn,
      uid: 'jdoe',
      o: ORG_A,
      entryUUID: 'uuid-jdoe',
    } as Entry;
    const after = {
      ...before,
      description: `Deleted on 2024-01-01T00:00:00.000Z from uid=victim,${BASE}`,
    } as Entry;
    const rec = buildAuditRecord(dn, before, after, context, topology);
    expect(rec).to.not.equal(null);
    expect(rec!.operation).to.equal('changed');
    expect(rec!.deltas.description).to.not.equal(undefined);
  });

  it('leaves the followed operational attributes out of the deltas', function () {
    const ignoring: AuditTopology = {
      ...topology,
      ignoreDeltaAttributes: ['entryUUID'],
    };
    const before = {
      dn: `uid=jdoe,ou=users,${BASE}`,
      entryUUID: 'old',
    } as Entry;
    const after = {
      dn: `uid=jdoe,ou=users,${BASE}`,
      entryUUID: 'new',
      title: 'lead',
    } as Entry;
    const deltas = auditDeltas(before, after, ignoring);
    expect(deltas.entryUUID).to.equal(undefined);
    expect(deltas.title).to.not.equal(undefined);
  });

  it('records org-less a change touching a global branch, by DN or by link', function () {
    const restricted = `ou=restricted,${ORG_A}`;
    const guarded: AuditTopology = {
      ...topology,
      globalBranches: [restricted],
    };
    const linked = user('jdoe', restricted);
    const created = buildAuditRecord(
      String(linked.dn),
      null,
      linked,
      context,
      guarded
    );
    expect(created!.org).to.equal(undefined);
    // A move out of an organization into it: neither end is kept.
    const before = user('jdoe', ORG_A);
    const after = { ...before, dn: `uid=jdoe,${restricted}` } as Entry;
    const moved = buildAuditRecord(
      String(after.dn),
      before,
      after,
      context,
      guarded
    );
    expect(moved!.operation).to.equal('moved');
    expect([moved!.org, moved!.orgTo]).to.deep.equal([undefined, undefined]);
  });

  it('keeps, org-less, a change whose link is not a DN', function () {
    const guarded: AuditTopology = {
      ...topology,
      globalBranches: [`ou=restricted,${ORG_A}`],
    };
    const broken = user('jdoe', 'cn="unbalanced');
    const created = buildAuditRecord(
      String(broken.dn),
      null,
      broken,
      context,
      guarded
    );
    expect(created).to.not.equal(null);
    expect(created!.org).to.equal(undefined);
  });

  it('keeps a purge of an entry with no link org-less', function () {
    const trashDn = `uid=jdoe,${TRASH}`;
    const before = {
      dn: trashDn,
      uid: 'jdoe',
      entryUUID: 'uuid-jdoe',
    } as Entry;
    const rec = buildAuditRecord(trashDn, before, null, context, topology);
    expect(rec!.operation).to.equal('purged');
    expect(rec!.dn).to.equal(trashDn);
    expect(rec!.org).to.equal(undefined);
  });

  it('labels a group under its organization a group, whatever the group base', function () {
    // The per-organization layout: the group is not under the fixed group base.
    const group = {
      dn: `cn=team,ou=groups,${ORG_A}`,
      cn: 'team',
      objectClass: ['top', 'groupOfNames'],
    } as Entry;
    expect(
      buildAuditRecord(group.dn as string, null, group, context, topology)!.type
    ).to.equal('group');
  });

  it('labels an organization entry by its object class, not its place', function () {
    const orgTopology: AuditTopology = {
      ...topology,
      orgClasses: ['twakedepartment', 'organizationalunit'],
    };
    const org = {
      dn: ORG_A,
      ou: 'OrgA',
      objectClass: ['top', 'twakeDepartment'],
    } as Entry;
    const account = {
      dn: `uid=jdoe,${ORG_A}`,
      uid: 'jdoe',
      objectClass: ['top', 'twakeAccount'],
    } as Entry;
    expect(
      buildAuditRecord(ORG_A, null, org, context, orgTopology)!.type
    ).to.equal('organization');
    // An account under the same top organization is not labelled an org.
    expect(
      buildAuditRecord(
        account.dn as string,
        null,
        account,
        context,
        orgTopology
      )!.type
    ).to.equal('account');
  });
});
