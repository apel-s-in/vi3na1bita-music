/* Public data only: shared by the page and Service Worker. */
(function (root) {
  'use strict';
  const CLOUD = 'https://vi3na1bita.s3.cloud.ru/';
  const YANDEX = 'https://storage.yandexcloud.net/vi3na1bita/';
  const ORDER = ['jsdelivr', 'github', 'archive', 'cloudru', 'yandex'];
  const LABELS = { jsdelivr: 'CDN · jsDelivr', github: 'GitHub Pages', archive: 'Архив', cloudru: 'Cloud.ru', yandex: 'Яндекс', cache: 'Кэш устройства' };
  const KEY = 'data:sources:v1', CACHE = 'vi3-static-data-v2';
  const base = root.document?.baseURI || root.registration?.scope || root.location.href;
  const scope = new URL('./', base);
  const catalog = root.StaticMediaCatalog || [];
  const normalize = value => {
    const clean = list => [...new Set((Array.isArray(list) ? list : []).filter(id => ORDER.includes(id)))];
    const order = clean(value?.order);
    return { version: 1, mode: value?.mode === 'manual' ? 'manual' : 'auto', order: [...order, ...ORDER.filter(id => !order.includes(id))], enabled: Array.isArray(value?.enabled) ? clean(value.enabled) : [...ORDER] };
  };
  let workerPolicy = normalize(null);
  const getPolicy = () => {
    try { return normalize(JSON.parse(root.localStorage.getItem(KEY))); } catch { return workerPolicy; }
  };
  const getOrder = () => {
    const p = getPolicy();
    return p.mode === 'manual' ? p.order.filter(id => p.enabled.includes(id)) : [...ORDER];
  };
  const sync = () => root.navigator?.serviceWorker?.controller?.postMessage({ type: 'DATA_SOURCES_POLICY', policy: getPolicy() });
  const setPolicy = value => {
    const p = normalize(value);
    if (p.mode === 'manual' && !p.enabled.length) throw new Error('data_source_required');
    root.localStorage.setItem(KEY, JSON.stringify(p));
    sync();
    root.dispatchEvent(new CustomEvent('dataSources:changed', { detail: { policy: p } }));
    return p;
  };
  const assetPath = input => {
    try {
      const url = new URL(typeof input === 'string' ? input : input.url, base);
      let path = '';
      if (url.href.startsWith(CLOUD)) path = url.pathname.slice(1);
      else if (url.href.startsWith(YANDEX)) path = url.pathname.slice('/vi3na1bita/'.length);
      else if (url.origin === scope.origin && url.pathname.startsWith(scope.pathname)) path = url.pathname.slice(scope.pathname.length);
      else if (url.origin === 'https://vi3na1bita.website.yandexcloud.net') path = url.pathname.slice(1);
      else for (const a of catalog) {
        const cdn = `https://cdn.jsdelivr.net/gh/${a.jsdelivr_repo}@`;
        if (url.href.startsWith(cdn)) path = `albums/${a.key}/` + url.pathname.split('/').slice(4).join('/');
        else if (a.github_base && url.href.startsWith(a.github_base)) path = `albums/${a.key}/` + url.href.slice(a.github_base.length).split('?')[0];
        else if (a.archive_base && url.href.startsWith(a.archive_base)) {
          const file = url.pathname.split('/').pop();
          path = /^\d+-cover-/.test(file) ? `albums/gallery/${a.gallery_id}/${file}` : /\.json$/i.test(file) && file !== 'config.json' ? `albums/${a.key}/lyrics/${file}` : /\.txt$/i.test(file) ? `albums/${a.key}/lyrics/${file}` : `albums/${a.key}/${file}`;
        }
        if (path) {
          if (path.includes('/albums/gallery/')) path = path.slice(path.indexOf('albums/gallery/'));
          break;
        }
      }
      if (!/^(?:albums|img|icons)\//.test(path) || !/\.(?:json|txt|png|jpe?g|webp|avif|gif|svg|ico)$/i.test(path)) return null;
      url.searchParams.delete('__vi3_direct');
      return path + url.search;
    } catch { return null; }
  };
  const describe = input => {
    const path = assetPath(input);
    if (!path) return null;
    const bare = path.split('?')[0];
    const gallery = bare.match(/^albums\/gallery\/(\d+)\/(.+)$/);
    const album = gallery ? catalog.find(a => a.gallery_id === gallery[1]) : catalog.find(a => bare.startsWith(`albums/${a.key}/`));
    const relative = gallery ? bare : album ? bare.slice(`albums/${album.key}/`.length) : bare;
    return { path, bare, gallery: !!gallery, album, relative };
  };
  const candidateRecords = input => {
    const d = describe(input);
    if (!d) return [];
    const { album: a, relative, path } = d;
    const suffix = path.includes('?') ? '?' + path.split('?').slice(1).join('?') : '';
    const urls = { cloudru: CLOUD + path, yandex: YANDEX + path };
    if (a) {
      urls.jsdelivr = `https://cdn.jsdelivr.net/gh/${a.jsdelivr_repo}@${a.jsdelivr_commit}/${relative}${suffix}`;
      urls.github = a.github_base + relative + suffix;
      // Archive has flat files, but no gallery index or album config mirror.
      if (d.gallery && !relative.endsWith('index.json') || /\.(txt|json)$/i.test(relative) && !relative.endsWith('config.json') && !relative.endsWith('index.json')) urls.archive = a.archive_base + relative.split('/').pop() + suffix;
    }
    return getOrder().filter(id => urls[id]).map(provider => ({ provider, url: urls[provider] }));
  };
  const candidates = input => candidateRecords(input).map(item => item.url);
  // Canonical URLs are stable across preference changes and provider failover.
  const primary = input => assetPath(input) ? CLOUD + assetPath(input) : input;
  const cacheKey = input => new URL('__static_data__/' + assetPath(input), scope).href;
  let lastSource = null;
  const report = (provider, path) => {
    lastSource = { provider, path };
    if (root.document) root.dispatchEvent(new CustomEvent('dataSources:active', { detail: lastSource }));
    else root.clients?.matchAll().then(list => list.forEach(client => client.postMessage({ type: 'DATA_SOURCE_ACTIVE', ...lastSource })));
  };
  const fetchResponse = async (input, init = {}) => {
    const d = describe(input);
    if (!d) return root.fetch(input, init);
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    let cache;
    if (!d.gallery) {
      try {
        cache = await root.caches?.open(CACHE);
        const hit = await cache?.match(cacheKey(input));
        if (hit) { report('cache', d.path); return hit; }
      } catch {}
    }
    if (init.allowNetwork === false || !(root.NetPolicy?.isNetworkAllowed?.() ?? true)) throw new Error('network_not_allowed');
    let last = new Error('static_media_unavailable');
    for (const candidate of candidateRecords(input)) {
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const controller = new AbortController();
      const abort = () => controller.abort();
      init.signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, 8000);
      try {
        const url = new URL(candidate.url);
        if (root.document && root.navigator?.serviceWorker?.controller) url.searchParams.set('__vi3_direct', '1');
        const response = await root.fetch(url.href, { ...init, mode: 'cors', credentials: 'omit', signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const type = response.headers.get('content-type') || '';
        if (type.includes('text/html')) throw new Error('invalid_static_response');
        if (d.bare.endsWith('.json')) {
          const parsed = await response.clone().json();
          if (d.bare.endsWith('/config.json') && !Array.isArray(parsed?.tracks)) throw new Error('invalid_album_config');
          if (/\/lyrics\/[^/]+\.json$/i.test(d.bare) && !Array.isArray(parsed)) throw new Error('invalid_karaoke_json');
        }
        // Consume the body within the timeout and cancellation lifetime.
        const blob = await response.blob();
        if (!blob.size) throw new Error('empty_static_response');
        if (/\.(webp|png|jpe?g|avif|gif)$/i.test(d.bare) && !type.startsWith('image/')) throw new Error('invalid_image_response');
        const headers = new Headers(response.headers);
        headers.delete('content-encoding'); headers.delete('content-length');
        if (d.bare.endsWith('.svg')) headers.set('content-type', 'image/svg+xml');
        const result = new Response(blob, { status: 200, headers });
        try { await cache?.put(cacheKey(input), result.clone()); } catch {}
        report(candidate.provider, d.path);
        return result;
      } catch (error) {
        if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        last = error;
      } finally {
        clearTimeout(timer);
        init.signal?.removeEventListener('abort', abort);
      }
    }
    throw last;
  };
  const bindImage = image => image;
  root.StaticMedia = { CLOUD, YANDEX, ORDER, LABELS, assetPath, describe, candidateRecords, candidates, primary, fetchResponse, bindImage, getPolicy, getOrder, setPolicy, normalize, report, getLastSource: () => lastSource, setWorkerPolicy: value => { workerPolicy = normalize(value); } };
  if (root.document) {
    root.navigator?.serviceWorker?.addEventListener('controllerchange', sync);
    root.navigator?.serviceWorker?.addEventListener('message', event => {
      if (event.data?.type === 'DATA_SOURCE_ACTIVE') report(event.data.provider, event.data.path);
    });
    sync();
    // First visit, before a worker controls images: resolve through the same chain.
    root.document.addEventListener('error', async event => {
      const image = event.target;
      if (image?.tagName !== 'IMG' || !assetPath(image.src) || image.dataset.staticResolving) return;
      const source = image.src;
      image.dataset.staticResolving = '1';
      try {
        const blob = await (await fetchResponse(source)).blob();
        if (image.src !== source || !image.isConnected) return;
        const objectUrl = URL.createObjectURL(blob);
        image.addEventListener('load', () => URL.revokeObjectURL(objectUrl), { once: true });
        image.src = objectUrl;
      } catch {} finally { delete image.dataset.staticResolving; }
    }, true);
  }
})(globalThis);
