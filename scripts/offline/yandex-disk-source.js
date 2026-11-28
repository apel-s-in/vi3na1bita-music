import { P2P_CONFIG } from './p2p-config.js';
const links = new Map();
export const abortError = () => new DOMException('Aborted', 'AbortError');
export const assertLive = signal => { if (signal?.aborted) throw abortError(); };
export const diskPath = track => {
  const album = String(track?.sourceAlbum || '');
  const rel = String(track?.rel_audio_low || '');
  if (!/^[a-zA-Z0-9_-]+$/.test(album) || !rel || rel.startsWith('/') || rel.split('/').some(p => p === '..' || p === '.') || /[?#\\]/.test(rel)) throw new Error('invalid_disk_path');
  return `/albums/${album}/${rel}`;
};
export async function downloadLink(path, { signal, refresh = false } = {}) {
  assertLive(signal);
  const cached = links.get(path);
  if (!refresh && cached?.until > Date.now()) return cached.href;
  const url = new URL(P2P_CONFIG.api);
  url.searchParams.set('public_key', P2P_CONFIG.publicKey);
  url.searchParams.set('path', path);
  const response = await fetch(url, { signal, credentials: 'omit', cache: 'no-store' });
  if (!response.ok) throw new Error(`disk_api_${response.status}`);
  const { href } = await response.json();
  const parsed = new URL(href);
  if (parsed.protocol !== 'https:' || !/(^|\.)(yandex\.ru|yandex\.net)$/.test(parsed.hostname)) throw new Error('invalid_disk_download_url');
  links.set(path, { href, until: Date.now() + 120000 });
  return href;
}
export async function fetchDiskBlob(path, { signal, maxBytes = P2P_CONFIG.maxFileBytes } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const href = await downloadLink(path, { signal, refresh: attempt > 0 });
    const response = await fetch(href, { signal, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', headers: { Range: 'bytes=0-' } });
    if ([401, 403, 404, 410].includes(response.status) && !attempt) { await response.body?.cancel(); continue; }
    if (!response.ok) throw new Error(`disk_http_${response.status}`);
    if (Number(response.headers.get('content-length')) > maxBytes) { await response.body?.cancel(); throw new Error('audio_too_large'); }
    const reader = response.body.getReader(), chunks = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) throw new Error('audio_too_large');
        chunks.push(value);
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    return new Blob(chunks, { type: 'audio/mpeg' });
  }
  throw new Error('disk_link_expired');
}
export async function bounded(signal, ms, fn) {
  assertLive(signal);
  const controller = new AbortController(), abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, ms);
  try { return await fn(controller.signal); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}
