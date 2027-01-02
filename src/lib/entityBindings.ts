/**
 * @module lib/entityBindings
 *
 * The entities the loaded schemas describe, and the DNs those schemas name.
 */
import type { Schema } from '../config/schema.js';
import type { DM } from '../bin/index.js';

import { normalizeDn } from './utils.js';

export interface EntityBinding {
  /** Branch the entries live in */
  base: string;
  /** True when entries sit anywhere under `base`, not only directly under it */
  subtree: boolean;
  schema: Schema;
  /** Name shown in error messages */
  label: string;
}

/**
 * Entities of the loaded plugins, rebuilt on each call: a plugin may be
 * registered after the one asking, and the list only collects references.
 *
 * @returns one binding per entity whose schema is loaded
 */
export function entityBindings(server: DM): EntityBinding[] {
  const out: EntityBinding[] = [];

  const flat = server.loadedPlugins['ldapFlatGeneric'] as
    | {
        instances?: { base: string; schema?: Schema; singularName: string }[];
      }
    | undefined;
  for (const instance of flat?.instances || []) {
    if (instance.schema)
      out.push({
        base: instance.base,
        subtree: false,
        schema: instance.schema,
        label: instance.singularName,
      });
  }

  const groups = server.loadedPlugins['ldapGroups'] as
    { base?: string; schema?: Schema } | undefined;
  if (groups?.base && groups.schema)
    out.push({
      base: groups.base,
      subtree: true,
      schema: groups.schema,
      label: 'group',
    });

  const organizations = server.loadedPlugins['ldapOrganizations'] as
    { schema?: Schema } | undefined;
  const top = server.config.ldap_top_organization;
  if (organizations?.schema && top)
    out.push({
      base: top,
      subtree: true,
      schema: organizations.schema,
      label: 'organization',
    });

  return out;
}

/**
 * Where a loaded schema names a DN, as a state or as a default (a fixed value
 * is a default too). `twakeGroups` has a schema of its own, read here only:
 * {@link entityBindings} is what enterpriseRules governs.
 *
 * @returns the first attribute naming it, or undefined
 */
export function schemaNaming(
  server: DM,
  dn: string
): { label: string; attribute: string } | undefined {
  const target = normalizeDn(dn);
  const isTarget = (value: unknown): boolean => {
    // `TRUE` or `required` are states too: only a DN can name an entry
    if (typeof value !== 'string' || !value.includes('=')) return false;
    try {
      return normalizeDn(value) === target;
    } catch {
      return false;
    }
  };
  const schemas: { schema: Schema; label: string }[] = entityBindings(server);
  const twake = server.loadedPlugins['twakeGroups'] as
    { schema?: Schema } | undefined;
  if (twake?.schema)
    schemas.push({ schema: twake.schema, label: 'Twake group' });
  for (const { schema, label } of schemas)
    for (const [attribute, attr] of Object.entries(schema.attributes))
      if (
        [...Object.values(attr.states ?? {}), attr.default]
          .flat()
          .some(isTarget)
      )
        return { label, attribute };
  return undefined;
}
