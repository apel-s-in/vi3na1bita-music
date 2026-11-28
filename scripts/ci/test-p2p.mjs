import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { describe } from './generate-p2p-catalog.mjs';
import { eligible, limits, networkReason, DEFAULT_SETTINGS } from '../offline/p2p-config.js';
import { verifyBlob, pieceStore } from '../offline/p2p-catalog.js';
import { fetchDiskBlob, downloadLink, bounded } from '../offline/yandex-disk-source.js';
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Desktop', onLine: true, connection: { type: 'wifi' } }, configurable: true });
globalThis.window = { NetPolicy: { isNetworkAllowed: () => true } };
globalThis.document = { hidden: false };
if (!globalThis.crypto) globalThis.crypto = webcrypto;
const bytes = Buffer.alloc(700000, 19);
const track = describe('TEST-01', '/albums/test/audio_low/01.mp3', bytes);
test('torrent identity is deterministic; changes to bytes change infoHash', () => {
  assert.deepEqual(describe(track.uid, track.path, bytes), track);
  const changed = Buffer.from(bytes); changed[0]++;
  assert.notEqual(describe(track.uid, track.path, changed).infoHash, track.infoHash);
});
test('all pieces verified, corrupted content and truncation rejected', async () => {
  await verifyBlob(new Blob([bytes]), track);
  const changed = Buffer.from(bytes); changed[300000]++;
  await assert.rejects(verifyBlob(new Blob([changed]), track), /piece_mismatch/);
  await assert.rejects(verifyBlob(new Blob([bytes.subarray(1)]), track), /size_mismatch/);
});
test('cloud eligibility does not extend expiration; mobile and desktop limits', () => {
  const expired = { type: 'cloud', cloudExpiresAt: Date.now() - 1 };
  assert.equal(eligible(expired), false);
  assert.equal(eligible({ type: 'pinned' }), true);
  assert.equal(limits(false).downloads, 3);
  navigator.userAgent = 'iPhone'; assert.equal(limits(false).downloads, 1); assert.equal(limits(false).seeds, 1);
  navigator.userAgent = 'Desktop'; assert.equal(expired.cloudExpiresAt < Date.now(), true);
});
test('unknown networks and hidden pages are paused unless explicitly allowed', () => {
  const settings = { ...DEFAULT_SETTINGS, enabled: true };
  assert.equal(networkReason(settings), '');
  navigator.connection.type = undefined;
  assert.match(networkReason(settings), /неизвестен/);
  assert.equal(networkReason({ ...settings, unknownNetwork: true }), '');
  navigator.connection.type = 'cellular'; assert.match(networkReason(settings), /Мобильная/);
  document.hidden = true; assert.match(networkReason(settings), /скрыто/);
  document.hidden = false; navigator.connection.type = 'wifi';
});
test('piece store supports ranged reads and releases temporary bytes', async () => {
  const Store = pieceStore(track), store = new Store(track.pieceLength);
  for (let index = 0; index < track.pieces.length; index++) await new Promise((resolve, reject) => store.put(index, bytes.subarray(index * track.pieceLength, (index + 1) * track.pieceLength), error => error ? reject(error) : resolve()));
  assert.equal(store.toBlob().size, bytes.length);
  const chunk = await new Promise((resolve, reject) => store.get(1, { offset: 10, length: 40 }, (error, value) => error ? reject(error) : resolve(value)));
  assert.deepEqual(Buffer.from(chunk), bytes.subarray(track.pieceLength + 10, track.pieceLength + 50));
  store.close(); assert.equal(store.chunks.size, 0);
  const SeedStore = pieceStore(track, new Blob([bytes])), seed = new SeedStore(track.pieceLength);
  const last = await new Promise((resolve, reject) => seed.get(2, (error, value) => error ? reject(error) : resolve(value)));
  assert.equal(last.length, bytes.length - 2 * track.pieceLength); seed.destroy();
});
test('Disk expired link is refreshed once and oversized body is rejected', async () => {
  const original = globalThis.fetch; let apiCalls = 0, fileCalls = 0;
  globalThis.fetch = async url => {
    if (String(url).includes('cloud-api.')) { apiCalls++; return Response.json({ href: `https://downloader.disk.yandex.ru/test/${apiCalls}` }); }
    fileCalls++;
    return fileCalls === 1 ? new Response('', { status: 403 }) : new Response(bytes);
  };
  try {
    assert.equal((await fetchDiskBlob('/test-refresh', { maxBytes: bytes.length })).size, bytes.length);
    assert.equal(apiCalls, 2);
    await assert.rejects(fetchDiskBlob('/test-oversize', { maxBytes: 10 }), /audio_too_large/);
    const c = new AbortController(); c.abort();
    await assert.rejects(downloadLink('/test-abort', { signal: c.signal }), { name: 'AbortError' });
  } finally { globalThis.fetch = original; }
});

test('shipped catalog contains reproducible single-file torrent descriptions', async () => {
  const { readFile } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const { bencode } = await import('./generate-p2p-catalog.mjs');
  const data = JSON.parse(await readFile(new URL('../../data/p2p/catalog-v1.json', import.meta.url)));
  assert.ok(Object.keys(data.tracks).length > 0);
  for (const [uid, track] of Object.entries(data.tracks)) {
    const info = {length:track.size,name:`${encodeURIComponent(uid)}.mp3`,'piece length':track.pieceLength,pieces:Buffer.from(track.pieces.join(''),'hex')};
    assert.equal(createHash('sha1').update(bencode(info)).digest('hex'),track.infoHash);
    const stored=await readFile(new URL(`../../data/p2p/torrents/${track.infoHash}.torrent`,import.meta.url));
    assert.deepEqual(stored,Buffer.from(track.torrent,'base64'));
  }
});
