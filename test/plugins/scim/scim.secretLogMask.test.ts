import fs from 'fs';
import os from 'os';
import path from 'path';

import { expect } from 'chai';

import { parseConfig } from '../../../src/lib/parseConfig';
import configTemplate from '../../../src/config/args';
import { scimOptionsOf } from '../../../src/plugins/scim/scim.options';
import {
  ScimUsers,
  type ScimUsersOptions,
} from '../../../src/plugins/scim/users';
import { isSecretAttribute } from '../../../src/lib/secretAttributes';

/**
 * A SCIM mapping may name a credential this deployment holds under its own
 * attribute, marked `writeOnly`. Building the plugin must feed those names to
 * the log mask, so they are kept out of the logs, not only out of the API
 * responses. The attribute below is one no other test registers and the
 * built-in list does not name, so a `true` here can only come from this
 * construction (GHSA-6wcq-3p3f-jq5r).
 */
describe('SCIM writeOnly attributes reach the log mask', () => {
  const PROBE = 'scimWriteOnlyLogMaskProbe';
  let dir: string;
  let mappingFile: string;
  let savedEnv: string | undefined;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scim-mask-'));
    mappingFile = path.join(dir, 'mapping.json');
    fs.writeFileSync(
      mappingFile,
      JSON.stringify({
        entries: [{ scim: 'probeCredential', ldap: PROBE, writeOnly: true }],
      })
    );
    savedEnv = process.env.DM_SCIM_USER_MAPPING;
    process.env.DM_SCIM_USER_MAPPING = mappingFile;
  });

  after(() => {
    if (savedEnv === undefined) delete process.env.DM_SCIM_USER_MAPPING;
    else process.env.DM_SCIM_USER_MAPPING = savedEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('registers the mapping names when the plugin is built', () => {
    expect(isSecretAttribute(PROBE)).to.equal(false);

    const config = parseConfig(configTemplate, []);
    const opts = {
      ldap: {} as unknown as ScimUsersOptions['ldap'],
      options: scimOptionsOf(config),
      logger: {} as unknown as ScimUsersOptions['logger'],
      baseResolver: {} as unknown as ScimUsersOptions['baseResolver'],
      hookBus: {} as unknown as ScimUsersOptions['hookBus'],
    };
    new ScimUsers(opts);

    expect(isSecretAttribute(PROBE)).to.equal(true);
  });
});
