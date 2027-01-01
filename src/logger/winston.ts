import { inspect } from 'util';

import winston from 'winston';

import { Config } from '../bin/index.js';
import { currentLogContext } from '../lib/requestContext.js';

// Define custom log levels with notice between info and warn (like syslog)
const customLevels = {
  levels: {
    error: 0,
    warn: 1,
    notice: 2,
    info: 3,
    debug: 4,
  },
  colors: {
    error: 'red',
    warn: 'yellow',
    notice: 'cyan',
    info: 'green',
    debug: 'blue',
  },
};

// Add notice method to winston.Logger type
declare module 'winston' {
  interface Logger {
    notice: winston.LeveledLogMethod;
  }
}

const LOGGERS = ['console', 'file'] as const;

/**
 * The request a line is written for, and the plugin's hook writing it. A
 * line naming another plugin is that plugin's: it gets no `op`.
 */
const withContext = winston.format(info => {
  const context = currentLogContext();
  if (!context) return info;
  if (context.requestId) info.requestId = context.requestId;
  if (
    context.plugin &&
    (info.plugin === undefined || info.plugin === context.plugin)
  ) {
    info.plugin = context.plugin;
    info.op ??= context.op;
  }
  return info;
});

/**
 * A line of the log file stays one line, whatever a request put in it: CR,
 * LF and the other control characters (tab aside) are written escaped.
 */
const neutralize = (line: string): string =>
  line.replace(
    // eslint-disable-next-line no-control-regex
    /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]/g,
    c => {
      if (c === '\n') return '\\n';
      if (c === '\r') return '\\r';
      return `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
  );

/**
 * @throws when `--logger` names no known logger, or `--logger file` has no
 * file: never a file nobody asked for
 */
export const buildLogger = (config: Config): winston.Logger => {
  // parseConfig keeps an empty DM_LOGGER as '': it means the default
  const logger = config.logger || 'console';
  if (!(LOGGERS as readonly string[]).includes(logger))
    throw new Error(
      `Unknown logger "${String(logger)}": --logger takes ${LOGGERS.join(' or ')}`
    );
  if (logger === 'file' && !config.log_file)
    throw new Error(
      '--logger file needs a file: set --log-file (or DM_LOG_FILE)'
    );
  return winston.createLogger({
    levels: customLevels.levels,
    level: config.log_level,
    format: winston.format.combine(
      winston.format.timestamp(),
      withContext(),
      winston.format.printf(
        ({ timestamp, level, message, requestId, plugin, op, error }) => {
          const request =
            typeof requestId === 'string' ? ` [${requestId}]` : '';
          const where =
            typeof plugin === 'string'
              ? ` [${plugin}${typeof op === 'string' ? ` ${op}` : ''}]`
              : '';
          // inspect never throws, where JSON.stringify does on a cycle: a
          // log line must not
          const reason =
            error === undefined
              ? ''
              : ` (${typeof error === 'string' ? error : error instanceof Error ? String(error) : inspect(error, { breakLength: Infinity })})`;
          return neutralize(
            // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
            `${timestamp} [${level}]${request}${where}: ${message}${reason}`
          );
        }
      )
    ),
    transports: [
      logger === 'console'
        ? new winston.transports.Console({
            stderrLevels: ['error', 'warn'],
            format: winston.format.json(),
          })
        : new winston.transports.File({ filename: config.log_file }),
    ],
  });
};
