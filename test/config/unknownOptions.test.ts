import { expect } from 'chai';

import { ConfigParser, type ConfigEntry } from '../../src/lib/parseConfig';
import configArgs from '../../src/config/args';
import {
  defineOptions,
  opt,
  readOptions,
  unknownEnvironmentOptions,
} from '../../src/config/options';
import { DM } from '../../src/bin';
import { UNKNOWN_SHARED } from '../../src/lib/launcher';

describe('unknown options', () => {
  it('keeps the CLI arguments no entry declares', () => {
    const parser = new ConfigParser(configArgs);
    const config = parser.parse([
      'node',
      'ldap-rest',
      '--not-an-option',
      'value',
      '--port',
      '8080',
    ]);
    expect(parser.unknownOptions).to.deep.equal(['--not-an-option']);
    expect(
      (config as unknown as Record<string, unknown>).not_an_option
    ).to.equal('value');
  });

  it('names the DM_* variables no entry reads', () => {
    expect(
      unknownEnvironmentOptions(configArgs, {
        DM_PORT: '8080',
        DM_NOT_AN_OPTION: 'x',
        DM_TEST_HELPER: 'y',
      })
    ).to.deep.equal(['DM_NOT_AN_OPTION']);
  });

  it('reads a declared environment variable the parser did not carry', () => {
    const saved = process.env.DM_EXT_URL;
    process.env.DM_EXT_URL = 'https://example.com';
    try {
      const definitions = defineOptions({
        ext_url: opt.string({ env: 'DM_EXT_URL', default: '' }),
      });
      expect(readOptions(definitions, {}).ext_url).to.equal(
        'https://example.com'
      );
    } finally {
      if (saved === undefined) delete process.env.DM_EXT_URL;
      else process.env.DM_EXT_URL = saved;
    }
  });

  it('leaves a declared environment alias out of the unknown ones', () => {
    const entries: ConfigEntry[] = [
      [
        '--new-name',
        'DM_NEW_NAME',
        '',
        'string',
        undefined,
        undefined,
        false,
        ['--old-name'],
        ['DM_OLD_NAME'],
      ],
    ];
    expect(
      unknownEnvironmentOptions([...entries], {
        DM_NEW_NAME: 'x',
        DM_OLD_NAME: 'y',
        DM_NOT_AN_OPTION: 'z',
      })
    ).to.deep.equal(['DM_NOT_AN_OPTION']);
  });

  it('keeps an empty canonical string rather than reading the alias', () => {
    const saved = {
      canonical: process.env.DM_EXT_URL,
      alias: process.env.DM_EXT_OLD_URL,
    };
    process.env.DM_EXT_URL = '';
    process.env.DM_EXT_OLD_URL = 'https://example.com';
    try {
      const definitions = defineOptions({
        ext_url: opt.string({
          env: 'DM_EXT_URL',
          envAliases: ['DM_EXT_OLD_URL'],
          default: 'https://default.example.com',
          emptyIsValue: true,
        }),
      });
      expect(readOptions(definitions, {}).ext_url).to.equal('');
    } finally {
      if (saved.canonical === undefined) delete process.env.DM_EXT_URL;
      else process.env.DM_EXT_URL = saved.canonical;
      if (saved.alias === undefined) delete process.env.DM_EXT_OLD_URL;
      else process.env.DM_EXT_OLD_URL = saved.alias;
    }
  });

  it('reads a declared environment alias the parser did not carry', () => {
    const saved = process.env.DM_EXT_OLD_URL;
    process.env.DM_EXT_OLD_URL = 'https://example.com';
    try {
      const definitions = defineOptions({
        ext_url: opt.string({
          env: 'DM_EXT_URL',
          envAliases: ['DM_EXT_OLD_URL'],
          default: '',
        }),
      });
      expect(readOptions(definitions, {}).ext_url).to.equal(
        'https://example.com'
      );
    } finally {
      if (saved === undefined) delete process.env.DM_EXT_OLD_URL;
      else process.env.DM_EXT_OLD_URL = saved;
    }
  });

  it('reads a declared CLI alias the parser did not carry and warns', () => {
    const definitions = defineOptions({
      ext_url: opt.string({
        env: 'DM_EXT_URL',
        aliases: ['ext-uri'],
        default: '',
      }),
    });
    const warnings: string[] = [];
    const options = readOptions(
      definitions,
      { ext_uri: 'https://example.com' },
      new Set(),
      message => warnings.push(message)
    );

    expect(options.ext_url).to.equal('https://example.com');
    expect(warnings).to.deep.equal([
      'Configuration: --ext-uri is deprecated, use --ext-url',
    ]);
  });

  it('warns when a declared environment alias is read', () => {
    const saved = process.env.DM_EXT_LEGACY_URL;
    process.env.DM_EXT_LEGACY_URL = 'https://example.com';
    try {
      const definitions = defineOptions({
        ext_url: opt.string({
          env: 'DM_EXT_URL',
          envAliases: ['DM_EXT_LEGACY_URL'],
          default: '',
        }),
      });
      const warnings: string[] = [];
      const options = readOptions(definitions, {}, new Set(), message =>
        warnings.push(message)
      );

      expect(options.ext_url).to.equal('https://example.com');
      expect(warnings).to.deep.equal([
        'Configuration: DM_EXT_LEGACY_URL is deprecated, use DM_EXT_URL',
      ]);
    } finally {
      if (saved === undefined) delete process.env.DM_EXT_LEGACY_URL;
      else process.env.DM_EXT_LEGACY_URL = saved;
    }
  });

  it('does not warn for the canonical name', () => {
    const definitions = defineOptions({
      ext_url: opt.string({
        env: 'DM_EXT_URL',
        aliases: ['ext-uri'],
        default: '',
      }),
    });
    const warnings: string[] = [];
    const options = readOptions(
      definitions,
      { ext_url: 'https://example.com' },
      new Set(),
      message => warnings.push(message)
    );

    expect(options.ext_url).to.equal('https://example.com');
    expect(warnings).to.deep.equal([]);
  });

  it('does not warn for an environment alias the CLI overrides', () => {
    const saved = process.env.DM_EXT_SUPERSEDED_URL;
    process.env.DM_EXT_SUPERSEDED_URL = 'https://alias.example.com';
    try {
      const definitions = defineOptions({
        ext_url: opt.string({
          env: 'DM_EXT_URL',
          envAliases: ['DM_EXT_SUPERSEDED_URL'],
          default: '',
        }),
      });
      const warnings: string[] = [];
      const options = readOptions(
        definitions,
        { ext_url: 'https://cli.example.com' },
        new Set(),
        message => warnings.push(message)
      );

      expect(options.ext_url).to.equal('https://cli.example.com');
      expect(warnings).to.deep.equal([]);
    } finally {
      if (saved === undefined) delete process.env.DM_EXT_SUPERSEDED_URL;
      else process.env.DM_EXT_SUPERSEDED_URL = saved;
    }
  });

  it('refuses an unknown variable with --strict-options', async () => {
    const saved = {
      DM_STRICT_OPTIONS: process.env.DM_STRICT_OPTIONS,
      DM_NOT_AN_OPTION: process.env.DM_NOT_AN_OPTION,
    };
    process.env.DM_STRICT_OPTIONS = 'true';
    process.env.DM_NOT_AN_OPTION = 'x';
    try {
      let error: Error | undefined;
      try {
        await new DM().ready;
      } catch (caught) {
        error = caught as Error;
      }
      expect(error?.message).to.match(
        /Unknown configuration: .*DM_NOT_AN_OPTION/
      );
    } finally {
      for (const [name, value] of Object.entries(saved))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  });

  it('hands the launcher the common variables, and judges its own', async () => {
    // As an instance the launcher started: DM_SHARED_UNREAD is common,
    // another instance may read it; DM_NOT_AN_OPTION is its own
    const saved = {
      DM_STRICT_OPTIONS: process.env.DM_STRICT_OPTIONS,
      DM_NOT_AN_OPTION: process.env.DM_NOT_AN_OPTION,
      DM_SHARED_UNREAD: process.env.DM_SHARED_UNREAD,
      LDAP_REST_INSTANCE: process.env.LDAP_REST_INSTANCE,
      LDAP_REST_INSTANCE_SHARED: process.env.LDAP_REST_INSTANCE_SHARED,
    };
    process.env.DM_STRICT_OPTIONS = 'true';
    process.env.DM_NOT_AN_OPTION = 'x';
    process.env.DM_SHARED_UNREAD = 'x';
    process.env.LDAP_REST_INSTANCE = 'api';
    process.env.LDAP_REST_INSTANCE_SHARED = 'DM_SHARED_UNREAD';
    const channel = process as { send?: (message: unknown) => boolean };
    const send = channel.send;
    const sent: unknown[] = [];
    channel.send = (message: unknown): boolean => sent.push(message) > 0;
    try {
      let error: Error | undefined;
      try {
        await new DM().ready;
      } catch (caught) {
        error = caught as Error;
      }
      expect(error?.message).to.match(
        /Unknown configuration: .*DM_NOT_AN_OPTION/
      );
      expect(error?.message).to.not.contain('DM_SHARED_UNREAD');
      expect(sent).to.deep.equal([
        { type: UNKNOWN_SHARED, names: ['DM_SHARED_UNREAD'], strict: true },
      ]);
    } finally {
      if (send === undefined) delete channel.send;
      else channel.send = send;
      for (const [name, value] of Object.entries(saved))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  });
});
