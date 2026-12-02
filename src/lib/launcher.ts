/**
 * Several servers in one container: `DM_INSTANCES` names them, and each
 * runs as its own process with the common environment and its
 * `DM_INSTANCE_<NAME>_<VARIABLE>` settings, see
 * `docs/usage/operations.md#several-instances-in-one-container`
 * @module lib/launcher
 */
import { spawn, type ChildProcess } from 'child_process';
import { constants as osConstants } from 'os';

import configArgs from '../config/args.js';

import { parseNumber } from './parseConfig.js';

export type Environment = Record<string, string | undefined>;
export type StopSignal = 'SIGTERM' | 'SIGINT' | 'SIGHUP';

/** Names the instances; the launcher runs only when it names one */
export const INSTANCES_VARIABLE = 'DM_INSTANCES';
/** `DM_INSTANCE_<NAME>_<VARIABLE>` sets `DM_<VARIABLE>` in one instance */
export const OVERRIDE_PREFIX = 'DM_INSTANCE_';

/** Set in each instance's environment to its name: it runs under a launcher */
export const INSTANCE_MARKER = 'LDAP_REST_INSTANCE';

/**
 * Set in each instance's environment to the `DM_*` variables it got from
 * the common environment, comma-separated: whether one of them is read is
 * not the instance's alone to say, see {@link shareUnknownVariables}
 */
export const SHARED_MARKER = 'LDAP_REST_INSTANCE_SHARED';

/** The type of an {@link UnknownSharedReport}, the one message on the channel */
export const UNKNOWN_SHARED = 'ldap-rest:unknown-shared';

/** What an instance tells the launcher of the common variables it does not read */
export interface UnknownSharedReport {
  type: typeof UNKNOWN_SHARED;
  /** Common variables none of its options reads */
  names: string[];
  /** Whether it runs with `--strict-options` */
  strict: boolean;
}

/** How long past its own `--shutdown-timeout` an instance gets before SIGKILL */
export const KILL_GRACE_MS = 5000;

/**
 * A signal repeated within this delay is the same one delivered twice — a
 * terminal's Ctrl-C reaching the launcher and the `npx` above it, which
 * forwards it — not a second request
 */
export const REPEAT_MS = 1000;

const STOP_SIGNALS: StopSignal[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/** One server to run */
export interface Instance {
  /** As `DM_INSTANCES` spells it */
  name: string;
  /** The whole environment of its process */
  env: Record<string, string>;
  /** The port it serves on, `/healthz` included */
  port: number;
  /** Its `--shutdown-timeout`, in ms */
  shutdownTimeout: number;
  /** The `DM_*` variables of its environment that are common, not its own */
  shared: string[];
}

/** How the launcher ended: by a signal it got, or because an instance left */
export type LauncherEnd = { signal: StopSignal } | { code: number };

/** The instances running, and how to stop them */
export interface Launch {
  /** Settles once every instance has exited */
  done: Promise<LauncherEnd>;
  /**
   * Stop every instance, SIGHUP relayed as SIGTERM, which a server handles;
   * another call {@link REPEAT_MS} or more later kills them
   */
  stop(signal: StopSignal): void;
  /** SIGKILL the instances still running */
  kill(): void;
}

function defaultOf(env: string): number {
  const entry = configArgs.find(arg => arg[1] === env);
  return entry?.[2] as number;
}

/**
 * The instances `DM_INSTANCES` names, or none.
 *
 * @param env the environment
 * @returns the names as listed, empty when the launcher does not apply
 */
export function instanceNames(env: Environment): string[] {
  return (env[INSTANCES_VARIABLE] ?? '').split(/[\s,;]+/).filter(Boolean);
}

/**
 * The port one environment serves on.
 *
 * @param env a server's environment
 * @returns `DM_PORT`, or the default when it is empty
 * @throws Error when `DM_PORT` is not a port number
 */
export function portOf(env: Environment): number {
  const raw = env.DM_PORT?.trim();
  if (!raw) return defaultOf('DM_PORT');
  const port = parseNumber(raw);
  if (!(port >= 1 && port <= 65535))
    throw new Error(`DM_PORT "${raw}" is not a port number`);
  return port;
}

function shutdownTimeoutOf(env: Environment): number {
  const raw = env.DM_SHUTDOWN_TIMEOUT?.trim();
  const ms = raw ? parseNumber(raw) : NaN;
  return ms >= 0 ? ms : defaultOf('DM_SHUTDOWN_TIMEOUT');
}

/**
 * Build the instances `DM_INSTANCES` names from the environment.
 *
 * Each one gets the environment without `DM_INSTANCES` and the
 * `DM_INSTANCE_*` variables, then its own `DM_INSTANCE_<NAME>_<VARIABLE>`
 * as `DM_<VARIABLE>`, an empty value included. A configuration that cannot
 * run as written is refused rather than half started.
 *
 * @param env the launcher's environment
 * @param argv its command-line arguments, which must be empty
 * @returns one instance per name, in the order listed
 * @throws Error on command-line arguments, a name that is not letters and
 *         digits or is listed twice, a `DM_INSTANCE_*` variable naming no
 *         listed instance or no variable or the launcher's own variables,
 *         two spellings of one setting, and two instances on one port
 */
export function planInstances(
  env: Environment,
  argv: string[] = []
): Instance[] {
  const listed = instanceNames(env);
  if (listed.length === 0)
    throw new Error(`${INSTANCES_VARIABLE} names no instance`);
  if (argv.length > 0)
    throw new Error(
      `${INSTANCES_VARIABLE}: command-line arguments would apply to every ` +
        `instance and override its ${OVERRIDE_PREFIX}* settings; configure ` +
        'the instances with the environment only'
    );

  const overrides = new Map<string, Record<string, string>>();
  const setBy = new Map<string, string>();
  for (const name of listed) {
    if (!/^[A-Za-z0-9]+$/.test(name))
      throw new Error(
        `${INSTANCES_VARIABLE}: "${name}" is not an instance name, which ` +
          `takes letters and digits only (${OVERRIDE_PREFIX}<NAME>_<VARIABLE> ` +
          'ends the name at the first underscore)'
      );
    const key = name.toUpperCase();
    if (overrides.has(key))
      throw new Error(`${INSTANCES_VARIABLE}: "${name}" is listed twice`);
    overrides.set(key, {});
  }

  const common: Record<string, string> = {};
  for (const [variable, value] of Object.entries(env)) {
    if (value === undefined || variable === INSTANCES_VARIABLE) continue;
    if (!variable.startsWith(OVERRIDE_PREFIX)) {
      common[variable] = value;
      continue;
    }
    const rest = variable.substring(OVERRIDE_PREFIX.length);
    const cut = rest.indexOf('_');
    const name = (cut === -1 ? rest : rest.substring(0, cut)).toUpperCase();
    const target = cut === -1 ? '' : rest.substring(cut + 1);
    const own = overrides.get(name);
    if (!own)
      throw new Error(
        `${variable} names no instance of ${INSTANCES_VARIABLE} ` +
          `(${listed.join(', ')})`
      );
    if (!target)
      throw new Error(
        `${variable} names no variable: ${OVERRIDE_PREFIX}${name}_<VARIABLE> ` +
          'sets DM_<VARIABLE>'
      );
    if (target === 'INSTANCES' || target.startsWith('INSTANCE_'))
      throw new Error(
        `${variable}: an instance cannot launch instances of its own`
      );
    const key = `${name}_${target}`;
    const earlier = setBy.get(key);
    if (earlier !== undefined)
      throw new Error(
        `${earlier} and ${variable} both set DM_${target} of instance ${name}`
      );
    setBy.set(key, variable);
    own[`DM_${target}`] = value;
  }

  const byPort = new Map<number, string>();
  return listed.map(name => {
    // Every listed name has its entry, set above
    const own = overrides.get(name.toUpperCase()) as Record<string, string>;
    const instanceEnv = { ...common, ...own };
    let port: number;
    try {
      port = portOf(instanceEnv);
    } catch (err) {
      throw new Error(`Instance ${name}: ${(err as Error).message}`);
    }
    const other = byPort.get(port);
    if (other !== undefined)
      throw new Error(
        `Instances ${other} and ${name} both listen on port ${port}: give ` +
          `each its own with ${OVERRIDE_PREFIX}<NAME>_PORT`
      );
    byPort.set(port, name);
    return {
      name,
      env: instanceEnv,
      port,
      shutdownTimeout: shutdownTimeoutOf(instanceEnv),
      shared: Object.keys(common).filter(
        variable => variable.startsWith('DM_') && !(variable in own)
      ),
    };
  });
}

/**
 * The ports a health check must find answering.
 *
 * @param env the container's environment
 * @returns every instance's port under `DM_INSTANCES`, else the server's
 * @throws Error when the instances cannot run, as {@link planInstances}
 */
export function healthPorts(env: Environment): number[] {
  return instanceNames(env).length > 0
    ? planInstances(env).map(instance => instance.port)
    : [portOf(env)];
}

/**
 * Whether every server of the container answers a probe with a 2xx: the
 * image's health check, and the Helm chart's probes under `DM_INSTANCES`.
 *
 * @param env the container's environment
 * @param path `/healthz` or `/readyz`
 * @param timeoutMs how long each server gets to answer
 * @returns true when every one did
 * @throws Error when the instances cannot run, as {@link planInstances}
 */
export async function serversAnswer(
  env: Environment,
  path = '/healthz',
  timeoutMs = 4000
): Promise<boolean> {
  const answers = await Promise.all(
    healthPorts(env).map(port =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        signal: AbortSignal.timeout(timeoutMs),
      }).then(
        res => res.ok,
        () => false
      )
    )
  );
  return answers.every(Boolean);
}

const exitCodeOf = (signal: keyof typeof osConstants.signals): number =>
  128 + osConstants.signals[signal];

const say = (message: string): void => {
  process.stderr.write(`ldap-rest launcher: ${message}\n`);
};

/**
 * Start every instance, each in a process of its own, and follow them.
 *
 * The processes are detached, in their own process group, so a signal
 * reaches them once, from here: a terminal's Ctrl-C reaching them as well
 * would be their second signal, which ends a server at once. Each keeps an
 * IPC channel to the launcher, which closes however the launcher ends, and
 * stops when it does ({@link followLauncher}). When one
 * instance exits on its own, the others are stopped and the launcher ends
 * with its code (1 when that was 0): a container missing a server must not
 * look healthy. An instance still running its own `--shutdown-timeout` plus
 * {@link KILL_GRACE_MS} after it was told to stop is killed.
 *
 * Once every instance has said which common variables it does not read
 * ({@link shareUnknownVariables}), those none of them reads are reported;
 * when one instance runs with `--strict-options`, every instance is then
 * stopped and the launcher ends with 1.
 *
 * @param instances what {@link planInstances} returned, one at least
 * @param options `command` and `args` start a server, `log` replaces the
 *        lines written to stderr
 * @returns the running instances
 * @throws Error when there is no instance to run
 */
export function launchInstances(
  instances: Instance[],
  options: { command: string; args: string[]; log?: (line: string) => void }
): Launch {
  if (instances.length === 0) throw new Error('No instance to launch');
  const log = options.log ?? say;
  const running = new Map<
    string,
    {
      child: ChildProcess;
      instance: Instance;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  let ending: LauncherEnd | undefined;
  let firstSignal: { signal: StopSignal; at: number } | undefined;
  let settle: (end: LauncherEnd) => void = () => undefined;
  const done = new Promise<LauncherEnd>(resolve => (settle = resolve));

  const kill = (): void => {
    for (const { child } of running.values()) child.kill('SIGKILL');
  };

  const unread = new Map<string, UnknownSharedReport>();
  const judgeShared = (): void => {
    if (unread.size < instances.length) return;
    const reports = [...unread.values()];
    const [first, ...others] = reports;
    const names = first.names.filter(variable =>
      others.every(report => report.names.includes(variable))
    );
    if (names.length === 0) return;
    const message =
      'Unknown configuration: ' +
      names.map(variable => `environment variable ${variable}`).join(', ') +
      ' — no instance reads it';
    if (!reports.some(report => report.strict) || ending) {
      log(message);
      return;
    }
    log(`${message}; --strict-options: stopping every instance`);
    ending = { code: 1 };
    stopAll('SIGTERM');
  };

  const stopAll = (signal: StopSignal): void => {
    for (const [name, entry] of running) {
      entry.child.kill(signal);
      const grace = entry.instance.shutdownTimeout + KILL_GRACE_MS;
      entry.timer = setTimeout(() => {
        log(`instance ${name} did not stop in ${grace} ms: killed`);
        entry.child.kill('SIGKILL');
      }, grace);
    }
  };

  for (const instance of instances) {
    const child = spawn(options.command, options.args, {
      env: {
        ...instance.env,
        [INSTANCE_MARKER]: instance.name,
        [SHARED_MARKER]: instance.shared.join(','),
      },
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      detached: true,
    });
    running.set(instance.name, { child, instance });
    child.on('message', (message: unknown) => {
      const report = message as Partial<UnknownSharedReport> | null;
      if (
        report?.type !== UNKNOWN_SHARED ||
        !Array.isArray(report.names) ||
        unread.has(instance.name)
      )
        return;
      unread.set(instance.name, {
        type: report.type,
        names: report.names.filter(
          (variable): variable is string => typeof variable === 'string'
        ),
        strict: report.strict === true,
      });
      judgeShared();
    });
    let gone = false;
    const left = (what: string, code: number): void => {
      if (gone) return;
      gone = true;
      clearTimeout(running.get(instance.name)?.timer);
      running.delete(instance.name);
      if (ending) log(`instance ${instance.name} ${what}`);
      else {
        log(`instance ${instance.name} ${what}: stopping the others`);
        ending = { code: code === 0 ? 1 : code };
        stopAll('SIGTERM');
      }
      if (running.size === 0) settle(ending);
    };
    child.once('spawn', () =>
      log(
        `instance ${instance.name} started, pid ${child.pid}, port ${instance.port}`
      )
    );
    child.once('error', err => left(`could not run: ${err.message}`, 1));
    child.once('exit', (code, signal) =>
      code !== null
        ? left(`exited with ${code}`, code)
        : left(`ended by ${signal}`, exitCodeOf(signal ?? 'SIGKILL'))
    );
  }

  return {
    done,
    kill,
    stop(signal: StopSignal): void {
      const now = Date.now();
      if (firstSignal !== undefined) {
        if (signal === firstSignal.signal && now - firstSignal.at < REPEAT_MS)
          return;
        log(`${signal} again: killing every instance`);
        kill();
        return;
      }
      firstSignal = { signal, at: now };
      if (ending) return;
      ending = { signal };
      log(`${signal}: stopping every instance`);
      stopAll(signal === 'SIGHUP' ? 'SIGTERM' : signal);
    },
  };
}

/**
 * Run the instances as the process's whole job: refuse a configuration that
 * cannot run, relay SIGTERM, SIGINT and SIGHUP, and end the way a single server
 * would — by the signal it got, or with the code of the instance that left.
 *
 * @param options the launcher's environment and arguments, and the command
 *        starting one server
 */
export async function runLauncher(options: {
  env: Environment;
  argv: string[];
  command: string;
  args: string[];
}): Promise<void> {
  let instances: Instance[];
  try {
    instances = planInstances(options.env, options.argv);
  } catch (err) {
    say((err as Error).message);
    process.exit(1);
  }
  const launch = launchInstances(instances, options);
  const onSignal = (signal: StopSignal): void => launch.stop(signal);
  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
  process.on('exit', () => launch.kill());

  const end = await launch.done;
  for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
  if ('code' in end) process.exit(end.code);
  process.kill(process.pid, end.signal);
  // Reached only where the default action does not apply, as for PID 1
  process.exit(exitCodeOf(end.signal));
}

/**
 * In an instance the launcher started, stop when the launcher is gone: its
 * IPC channel closes however it ends, SIGKILL included, and the process
 * then gets SIGTERM rather than keep its port — at once when the channel
 * closed before this call. Called first thing, so that a launcher gone while
 * the server starts ends it too. Elsewhere, nothing.
 */
export function followLauncher(): void {
  const name = process.env[INSTANCE_MARKER];
  if (!name) return;
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    say(`instance ${name}: the launcher is gone`);
    process.kill(process.pid, 'SIGTERM');
  };
  // Listening first, then looking: a disconnect in between is not missed
  process.once('disconnect', stop);
  process.channel?.unref();
  if (!process.connected || !process.channel) stop();
}

/**
 * In an instance the launcher started, hand it the common variables among
 * `unknown`: another instance may read one, so only the launcher, hearing
 * from every instance, can tell one nothing reads. The instance's own
 * variables, `DM_INSTANCE_<NAME>_*`, stay its own to report. Elsewhere, or
 * without a channel to the launcher, nothing is handed over.
 *
 * Called once per instance, even with nothing unknown: the launcher judges
 * when every instance has answered.
 *
 * @param unknown the `DM_*` variables no option of this server reads
 * @param strict whether this server runs with `--strict-options`
 * @param env this process's environment
 * @param send the channel to the launcher
 * @returns the variables this server reports itself
 */
export function shareUnknownVariables(
  unknown: string[],
  strict: boolean,
  env: Environment = process.env,
  send: ((message: UnknownSharedReport) => unknown) | undefined = process.send
    ? (message: UnknownSharedReport): unknown => process.send?.(message)
    : undefined
): string[] {
  if (!env[INSTANCE_MARKER] || env[SHARED_MARKER] === undefined || !send)
    return unknown;
  const shared = new Set(env[SHARED_MARKER].split(',').filter(Boolean));
  send({
    type: UNKNOWN_SHARED,
    names: unknown.filter(variable => shared.has(variable)),
    strict,
  });
  return unknown.filter(variable => !shared.has(variable));
}
