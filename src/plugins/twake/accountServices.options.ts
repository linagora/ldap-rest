/**
 * Account services options, see `docs/plugin-development/options.md`.
 */
import { defineOptions, opt, type OptionsOf } from '../../config/options.js';

export const accountServicesOptions = defineOptions({
  twake_account_services_timeout: opt.number({
    env: 'DM_TWAKE_ACCOUNT_SERVICES_TIMEOUT',
    default: 5000,
    min: 1,
  }),
});

export type AccountServicesOptions = OptionsOf<typeof accountServicesOptions>;
