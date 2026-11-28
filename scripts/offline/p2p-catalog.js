import { P2P_CONFIG } from './p2p-config.js';
import { assertLive } from './yandex-disk-source.js';
let cached = null, until = 0;
export const bytesFromBase64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
export const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
export async function catalog(signal) {
  assertLive(signal);
  if (cached && until > Date.now()) return cached;
  const response = await fetch(P2P_CONFIG.catalog, { signal, cache: 'no-cache' });
  if (!response.ok) throw new Error(`p2p_catalog_${response.status}: запустите Generate P2P catalog в GitHub Actions`);
  const data = await response.json();
  if (data.version !== 1 || !data.tracks || !Object.keys(data.tracks).length) throw new Error('p2p_catalog_empty');
  for (const [uid, track] of Object.entries(data.tracks)) {
    if (track.uid !== uid || !/^[a-f0-9]{40}$/.test(track.infoHash) || track.pieceLength !== P2P_CONFIG.pieceLength || !(track.size > 0 && track.size <= P2P_CONFIG.maxFileBytes) || !Array.isArray(track.pieces) || track.pieces.length !== Math.ceil(track.size / track.pieceLength) || !track.pieces.every(p => /^[a-f0-9]{40}$/.test(p)) || !track.torrent || typeof track.path !== 'string' || !track.path.startsWith('/albums/') || track.path.split('/').some(p => p === '..' || p === '.') || /[?#\\]/.test(track.path)) throw new Error('invalid_p2p_catalog');
  }
  cached = data; until = Date.now() + 300000;
  return data;
}
export async function verifyBlob(blob, track, signal) {
  if (blob.size !== track.size) throw new Error('audio_size_mismatch');
  for (let index = 0; index < track.pieces.length; index++) {
    assertLive(signal);
    const bytes = await blob.slice(index * track.pieceLength, (index + 1) * track.pieceLength).arrayBuffer();
    if (hex(await crypto.subtle.digest('SHA-1', bytes)) !== track.pieces[index]) throw new Error('audio_piece_mismatch');
  }
  assertLive(signal);
  return blob;
}
// Existing seed bytes are read from the IDB Blob. Downloads hold at most one bounded file per slot.
export const pieceStore = (track, initialBlob = null) => class PieceStore {
  constructor(chunkLength) { this.chunkLength = chunkLength; this.blob = initialBlob; this.chunks = new Map(); this.closed = false; this.length = track.size; }
  put(index, buffer, callback) {
    if (this.closed || this.blob) return queueMicrotask(() => callback(new Error('store_read_only')));
    this.chunks.set(index, new Uint8Array(buffer));
    queueMicrotask(() => callback(null));
  }
  get(index, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    const start = index * this.chunkLength, length = Math.min(this.chunkLength, track.size - start), offset = options?.offset || 0, size = options?.length ?? (length - offset);
    if (this.closed) return queueMicrotask(() => callback(new Error('store_closed')));
    const read = this.blob ? this.blob.slice(start + offset, start + offset + size).arrayBuffer().then(b => new Uint8Array(b)) : Promise.resolve(this.chunks.get(index)?.subarray(offset, offset + size));
    read.then(bytes => callback(bytes ? null : new Error('missing_piece'), bytes), callback);
  }
  toBlob() {
    if (this.blob) return this.blob;
    const chunks = Array.from({ length: track.pieces.length }, (_, i) => this.chunks.get(i));
    if (chunks.some(c => !c)) throw new Error('missing_piece');
    return new Blob(chunks, { type: 'audio/mpeg' });
  }
  close(callback = () => {}) { this.closed = true; this.chunks.clear(); this.blob = null; queueMicrotask(() => callback(null)); }
  destroy(callback) { this.close(callback); }
};
