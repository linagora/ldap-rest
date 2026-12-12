/**
 * Options of the rule-based groups plugin. See
 * `docs/usage/plugins/ldap/rule-groups.md`.
 */
import type { Config } from '../../config/args.js';
import {
  defineOptions,
  opt,
  readOptions,
  type OptionsOf,
} from '../../config/options.js';

export const ruleGroupsOptions = defineOptions({
  rule_group_attribute: opt.string({
    env: 'DM_RULE_GROUP_ATTRIBUTE',
    default: '',
  }),
  rule_group_accounts: opt.string({
    env: 'DM_RULE_GROUP_ACCOUNTS',
    default: '',
  }),
  rule_group_recompute_interval: opt.number({
    env: 'DM_RULE_GROUP_RECOMPUTE_INTERVAL',
    default: 86400,
    min: 0,
  }),
});

export type RuleGroupsOptions = OptionsOf<typeof ruleGroupsOptions>;

export function ruleGroupsOptionsOf(config: Config): RuleGroupsOptions {
  return readOptions(ruleGroupsOptions, config);
}
