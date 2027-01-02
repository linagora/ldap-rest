/**
 * @module lib/computedReferences
 *
 * The references a plugin keeps by itself (`DmPlugin.computesReference`): the
 * `member` of a rule group. Nobody else writes them.
 */
import type DmPlugin from '../abstract/plugin.js';

/**
 * Whether a loaded plugin computes a reference itself.
 *
 * @param plugins the loaded plugins
 * @param holder entry holding the reference
 * @param attribute attribute holding it
 */
export async function isComputedReference(
  plugins: Record<string, DmPlugin>,
  holder: string,
  attribute: string
): Promise<boolean> {
  for (const plugin of Object.values(plugins))
    if (await plugin.computesReference?.(holder, attribute)) return true;
  return false;
}
