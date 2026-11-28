# P2P offline recovery experiment

## Included
- P2P recovery integrated into the existing offline queue and IndexedDB audio cache.
- WebRTC peer transfer and Yandex Disk HTTP/web-seed sources. Yandex public link is embedded; no account OAuth token is used.
- GitHub Actions catalog/torrent generation and 87 per-track single-file torrents.
- OFFLINE modal controls for receive/share, Yandex/web seed, network permissions, turbo and full-library download.
- Local WebTorrent 3.0.21 browser bundle and upstream license.
- Tests, bounded local transfer journal in OFFLINE (last 60 events), source attribution for cache/playback selections, and browser results against the supplied public Yandex Disk folder.

## Install
Copy the archive contents over the application root, preserving its existing files. Review the included file list before deployment. Then run GitHub Actions workflow "Generate P2P catalog" and check its generated artifact. Deploy the app through the existing deployment workflow.

The generated catalog files are included for the experiment. Torrent announces are WebRTC-compatible WSS tracker endpoints. No conventional BitTorrent hybrid or server seed is configured.

## Browser test results
Chromium tests passed for the real Yandex Disk web seed, full HTTP retrieval from Yandex Disk, WebRTC transfer between two browser contexts, account policy restoration, atomic offline cache commit and expiry enforcement, UI rendering, network fallback, single-tab ownership, client teardown and console errors. Node tests cover deterministic torrent identity, piece hashes, limits, network policy and Yandex link refresh.

## Diagnostics
The OFFLINE transfer journal is local to this browser profile, keeps the latest 60 events, and can be cleared in the modal. It records selected playback sources, successful cache providers, transfer failures and signaling errors. It does not modify server-confirmed full-listen history; persisting source attribution there requires a backend contract change.

## Rollback
The companion rollback archive contains the original bytes for every pre-existing file modified by this experiment. Extract it over the same application root to restore those files. Remove only newly added paths listed in `ROLLBACK-NEW-FILES.txt` if the experiment should be fully removed. Generated `data/p2p` metadata/torrents are listed as additive; retain or remove as needed.

## Operational notes
- P2P is disabled by default. The app only performs P2P work after explicit enablement.
- It uses the exact existing public Disk folder and validates every recovered file against SHA-1 torrent piece hashes before commit.
- Direct HTTP downloads and WebTorrent web-seed requests set `referrerPolicy=no-referrer`; Chromium requires this for the tested Disk links.
- Browser lifetime and platform throttling apply. A closed tab does not seed.
- The P2P experiment will disclose the connected peers' network addresses as normal for direct WebRTC connectivity.
