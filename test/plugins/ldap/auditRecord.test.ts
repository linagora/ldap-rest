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
  enclosingOrganization,
  type AuditTopology,
} from '../../../src/plugins/ldap/auditRecord';

const BASE = 'dc=example,dc=com';
const TOP = `ou=organization,${BASE}`;
const GROUPS = `ou=groups,${BASE}`;
const ORG_A = `ou=OrgA,${TOP}`;
const ORG_B = `ou=OrgB,${TOP}`;

const topology: AuditTopology = {
  linkAttr: 'o',
  topOrg: TOP,
  groupBase: GROUPS,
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
});
