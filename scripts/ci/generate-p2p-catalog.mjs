import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const publicKey = 'https://disk.yandex.ru/d/CMICLN7Um7QnKw';
const api = 'https://cloud-api.yandex.net/v1/disk/public/resources';
const pieceLength = 262144, maxBytes = 40 * 1048576;
const trackers = ['wss://tracker.openwebtorrent.com', 'wss://tracker.webtorrent.dev'];
const sha1 = bytes => createHash('sha1').update(bytes).digest('hex');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function bencode(value) {
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`), value]);
  if (typeof value === 'string') return bencode(Buffer.from(value));
  if (typeof value === 'number') return Buffer.from(`i${value}e`);
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')]);
  return Buffer.concat([Buffer.from('d'), ...Object.keys(value).sort().flatMap(key => [bencode(key), bencode(value[key])]), Buffer.from('e')]);
}
export function describe(uid, path, bytes) {
  if (!bytes.length || bytes.length > maxBytes) throw new Error(`invalid_audio_size: ${uid}`);
  const pieces = [];
  for (let offset = 0; offset < bytes.length; offset += pieceLength) pieces.push(sha1(bytes.subarray(offset, offset + pieceLength)));
  const name = `${encodeURIComponent(uid)}.mp3`;
  const info = { length: bytes.length, name, 'piece length': pieceLength, pieces: Buffer.from(pieces.join(''), 'hex') };
  const infoHash = sha1(bencode(info));
  const torrent = bencode({ announce: trackers[0], 'announce-list': trackers.map(t => [t]), info });
  return { uid, path, size: bytes.length, pieceLength, pieces, infoHash, sha256: sha256(bytes), torrent: torrent.toString('base64') };
}
async function get(url) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(90000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response;
    } catch (error) { last = error; if (attempt < 2) await new Promise(r => setTimeout(r, 1000 * (attempt + 1))); }
  }
  throw last;
}
async function link(path) {
  const url = new URL(`${api}/download`);
  url.searchParams.set('public_key', publicKey); url.searchParams.set('path', path);
  const { href } = await (await get(url)).json();
  if (!href || !href.startsWith('https://')) throw new Error('invalid_download_link');
  return href;
}
async function readDisk(path) { return Buffer.from(await (await get(await link(path))).arrayBuffer()); }
async function metadata(path) {
  const url = new URL(api); url.searchParams.set('public_key', publicKey); url.searchParams.set('path', path);
  return (await get(url)).json();
}
export async function generate() {
  const index = JSON.parse(await readFile(resolve(root, 'albums.json'), 'utf8'));
  const albums = Array.isArray(index) ? index : index.albums;
  if (!Array.isArray(albums)) throw new Error('invalid_albums_index');
  let previous = { tracks: {} };
  try { previous = JSON.parse(await readFile(resolve(root, 'data/p2p/catalog-v1.json'), 'utf8')); } catch {}
  const output = resolve(root, 'data/p2p'), tracks = {};
  await mkdir(resolve(output, 'torrents'), { recursive: true });
  for (const album of albums.filter(a => a.key && !a.key.startsWith('__') && a.key !== 'gallery')) {
    const configPath = `/albums/${album.key}/config.json`;
    let config;
    try { config = JSON.parse(await readFile(resolve(root, configPath.slice(1)), 'utf8')); }
    catch { config = JSON.parse((await readDisk(configPath)).toString('utf8')); }
    for (const item of config.tracks || []) {
      const uid = String(item.uid || '').trim(), rel = String(item.audio_low || '');
      if (!uid || !rel || rel.startsWith('/') || rel.split('/').some(p => p === '..') || /[?#\\]/.test(rel)) throw new Error(`invalid_track: ${album.key}`);
      if (tracks[uid]) throw new Error(`duplicate_uid: ${uid}`);
      const path = `/albums/${album.key}/${rel}`;
      const meta = await metadata(path), old = previous.tracks?.[uid];
      if (!(meta.size > 0 && meta.size <= maxBytes) || !meta.sha256) throw new Error(`invalid_disk_metadata: ${uid}`);
      let track;
      if (old?.path === path && old.sha256 === meta.sha256 && old.size === meta.size && old.pieceLength === pieceLength && old.torrent) track = old;
      else {
        const bytes = await readDisk(path);
        if (sha256(bytes) !== meta.sha256) throw new Error(`disk_sha256_mismatch: ${uid}`);
        track = describe(uid, path, bytes);
      }
      tracks[uid] = track;
      await writeFile(resolve(output, 'torrents', `${track.infoHash}.torrent`), Buffer.from(track.torrent, 'base64'));
      console.log(`${uid}: ${track.infoHash}${track === old ? ' unchanged' : ''}`);
    }
  }
  if (!Object.keys(tracks).length) throw new Error('empty_catalog');
  const sorted = Object.fromEntries(Object.entries(tracks).sort(([a], [b]) => a.localeCompare(b, 'en')));
  await writeFile(resolve(output, 'catalog-v1.json'), JSON.stringify({ version: 1, publicKey, tracks: sorted }, null, 2) + '\n');
  console.log(`Generated ${Object.keys(tracks).length} single-file torrents`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await generate();
