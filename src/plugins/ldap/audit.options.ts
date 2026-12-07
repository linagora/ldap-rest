/**
 * Options of the audit history plugin. See
 * `docs/usage/plugins/ldap/audit.md`.
 */
import type { Config } from '../../config/args.js';
import {
  defineOptions,
  opt,
  readOptions,
  type OptionsOf,
} from '../../config/options.js';

export const auditOptions = defineOptions({
  audit_enabled: opt.boolean({
    env: 'DM_AUDIT_ENABLED',
    default: false,
  }),
  audit_postgres_url: opt.string({
    env: 'DM_AUDIT_POSTGRES_URL',
    default: '',
  }),
  audit_table: opt.string({
    env: 'DM_AUDIT_TABLE',
    default: 'audit_history',
  }),
  audit_retention_days: opt.number({
    env: 'DM_AUDIT_RETENTION_DAYS',
    default: 365,
    min: 1,
  }),
});

export type AuditOptions = OptionsOf<typeof auditOptions>;

export function auditOptionsOf(config: Config): AuditOptions {
  return readOptions(auditOptions, config);
}
