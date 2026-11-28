# Vendored WebTorrent

Version: 3.0.21, npm package `webtorrent@3.0.21`.
Source: https://registry.npmjs.org/webtorrent/-/webtorrent-3.0.21.tgz
Upstream license is included as webtorrent-LICENSE.txt.

The browser ESM bundle is stored locally and imported only when the experimental
recovery function needs a torrent client. No runtime CDN dependency is required.

Three narrowly scoped local changes to the WebConn implementation:

1. Webseed fetches send only the Range header. The upstream explicit Cache-Control
   and User-Agent headers were removed to avoid unnecessary cross-origin preflight
   (the fetch cache option remains no-store).
2. Each WebConn owns an AbortController for HTTP fetches. Destroying the wire aborts
   its fetches immediately, including response body reads. Recovery's outer timeout
   bounds the transfer and destroys the wire on cancellation.

The upstream sourceMappingURL comment is removed; no source map is shipped.
Reapply these changes and rerun browser checks before updating the dependency.

3. Webseed requests use referrerPolicy=no-referrer. Disk downloader rejects hotlink requests with a Referer for tested origins.
