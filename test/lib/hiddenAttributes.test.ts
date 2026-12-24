import { expect } from 'chai';

import {
  assertFilterTestsNoHidden,
  hiddenTypesUnknown,
  parseClientFilter,
  resolveHiddenTypes,
} from '../../src/lib/hiddenAttributes';
import { BadRequestError, ServiceUnavailableError } from '../../src/lib/errors';
import { parseSchema, SchemaIndex } from '../../src/lib/ldapSchema';

const index = (): SchemaIndex =>
  new SchemaIndex(
    parseSchema({
      attributeTypes: [
        "( 2.5.4.41 NAME 'name' )",
        "( 2.5.4.3 NAME ( 'cn' 'commonName' ) SUP name )",
        "( 2.5.4.4 NAME ( 'sn' 'surname' ) SUP name )",
        "( 2.5.4.35 NAME 'userPassword' )",
        // A broken schema must not hang the resolution
        "( 1.1.1 NAME 'loopA' SUP loopB )",
        "( 1.1.2 NAME 'loopB' SUP loopA )",
      ],
    })
  );

describe('Hidden attributes', () => {
  describe('resolveHiddenTypes', () => {
    it('should give the OID and every name of a type, however named', () => {
      for (const name of ['surname', 'sn', '2.5.4.4', 'oid.2.5.4.4', 'sn;x'])
        expect(
          [...resolveHiddenTypes(new Set([name]), index()).names],
          name
        ).to.include.members([name, 'sn', 'surname', '2.5.4.4']);
    });

    it('should add the supertypes to the filter names only', () => {
      const { names, filterNames } = resolveHiddenTypes(
        new Set(['surname']),
        index()
      );
      expect(names.has('name')).to.equal(false);
      expect(filterNames.has('name')).to.equal(true);
      expect(filterNames.has('2.5.4.41')).to.equal(true);
      // A sibling is not hidden
      expect(filterNames.has('cn')).to.equal(false);
    });

    it('should keep a name the schema does not know', () => {
      const { names, filterNames } = resolveHiddenTypes(
        new Set(['unknown']),
        index()
      );
      expect([...names]).to.deep.equal(['unknown']);
      expect([...filterNames]).to.deep.equal(['unknown']);
    });

    it('should stop on a supertype loop', () => {
      expect([
        ...resolveHiddenTypes(new Set(['loopa']), index()).filterNames,
      ]).to.have.members(['loopa', '1.1.1', 'loopb', '1.1.2']);
    });

    it('should resolve again for another schema or another set', () => {
      const hidden = new Set(['surname']);
      const first = index();
      const types = resolveHiddenTypes(hidden, first);
      expect(resolveHiddenTypes(hidden, first)).to.equal(types);
      expect(
        resolveHiddenTypes(new Set(['userpassword']), first).names.has('sn')
      ).to.equal(false);
      const empty = new SchemaIndex(parseSchema({}));
      expect([...resolveHiddenTypes(hidden, empty).names]).to.deep.equal([
        'surname',
      ]);
    });
  });

  describe('assertFilterTestsNoHidden', () => {
    const { filterNames } = resolveHiddenTypes(
      new Set(['surname', 'userpassword']),
      index()
    );
    const check = (filter: string, hidden = filterNames): void =>
      assertFilterTestsNoHidden(parseClientFilter(filter), hidden, 'this API');

    it('should refuse a hidden attribute at any depth, under any name', () => {
      for (const filter of [
        '(userPassword=x)',
        '(&(cn=a)(|(!(SN=x))(cn=b)))',
        '(surname=*)',
        '(sn=a*b)',
        '(sn;lang-fr=x)',
        '(2.5.4.4>=x)',
        '(OID.2.5.4.4<=x)',
        '(name~=x)',
        '(sn:caseExactMatch:=x)',
      ])
        expect(() => check(filter), filter).to.throw(
          BadRequestError,
          'The filter tests an attribute this API does not expose'
        );
    });

    it('should refuse a match on every attribute', () => {
      expect(() => check('(:caseExactMatch:=x)')).to.throw(
        BadRequestError,
        /matches on every attribute, which this API does not expose/
      );
    });

    it('should accept the other attributes, and anything when none is hidden', () => {
      for (const filter of [
        '(cn=x)',
        '(member=uid=a,sn=b,dc=example,dc=com)',
        '(description=userPassword)',
      ])
        expect(() => check(filter), filter).to.not.throw();
      expect(() => check('(:caseExactMatch:=x)', new Set())).to.not.throw();
      expect(() => check('(sn=x)', new Set())).to.not.throw();
    });
  });

  it('should refuse a malformed filter', () => {
    for (const filter of ['', '(cn=a', '(cn=a)(cn=b)', 'gov'])
      expect(() => parseClientFilter(filter), filter).to.throw(
        BadRequestError,
        /Invalid LDAP filter/
      );
  });

  it('should say what the schema was needed for', () => {
    const refusal = hiddenTypesUnknown(new Error('unreachable'));
    expect(refusal).to.be.instanceOf(ServiceUnavailableError);
    expect(refusal.message).to.match(/directory schema is needed.*unreachable/);
  });
});
