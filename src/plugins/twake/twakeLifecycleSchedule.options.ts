/**
 * Options of the scheduled lifecycle task. See
 * `docs/usage/plugins/twake/lifecycle-schedule.md`.
 */
import type { Config } from '../../config/args.js';
import {
  defineOptions,
  opt,
  readOptions,
  type OptionsOf,
} from '../../config/options.js';

export const twakeLifecycleScheduleOptions = defineOptions({
  twake_lifecycle_schedule_enabled: opt.boolean({
    env: 'DM_TWAKE_LIFECYCLE_SCHEDULE_ENABLED',
    default: false,
  }),
  twake_lifecycle_schedule_interval: opt.number({
    env: 'DM_TWAKE_LIFECYCLE_SCHEDULE_INTERVAL',
    default: 3600,
    min: 60,
  }),
  twake_lifecycle_reminder_days: opt.array({
    env: 'DM_TWAKE_LIFECYCLE_REMINDER_DAYS',
    default: [],
    kind: 'identifiers',
  }),
});

export type TwakeLifecycleScheduleOptions = OptionsOf<
  typeof twakeLifecycleScheduleOptions
>;

export function twakeLifecycleScheduleOptionsOf(
  config: Config
): TwakeLifecycleScheduleOptions {
  return readOptions(twakeLifecycleScheduleOptions, config);
}
