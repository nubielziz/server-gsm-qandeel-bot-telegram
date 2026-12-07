// Links to the shop. A path that came from the backend (a notice's link, a service's page, a legal page) is put behind a button
// only when it is a plain path of the shop; anything else gets no button.

/** A path that is safe behind a button: it starts with one `/` and holds plain URL characters only. */
const SITE_PATH = /^\/(?!\/)[A-Za-z0-9\-._~/?=&%#]*$/;

/** The shop's pages live under its one language folder; the backend writes its paths without it. */
const LANGUAGE_PREFIX = '/en';

/**
 * Makes the address of a page of the shop.
 *
 * @param shopOrigin the origin of the shop (from the configuration)
 * @param path a path of the shop, with or without the language folder
 * @returns the address, or `undefined` when `path` is not a plain path (another site, a scheme, a space…)
 */
export function shopUrl(shopOrigin: string, path: string | null | undefined): string | undefined {
  if (path === null || path === undefined || !SITE_PATH.test(path)) return undefined;
  const inFolder = path === LANGUAGE_PREFIX || path.startsWith(`${LANGUAGE_PREFIX}/`);
  return `${shopOrigin}${inFolder ? path : `${LANGUAGE_PREFIX}${path === '/' ? '' : path}`}`;
}
