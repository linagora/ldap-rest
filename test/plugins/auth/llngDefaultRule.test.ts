import express from 'express';
import type { Express, RequestHandler } from 'express';
import request from 'supertest';

import { DM } from '../../../src/bin';
import AuthLLNG from '../../../src/plugins/auth/llng';
import {
  loadLlng,
  llngFixture,
  llngVhost,
  type LlngFixture,
  type LlngModule,
} from '../../helpers/llngHandler';

// A user the `default` location rule refuses is authenticated and not
// allowed: 403, as for a refusal by a location key. lemonldap-ng-handler
// before 0.10.2 rejected that refusal and answered 503 (#855).
describe('LemonLDAP::NG refusal by the default location rule', function () {
  let llng: LlngModule | undefined;
  let fixture: LlngFixture;
  let app: Express;
  let alice: string;
  let bob: string;

  before(async function () {
    llng = await loadLlng();
    if (!llng) return this.skip();
    fixture = llngFixture({
      '^/api/admin': '/\\badmins\\b/.test($groups)',
      '^/api/v1/ldap/groups': 'accept',
      default: '/\\badmins\\b/.test($groups)',
    });
    alice = fixture.session('alice-session', {
      uid: 'alice',
      groups: 'admins',
    });
    bob = fixture.session('bob-session', { uid: 'bob', groups: 'staff' });

    const dm = new DM();
    await dm.ready;
    dm.config.llng_ini = fixture.ini;
    const plugin = new AuthLLNG(dm);
    await plugin.api({} as Express);

    app = express();
    app.use(plugin.authMethod.bind(plugin) as RequestHandler);
    for (const path of [
      '/api/admin/x',
      '/api/v1/ldap/groups',
      '/api/v1/ldap/organizations',
    ])
      app.get(path, (_req, res) => {
        res.json({});
      });
  });

  after(async () => {
    if (llng) await llng.shutdown();
    fixture?.remove();
  });

  const get = (path: string, cookie: string): request.Test =>
    request(app).get(path).set('Host', llngVhost).set('Cookie', cookie);

  it('answers 403 to a user the default rule refuses', async () => {
    await get('/api/v1/ldap/organizations', bob).expect(403);
  });

  it('lets through a user the default rule accepts', async () => {
    await get('/api/v1/ldap/organizations', alice).expect(200);
  });

  it('answers 403 to a refusal by a location key, as before', async () => {
    await get('/api/admin/x', bob).expect(403);
    await get('/api/admin/x', alice).expect(200);
    await get('/api/v1/ldap/groups', bob).expect(200);
  });
});
