/**
 * Moving an organization answers once the entries attached to it follow:
 * 200 with what was updated, 207 naming what could not be, and the same
 * request finishing it. The top organization and the transit branch stay
 * where they are, and nothing is moved into the transit branch.
 */
import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import DmPlugin, { type Role } from '../../../src/abstract/plugin';
import type { Hooks } from '../../../src/hooks';
import type {
  AttributesList,
  ModifyRequest,
  SearchResult,
} from '../../../src/lib/ldapActions';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import LdapDepartmentSync, {
  type FollowReport,
} from '../../../src/plugins/ldap/departmentSync';
import { normalizeDn } from '../../../src/lib/utils';
import {
  skipIfMissingEnvVars,
  LDAP_ENV_VARS_WITH_ORG,
} from '../../helpers/env';

/** Refuses the writes to one entry while `failing` is set */
class Refuser extends DmPlugin {
  name = 'moveFollowRefuser';
  roles: Role[] = ['consistency'] as const;
  failing: string | undefined;
  hooks: Hooks = {
    ldapmodifyrequest: ([dn, changes, op, req]: [
      string,
      ModifyRequest,
      number,
      unknown?,
    ]) => {
      if (this.failing && normalizeDn(dn) === normalizeDn(this.failing))
        throw new Error('refused by the test');
      return [dn, changes, op, req] as never;
    },
  };
}

describe('Organization move: the attached entries follow it', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let refuser: Refuser;
  let top: string;
  let userBranch: string;
  let source: string;
  let child: string;
  let target: string;
  let transit: string;
  let moved: string;
  let movedChild: string;

  const IN_SOURCE = 'omf.in.source';
  const IN_CHILD = 'omf.in.child';
  const dnOf = (uid: string): string => `uid=${uid},${userBranch}`;

  const read = async (dn: string, attribute: string): Promise<unknown> => {
    const res = (await server.ldap.search(
      { paged: false, scope: 'base', attributes: [attribute] },
      dn
    )) as SearchResult;
    return res.searchEntries[0]?.[attribute];
  };

  const account = (uid: string, org: string, path: string): AttributesList => ({
    objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
    uid,
    cn: uid,
    sn: 'Follow',
    givenName: 'Test',
    displayName: `Test ${uid}`,
    mail: `${uid}@example.com`,
    twakeDepartmentLink: org,
    twakeDepartmentPath: path,
  });

  const clean = async (): Promise<void> => {
    for (const uid of [IN_SOURCE, IN_CHILD])
      await server.ldap.delete(dnOf(uid)).catch(() => undefined);
    for (const dn of [movedChild, moved, child, source, target, transit])
      await server.ldap.delete(dn).catch(() => undefined);
  };

  const move = (dn: string, targetOrgDn: string): supertest.Test =>
    request
      .post(`/api/v1/ldap/organizations/${encodeURIComponent(dn)}/move`)
      .set('Accept', 'application/json')
      .send({ targetOrgDn });

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS_WITH_ORG]);
  });

  before(async function () {
    this.timeout(30000);
    top = process.env.DM_LDAP_TOP_ORGANIZATION as string;
    userBranch = `ou=users,${process.env.DM_LDAP_BASE}`;
    source = `ou=OmfSource,${top}`;
    child = `ou=OmfChild,${source}`;
    target = `ou=OmfTarget,${top}`;
    transit = `ou=OmfTransit,${top}`;
    moved = `ou=OmfSource,${target}`;
    movedChild = `ou=OmfChild,${moved}`;

    server = new DM();
    await server.ready;
    server.config.ldap_flat_schema = ['./static/schemas/twake/users.json'];
    server.config.authz_transit_branch = transit;
    refuser = new Refuser(server);
    await server.registerPlugin('moveFollowRefuser', refuser);
    await server.registerPlugin(
      'ldapDepartmentSync',
      new LdapDepartmentSync(server)
    );
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  beforeEach(async function () {
    this.timeout(20000);
    refuser.failing = undefined;
    await clean();
    for (const [dn, ou, path] of [
      [source, 'OmfSource', 'OmfSource'],
      [child, 'OmfChild', 'OmfSource / OmfChild'],
      [target, 'OmfTarget', 'OmfTarget'],
      [transit, 'OmfTransit', 'OmfTransit'],
    ])
      await server.ldap.add(dn, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou,
        twakeDepartmentPath: path,
      });
    await server.ldap.add(
      dnOf(IN_SOURCE),
      account(IN_SOURCE, source, 'OmfSource')
    );
    await server.ldap.add(
      dnOf(IN_CHILD),
      account(IN_CHILD, child, 'OmfSource / OmfChild')
    );
  });

  after(async () => {
    if (server) await clean();
  });

  it('refuses to move when nothing would make the entries follow', async () => {
    const sync = server.loadedPlugins['ldapDepartmentSync'];
    delete server.loadedPlugins['ldapDepartmentSync'];
    try {
      const res = await move(source, target);
      expect(res.status).to.equal(503);
    } finally {
      server.loadedPlugins['ldapDepartmentSync'] = sync;
    }
    expect(await read(dnOf(IN_SOURCE), 'twakeDepartmentLink')).to.equal(source);
  });

  it('answers once the attached entries follow', async () => {
    // Followed once, by the route: the rename hook leaves it alone
    const sync = server.loadedPlugins[
      'ldapDepartmentSync'
    ] as LdapDepartmentSync;
    const followMove = sync.followMove.bind(sync);
    const callers: boolean[] = [];
    const reports: FollowReport[] = [];
    sync.followMove = async (...args): ReturnType<typeof followMove> => {
      // Only the route's own follow does the work here: were the hook to
      // follow, it would do nothing, so what moved is what the route followed
      const byRoute = /moveAndFollow/.test(new Error().stack ?? '');
      callers.push(byRoute);
      if (!byRoute) return { updated: 0, failed: [] };
      const report = await followMove(...args);
      reports.push(report);
      return report;
    };
    let res: supertest.Response;
    try {
      res = await move(source, target);
    } finally {
      sync.followMove = followMove;
    }
    const follows = callers.length;
    expect(callers).to.deep.equal([true]);
    // The two organizations' paths, then the two accounts' links
    expect(reports[0]).to.deep.equal({ updated: 4, failed: [] });
    expect(res.body.referencesUpdated).to.equal(4);
    // The hook took the mark the route left
    expect(
      (sync as unknown as { followedBy: Set<string> }).followedBy.size
    ).to.equal(0);
    expect(follows).to.equal(1);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body).to.include({ success: true, newDn: moved });
    expect(res.body.referencesUpdated).to.be.at.least(3);
    expect(await read(dnOf(IN_SOURCE), 'twakeDepartmentLink')).to.equal(moved);
    expect(await read(dnOf(IN_SOURCE), 'twakeDepartmentPath')).to.equal(
      'OmfTarget / OmfSource'
    );
    expect(await read(dnOf(IN_CHILD), 'twakeDepartmentLink')).to.equal(
      movedChild
    );
    expect(await read(dnOf(IN_CHILD), 'twakeDepartmentPath')).to.equal(
      'OmfTarget / OmfSource / OmfChild'
    );
    expect(await read(movedChild, 'twakeDepartmentPath')).to.equal(
      'OmfTarget / OmfSource / OmfChild'
    );
  });

  it('answers 207 for an entry left behind, and the same request repairs it', async () => {
    refuser.failing = dnOf(IN_CHILD);
    const res = await move(source, target);
    expect(res.status, JSON.stringify(res.body)).to.equal(207);
    expect(res.body.success).to.equal(false);
    expect(res.body.referencesFailed).to.deep.include({
      attribute: 'twakeDepartmentLink',
      count: 1,
    });
    expect(await read(dnOf(IN_SOURCE), 'twakeDepartmentLink')).to.equal(moved);
    expect(await read(dnOf(IN_CHILD), 'twakeDepartmentLink')).to.equal(child);

    refuser.failing = undefined;
    const again = await move(source, target);
    expect(again.status, JSON.stringify(again.body)).to.equal(200);
    expect(again.body.referencesUpdated).to.be.at.least(1);
    expect(await read(dnOf(IN_CHILD), 'twakeDepartmentLink')).to.equal(
      movedChild
    );
  });

  it('still answers 404 for an organization that is nowhere', async () => {
    const res = await move(`ou=OmfNowhere,${top}`, target);
    expect(res.status).to.equal(404);
  });

  it('refuses to move the top organization', async () => {
    const res = await move(top, target);
    expect(res.status).to.equal(400);
  });

  it('refuses to move the transit branch', async () => {
    const res = await move(transit, target);
    expect(res.status).to.equal(400);
  });

  it('refuses to move an organization into the transit branch', async () => {
    const res = await move(source, transit);
    expect(res.status).to.equal(400);
    expect(await read(dnOf(IN_SOURCE), 'twakeDepartmentLink')).to.equal(source);
  });

  it('refuses to move an organization out of the tree', async () => {
    // An organizational unit, but not one of the organizations
    const res = await move(source, userBranch);
    expect(res.status, JSON.stringify(res.body)).to.equal(400);
    expect(await read(source, 'ou')).to.equal('OmfSource');
    expect(await read(dnOf(IN_SOURCE), 'twakeDepartmentLink')).to.equal(source);
    // Beside the tree, and above it: refused before anything is read
    const base = process.env.DM_LDAP_BASE as string;
    for (const outside of [`ou=OmfElsewhere,${base}`, base]) {
      const out = await move(source, outside);
      expect(out.status, outside).to.equal(400);
      expect(out.body.error).to.match(/out of the organization tree/);
    }
    expect(await read(dnOf(IN_SOURCE), 'twakeDepartmentLink')).to.equal(source);
  });
});
