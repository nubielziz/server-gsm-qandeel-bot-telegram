// Links to the staff console. A path that came from the backend (the link of a notice) is turned into a link only when it
// is a plain path of the console and the console's origin is configured; anything else gets no link.

/** A path that is safe behind a link: it starts with one `/` and holds plain URL characters only. */
const SITE_PATH = /^\/(?!\/)[A-Za-z0-9\-._~/?=&%#]*$/;

/**
 * Makes the address of a page of the console.
 *
 * @param consoleOrigin the origin of the console (from the configuration), or nothing when none is configured
 * @param path a path of the console, as the backend wrote it
 * @returns the address, or `undefined` when there is no origin or `path` is not a plain path (another site, a scheme, a
 *   space, a backslash…)
 */
export function consoleUrl(consoleOrigin: string | undefined, path: string | null | undefined): string | undefined {
  if (consoleOrigin === undefined || path === null || path === undefined || !SITE_PATH.test(path)) return undefined;
  return `${consoleOrigin}${path}`;
}
