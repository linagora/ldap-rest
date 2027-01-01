/**
 * A path as express matches a route — any case, trailing slash or not —
 * with a leading slash.
 *
 * @param path a route or a request path
 * @returns the form two paths express takes for the same route share
 */
export function routeKey(path: string): string {
  const lower = path.toLowerCase();
  const slashed = lower.startsWith('/') ? lower : `/${lower}`;
  return slashed.length > 1 && slashed.endsWith('/')
    ? slashed.slice(0, -1)
    : slashed;
}
