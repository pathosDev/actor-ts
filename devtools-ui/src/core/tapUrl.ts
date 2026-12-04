/**
 * WebSocket URL of the tap, resolved against the document's base.
 *
 * Relative, never rooted at the host: the same bundle is served at the root by
 * `DevTools.attach` and under a prefix by `DevTools.mount('/devtools')`, and the
 * tap sits beside the shell in both — `/api/ws` and `/devtools/api/ws`.  The
 * assets already resolve that way through `<base href="./">`; the socket was
 * the one address built from `location.host` alone, so under a prefix it went
 * to the host's root and found nothing there.
 *
 * The base is the mount's directory whatever the page shows, because the UI is
 * a hash router: a panel is `#/…` on the shell, never a path of its own, and a
 * fragment or query on the document URL does not survive relative resolution.
 *
 * Kept free of Angular and of `window` so `bun test` can pin it directly; the
 * caller hands in `document.baseURI`.
 */
export function tapUrl(base: string): string {
  const url = new URL('api/ws', base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}
