/**
 * @module lib/authz/transit
 *
 * The addressee and the note a hand-over gives an entry in transit, as the
 * routes moving an entry write them. The authorization plugins judging by
 * attachment check and keep them: see
 * docs/usage/plugins/auth/authz-linid1.md#handing-an-entry-over-to-an-organization
 * @group Libraries
 */
import type DmPlugin from '../../abstract/plugin.js';
import type { Config } from '../../config/args.js';
import { BadRequestError } from '../errors.js';
import type { AttributesList } from '../ldapActions.js';

/** The longest note a hand-over carries, in characters. */
export const TRANSIT_NOTE_MAX_LENGTH = 500;

/** The attributes an entry in transit keeps its addressee and note in. */
export interface TransitAddressAttributes {
  target: string;
  note: string;
}

/** What a request moving an entry may add to address its hand-over. */
export interface TransitAddressRequest {
  transitTarget?: string;
  transitNote?: string;
}

/**
 * `--authz-transit-target-attribute` and `--authz-transit-note-attribute`,
 * when both are set.
 */
export function transitAddressAttributes(
  config: Config
): TransitAddressAttributes | undefined {
  const target = String(config.authz_transit_target_attribute ?? '').trim();
  const note = String(config.authz_transit_note_attribute ?? '').trim();
  return target && note ? { target, note } : undefined;
}

/**
 * `--authz-transit-target-base`: where any sender searches the organization
 * they address a hand-over to. Nothing unless the addressee is kept
 * ({@link transitAddressAttributes}).
 */
export function transitTargetBases(config: Config): string[] {
  if (!transitAddressAttributes(config)) return [];
  return (config.authz_transit_target_base ?? [])
    .map(base => String(base).trim())
    .filter(Boolean);
}

/** An authorization plugin that keeps addressed hand-overs. */
interface AddressingJudge {
  transitAddress(): TransitAddressAttributes | undefined;
}

/**
 * The attributes the loaded authorization plugins keep a hand-over's
 * address in, when one of them keeps it: what the move routes write and
 * what `GET /authz/scope` reports.
 *
 * Only such a plugin may have them written: it is the one that checks the
 * addressee is an organization, that the entry ends in transit, and that
 * only the addressee claims it.
 *
 * @param plugins the loaded plugins
 * @throws Error when two plugins keep it in different attributes: which
 *   one is written would depend on load order
 */
export function keptTransitAddress(
  plugins: Record<string, DmPlugin>
): TransitAddressAttributes | undefined {
  let kept: TransitAddressAttributes | undefined;
  let keeper = '';
  for (const plugin of Object.values(plugins)) {
    if (!plugin.roles?.includes('authz')) continue;
    const judge = plugin as unknown as Partial<AddressingJudge>;
    const attributes = judge.transitAddress?.();
    if (!attributes) continue;
    if (!kept) {
      [kept, keeper] = [attributes, plugin.name];
      continue;
    }
    const same = (a: string, b: string): boolean =>
      a.toLowerCase() === b.toLowerCase();
    if (
      !same(kept.target, attributes.target) ||
      !same(kept.note, attributes.note)
    )
      throw new Error(
        `${keeper} and ${plugin.name} keep a hand-over's addressee and note ` +
          `in different attributes (${kept.target}, ${kept.note} against ` +
          `${attributes.target}, ${attributes.note})`
      );
  }
  return kept;
}

/**
 * The attributes a move adds to address its hand-over: none when the
 * request names neither an addressee nor a note. Without a plugin keeping
 * them ({@link keptTransitAddress}), the request is refused rather than
 * written unchecked.
 *
 * @param plugins the loaded plugins
 * @param request the request's fields
 * @returns the values to replace, by attribute
 * @throws BadRequestError when no plugin keeps addressed hand-overs
 */
export function transitAddressChanges(
  plugins: Record<string, DmPlugin>,
  request: TransitAddressRequest
): AttributesList | undefined {
  const target = request.transitTarget ?? '';
  const note = request.transitNote ?? '';
  if (target === '' && note === '') return undefined;
  const attributes = keptTransitAddress(plugins);
  if (!attributes)
    throw new BadRequestError(
      'transitTarget and transitNote need --authz-transit-target-attribute ' +
        'and --authz-transit-note-attribute, with a transit branch'
    );
  const changes: AttributesList = {};
  if (target !== '') changes[attributes.target] = target;
  if (note !== '') changes[attributes.note] = note;
  return changes;
}
