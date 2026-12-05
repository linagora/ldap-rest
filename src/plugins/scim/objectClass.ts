/**
 * @module plugins/scim/objectClass
 *
 * The object-class filter a single-resource SCIM route confines itself to.
 */

/**
 * An `(objectClass=…)` filter naming the class a `/Users` or `/Groups` route
 * acts on, so an entry of another kind that happens to share the DN or the id
 * attribute under the base is not reached through it.
 *
 * The class is the first configured object class that is not `top`, matched
 * case-insensitively as object class names are. The deployment's order
 * decides, and both resources read it the same way, so a list and a
 * single-resource read never confine themselves to different classes. `top`
 * alone, or an empty list, is a misconfiguration; the first entry is used so
 * the result is still a filter.
 *
 * @param objectClasses the resource's configured object classes
 * @returns an LDAP `(objectClass=…)` filter
 */
export function scimClassFilter(objectClasses: readonly string[]): string {
  const cls =
    objectClasses.find(c => c.toLowerCase() !== 'top') ??
    objectClasses[0] ??
    '';
  return `(objectClass=${cls})`;
}
