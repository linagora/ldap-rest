/**
 * The launcher: what each instance gets, the configurations refused before
 * anything starts, and how the instances stop — together, whichever ends
 * first. Checked on real child processes, as signals and exit codes are.
 */
import { spawn } from 'child_process';
import { createServer } from 'net';
import path from 'path';

import { expect } from 'chai';

import {
  healthPorts,
  launchInstances,
  planInstances,
  serversAnswer,
  shareUnknownVariables,
  UNKNOWN_SHARED,
  type Environment,
  type UnknownSharedReport,
} from '../../src/lib/launcher';

const fixtures = path.join(__dirname, '..', 'fixtures');
const child = path.join(fixtures, 'launcherChild.ts');
const runner = path.join(fixtures, 'launcherRun.ts');

/**
 * Two ports nothing listens on, for a moment: both held while the second is
 * taken, so that they differ
 */
const freePorts = async (): Promise<[number, number]> => {
  const open = (): Promise<ReturnType<typeof createServer>> =>
    new Promise((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(0, () => resolve(server));
    });
  const servers = [await open(), await open()];
  const ports = servers.map(server => {
    const address = server.address();
    return typeof address === 'object' && address ? address.port : 0;
  });
  await Promise.all(
    servers.map(server => new Promise(resolve => server.close(resolve)))
  );
  return [ports[0], ports[1]];
};

const answers = async (port: number): Promise<boolean> =>
  fetch(`http://127.0.0.1:${port}/`).then(
    res => res.ok,
    () => false
  );

const until = async (check: () => Promise<boolean>): Promise<void> => {
  // 20 s: two tsx start-ups on a loaded runner
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('never happened');
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('Launcher', function () {
  this.timeout(30000);

  describe('planInstances', () => {
    it('gives each instance the common environment and its own settings', () => {
      const [ui, api] = planInstances({
        DM_INSTANCES: 'ui, api',
        DM_LDAP_URL: 'ldap://ldap',
        DM_PLUGINS: 'core/static',
        DM_INSTANCE_UI_PLUGINS: 'core/auth/openidconnect',
        DM_INSTANCE_API_PORT: '8082',
        DM_INSTANCE_API_AUTH_TOKENS: '',
        DM_AUTH_TOKENS: 'secret:robot',
        PATH: '/bin',
      });
      expect(ui.name).to.equal('ui');
      expect(ui.port).to.equal(8081);
      expect(ui.env).to.deep.equal({
        DM_LDAP_URL: 'ldap://ldap',
        DM_PLUGINS: 'core/auth/openidconnect',
        DM_AUTH_TOKENS: 'secret:robot',
        PATH: '/bin',
      });
      expect(api.port).to.equal(8082);
      expect(api.env).to.include({
        DM_PORT: '8082',
        DM_PLUGINS: 'core/static',
        DM_AUTH_TOKENS: '',
      });
      expect(api.env).to.not.have.property('DM_INSTANCES');
      expect(api.env).to.not.have.property('DM_INSTANCE_API_PORT');
      // The common DM_* variables each did not set itself
      expect(ui.shared).to.have.members(['DM_LDAP_URL', 'DM_AUTH_TOKENS']);
      expect(api.shared).to.have.members(['DM_LDAP_URL', 'DM_PLUGINS']);
    });

    it('matches an instance name whatever its case', () => {
      const [front] = planInstances({
        DM_INSTANCES: 'Front',
        DM_INSTANCE_front_PORT: '9000',
      });
      expect(front.port).to.equal(9000);
    });

    it('reads the shutdown timeout of each instance', () => {
      const [a, b] = planInstances({
        DM_INSTANCES: 'a,b',
        DM_SHUTDOWN_TIMEOUT: '1000',
        DM_INSTANCE_B_PORT: '8082',
        DM_INSTANCE_B_SHUTDOWN_TIMEOUT: '',
      });
      expect(a.shutdownTimeout).to.equal(1000);
      expect(b.shutdownTimeout).to.equal(20000);
    });

    const refused: [string, Environment, string[], RegExp][] = [
      ['an empty list', { DM_INSTANCES: ' , ' }, [], /names no instance/],
      [
        'command-line arguments',
        { DM_INSTANCES: 'a' },
        ['--port', '1'],
        /command-line arguments/,
      ],
      [
        'a name with an underscore',
        { DM_INSTANCES: 'my_ui' },
        [],
        /"my_ui" is not an instance name/,
      ],
      [
        'a name listed twice',
        { DM_INSTANCES: 'ui,UI' },
        [],
        /"UI" is listed twice/,
      ],
      [
        'a setting for an instance not listed',
        { DM_INSTANCES: 'ui', DM_INSTANCE_API_PORT: '8082' },
        [],
        /DM_INSTANCE_API_PORT names no instance of DM_INSTANCES \(ui\)/,
      ],
      [
        'a setting naming no variable',
        { DM_INSTANCES: 'ui', DM_INSTANCE_UI_: 'x' },
        [],
        /names no variable/,
      ],
      [
        'an instance launching instances',
        { DM_INSTANCES: 'ui', DM_INSTANCE_UI_INSTANCES: 'a,b' },
        [],
        /cannot launch instances/,
      ],
      [
        'two instances on the default port',
        { DM_INSTANCES: 'ui,api' },
        [],
        /Instances ui and api both listen on port 8081/,
      ],
      [
        'two instances on one port',
        {
          DM_INSTANCES: 'ui,api',
          DM_INSTANCE_UI_PORT: '9000',
          DM_INSTANCE_API_PORT: '9000',
        },
        [],
        /both listen on port 9000/,
      ],
      [
        'two spellings of one setting',
        {
          DM_INSTANCES: 'ui',
          DM_INSTANCE_UI_PORT: '9000',
          DM_INSTANCE_ui_PORT: '9001',
        },
        [],
        /DM_INSTANCE_UI_PORT and DM_INSTANCE_ui_PORT both set DM_PORT of instance UI/,
      ],
      [
        'a port the server would not read',
        { DM_INSTANCES: 'ui', DM_INSTANCE_UI_PORT: '8.081e3' },
        [],
        /Instance ui: DM_PORT "8.081e3" is not a port number/,
      ],
      [
        'a port that is not one',
        { DM_INSTANCES: 'ui', DM_INSTANCE_UI_PORT: 'http' },
        [],
        /Instance ui: DM_PORT "http" is not a port number/,
      ],
    ];
    for (const [what, env, argv, message] of refused)
      it(`refuses ${what}`, () => {
        expect(() => planInstances(env, argv)).to.throw(message);
      });
  });

  describe('healthPorts', () => {
    it('names the server port without DM_INSTANCES', () => {
      expect(healthPorts({})).to.deep.equal([8081]);
      expect(healthPorts({ DM_PORT: '8090', DM_INSTANCES: '' })).to.deep.equal([
        8090,
      ]);
    });

    it('names every instance port with DM_INSTANCES', () => {
      expect(
        healthPorts({
          DM_INSTANCES: 'ui,api',
          DM_INSTANCE_API_PORT: '8082',
        })
      ).to.deep.equal([8081, 8082]);
    });
  });

  describe('serversAnswer', () => {
    it('asks every instance, and fails when one does not answer', async () => {
      const ports = await freePorts();
      const env = {
        PATH: process.env.PATH,
        DM_INSTANCES: 'a,b',
        DM_INSTANCE_A_PORT: String(ports[0]),
        DM_INSTANCE_B_PORT: String(ports[1]),
        DM_INSTANCE_B_TEST_LAUNCHER_READY: 'no',
      };
      expect(await serversAnswer(env)).to.equal(false);
      const launch = launchInstances(planInstances(env), {
        command: process.execPath,
        args: ['--import', 'tsx', child],
        log: () => undefined,
      });
      await until(async () => (await answers(ports[0])) && answers(ports[1]));
      expect(await serversAnswer(env)).to.equal(true);
      expect(await serversAnswer(env, '/readyz')).to.equal(false);
      launch.stop('SIGTERM');
      await launch.done;
    });

    it('throws on a configuration that cannot run', async () => {
      let error: unknown;
      await serversAnswer({ DM_INSTANCES: 'a,b' }).catch(err => (error = err));
      expect(String(error)).to.include('both listen on port 8081');
    });
  });

  describe('shareUnknownVariables', () => {
    const instance = {
      LDAP_REST_INSTANCE: 'api',
      LDAP_REST_INSTANCE_SHARED: 'DM_AUTH_TOKENS,DM_LDAP_URL',
    };

    it('hands the launcher the common variables, and keeps its own', () => {
      const sent: UnknownSharedReport[] = [];
      expect(
        shareUnknownVariables(
          ['DM_AUTH_TOKENS', 'DM_PLUGNS'],
          true,
          instance,
          message => sent.push(message)
        )
      ).to.deep.equal(['DM_PLUGNS']);
      expect(sent).to.deep.equal([
        {
          type: UNKNOWN_SHARED,
          names: ['DM_AUTH_TOKENS'],
          strict: true,
        },
      ]);
    });

    it('answers the launcher with nothing unknown too', () => {
      const sent: UnknownSharedReport[] = [];
      expect(
        shareUnknownVariables([], false, instance, message =>
          sent.push(message)
        )
      ).to.deep.equal([]);
      expect(sent).to.have.length(1);
      expect(sent[0].names).to.deep.equal([]);
    });

    it('keeps everything outside an instance, or without a channel', () => {
      const sent: UnknownSharedReport[] = [];
      const unknown = ['DM_AUTH_TOKENS', 'DM_PLUGNS'];
      expect(
        shareUnknownVariables(unknown, false, {}, message => sent.push(message))
      ).to.deep.equal(unknown);
      expect(
        shareUnknownVariables(unknown, false, instance, undefined)
      ).to.deep.equal(unknown);
      expect(sent).to.deep.equal([]);
    });
  });

  describe('launchInstances', () => {
    const start = async (
      env: Environment
    ): Promise<{
      launch: ReturnType<typeof launchInstances>;
      ports: number[];
      lines: string[];
    }> => {
      const ports = await freePorts();
      const lines: string[] = [];
      const launch = launchInstances(
        planInstances({
          PATH: process.env.PATH,
          DM_INSTANCES: 'a,b',
          DM_INSTANCE_A_PORT: String(ports[0]),
          DM_INSTANCE_B_PORT: String(ports[1]),
          ...env,
        }),
        {
          command: process.execPath,
          args: ['--import', 'tsx', child],
          log: line => lines.push(line),
        }
      );
      return { launch, ports, lines };
    };

    it('starts every instance and stops them all on a signal', async () => {
      const { launch, ports } = await start({});
      await until(async () => (await answers(ports[0])) && answers(ports[1]));
      launch.stop('SIGTERM');
      expect(await launch.done).to.deep.equal({ signal: 'SIGTERM' });
      expect(await answers(ports[0])).to.equal(false);
      expect(await answers(ports[1])).to.equal(false);
    });

    it('stops the others when one exits, and ends with its code', async () => {
      const { launch, lines } = await start({
        DM_INSTANCE_B_TEST_LAUNCHER_MODE: 'crash',
      });
      expect(await launch.done).to.deep.equal({ code: 3 });
      expect(lines).to.include('instance b exited with 3: stopping the others');
      // By its handler or, still starting, by the signal itself
      expect(
        lines.filter(line => line.startsWith('instance a '))
      ).to.have.length(2);
    });

    it('kills an instance that does not stop in its own time', async function () {
      this.timeout(15000);
      // b keeps the default 20 s: a is killed on its own 100 ms, not on b's
      const { launch, ports, lines } = await start({
        DM_INSTANCE_A_SHUTDOWN_TIMEOUT: '100',
        DM_INSTANCE_A_TEST_LAUNCHER_MODE: 'hang',
      });
      await until(async () => (await answers(ports[0])) && answers(ports[1]));
      const sent = Date.now();
      launch.stop('SIGTERM');
      expect(await launch.done).to.deep.equal({ signal: 'SIGTERM' });
      expect(Date.now() - sent).to.be.below(10000);
      expect(lines).to.include('instance a did not stop in 5100 ms: killed');
      expect(lines).to.include('instance a ended by SIGKILL');
      expect(lines).to.include('instance b exited with 0');
    });

    it('kills every instance on a second signal', async () => {
      const { launch, ports, lines } = await start({
        DM_TEST_LAUNCHER_MODE: 'hang',
      });
      await until(async () => (await answers(ports[0])) && answers(ports[1]));
      launch.stop('SIGTERM');
      await new Promise(resolve => setTimeout(resolve, 1100));
      launch.stop('SIGINT');
      expect(await launch.done).to.deep.equal({ signal: 'SIGTERM' });
      expect(lines).to.include('SIGINT again: killing every instance');
    });

    it('kills every instance on another signal, however soon', async () => {
      const { launch, ports, lines } = await start({
        DM_TEST_LAUNCHER_MODE: 'hang',
      });
      await until(async () => (await answers(ports[0])) && answers(ports[1]));
      launch.stop('SIGTERM');
      launch.stop('SIGINT');
      expect(await launch.done).to.deep.equal({ signal: 'SIGTERM' });
      expect(lines).to.include('SIGINT again: killing every instance');
    });

    describe('the common variables', () => {
      // One each reads, DM_SHARED_ONE by b, and one neither reads
      const reports = {
        DM_SHARED_ONE: '1',
        DM_SHARED_TWO: '1',
        DM_INSTANCE_A_TEST_LAUNCHER_UNKNOWN: 'DM_SHARED_ONE,DM_SHARED_TWO',
        DM_INSTANCE_B_TEST_LAUNCHER_UNKNOWN: 'DM_SHARED_TWO',
      };
      const unknownLine =
        'Unknown configuration: environment variable DM_SHARED_TWO — no ' +
        'instance reads it';

      it('reports those no instance reads, once all have answered', async () => {
        const { launch, ports, lines } = await start(reports);
        await until(async () =>
          Promise.resolve(lines.some(line => line.startsWith('Unknown')))
        );
        expect(lines.filter(line => line.startsWith('Unknown'))).to.deep.equal([
          unknownLine,
        ]);
        // A warning: the instances serve
        expect(await answers(ports[0])).to.equal(true);
        expect(await answers(ports[1])).to.equal(true);
        launch.stop('SIGTERM');
        expect(await launch.done).to.deep.equal({ signal: 'SIGTERM' });
      });

      it('reports nothing when every one is read', async () => {
        const { launch, ports, lines } = await start({
          ...reports,
          DM_INSTANCE_B_TEST_LAUNCHER_UNKNOWN: '',
        });
        await until(async () => (await answers(ports[0])) && answers(ports[1]));
        // Both have answered by the time they serve, and a little more
        await new Promise(resolve => setTimeout(resolve, 200));
        launch.stop('SIGTERM');
        expect(await launch.done).to.deep.equal({ signal: 'SIGTERM' });
        expect(lines.filter(line => line.startsWith('Unknown'))).to.deep.equal(
          []
        );
      });

      it('stops every instance under --strict-options in one', async () => {
        const { launch, lines } = await start({
          ...reports,
          DM_INSTANCE_B_TEST_LAUNCHER_STRICT: 'yes',
        });
        expect(await launch.done).to.deep.equal({ code: 1 });
        expect(lines).to.include(
          `${unknownLine}; --strict-options: stopping every instance`
        );
      });
    });

    it('refuses to launch no instance', () => {
      expect(() =>
        launchInstances([], { command: process.execPath, args: [] })
      ).to.throw('No instance to launch');
    });

    it('takes a signal repeated at once as the same one', async () => {
      const { launch, ports, lines } = await start({});
      await until(async () => (await answers(ports[0])) && answers(ports[1]));
      launch.stop('SIGINT');
      launch.stop('SIGINT');
      expect(await launch.done).to.deep.equal({ signal: 'SIGINT' });
      expect(lines.join('\n')).to.not.include('again');
      expect(
        lines.filter(line => line.endsWith('ended by SIGINT'))
      ).to.have.length(2);
    });

    it('relays SIGHUP as SIGTERM', async () => {
      const { launch, ports, lines } = await start({});
      await until(async () => (await answers(ports[0])) && answers(ports[1]));
      launch.stop('SIGHUP');
      expect(await launch.done).to.deep.equal({ signal: 'SIGHUP' });
      expect(lines).to.include('instance a exited with 0');
      expect(lines).to.include('instance b exited with 0');
    });

    it('ends with 1 when an instance cannot be run', async () => {
      const lines: string[] = [];
      const launch = launchInstances(planInstances({ DM_INSTANCES: 'a' }), {
        command: path.join(fixtures, 'no-such-command'),
        args: [],
        log: line => lines.push(line),
      });
      expect(await launch.done).to.deep.equal({ code: 1 });
      expect(lines[0]).to.match(/^instance a could not run: /);
    });
  });

  describe('runLauncher', () => {
    const run = (
      env: Environment,
      argv: string[] = [],
      signal?: NodeJS.Signals
    ): Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      pids: number[];
      stderr: string;
    }> =>
      new Promise((resolve, reject) => {
        const proc = spawn(
          process.execPath,
          ['--import', 'tsx', runner, ...argv],
          {
            env: { PATH: process.env.PATH, ...env },
            stdio: ['ignore', 'ignore', 'pipe'],
          }
        );
        let stderr = '';
        const pids: number[] = [];
        proc.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
          for (const [, pid] of chunk
            .toString()
            .matchAll(/started, pid (\d+)/g))
            pids.push(Number(pid));
          if (signal && pids.length === 2) proc.kill(signal);
        });
        proc.on('error', reject);
        proc.on('exit', (code, exitSignal) =>
          resolve({ code, signal: exitSignal, pids, stderr })
        );
      });

    it('ends by the signal it got, once every instance is gone', async () => {
      const ports = await freePorts();
      const out = await run(
        {
          DM_INSTANCES: 'a,b',
          DM_INSTANCE_A_PORT: String(ports[0]),
          DM_INSTANCE_B_PORT: String(ports[1]),
        },
        [],
        'SIGTERM'
      );
      expect(out.signal).to.equal('SIGTERM');
      expect(out.pids).to.have.length(2);
      for (const pid of out.pids) expect(alive(pid)).to.equal(false);
    });

    it('ends with the code of the instance that left', async () => {
      const ports = await freePorts();
      const out = await run({
        DM_INSTANCES: 'a,b',
        DM_INSTANCE_A_PORT: String(ports[0]),
        DM_INSTANCE_B_PORT: String(ports[1]),
        DM_INSTANCE_B_TEST_LAUNCHER_MODE: 'crash',
      });
      expect(out.code).to.equal(3);
    });

    const killed = async (followDelay: number): Promise<void> => {
      const ports = await freePorts();
      const proc = spawn(process.execPath, ['--import', 'tsx', runner], {
        env: {
          PATH: process.env.PATH,
          DM_INSTANCES: 'a,b',
          DM_INSTANCE_A_PORT: String(ports[0]),
          DM_INSTANCE_B_PORT: String(ports[1]),
          DM_TEST_LAUNCHER_FOLLOW_DELAY: String(followDelay),
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      const pids: number[] = [];
      proc.stderr.on('data', (chunk: Buffer) => {
        for (const [, pid] of chunk.toString().matchAll(/started, pid (\d+)/g))
          pids.push(Number(pid));
      });
      await until(async () => (await answers(ports[0])) && answers(ports[1]));
      proc.kill('SIGKILL');
      expect(pids).to.have.length(2);
      await until(async () => pids.every(pid => !alive(pid)));
    };

    it('leaves no instance behind when it is killed', () => killed(0));

    it('leaves no instance behind when it is killed before they follow it', () =>
      // Both serve before following the launcher, which is gone by then
      killed(1500));

    it('starts nothing when the configuration cannot run', async () => {
      const out = await run({ DM_INSTANCES: 'a,b' });
      expect(out.code).to.equal(1);
      expect(out.pids).to.deep.equal([]);
      expect(out.stderr).to.include('both listen on port 8081');
    });
  });
});
