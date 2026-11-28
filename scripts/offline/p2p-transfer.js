import { P2P_CONFIG, limits } from './p2p-config.js';
import { bytesFromBase64, pieceStore } from './p2p-catalog.js';
import { abortError, assertLive, downloadLink } from './yandex-disk-source.js';
import { recordTransferActivity } from './transfer-activity.js';
let library;
export async function webTorrentClass() {
  library ||= import('../vendor/webtorrent-3.0.21.min.js').then(module => module.default).catch(error => { library = null; throw error; });
  return library;
}
export async function transfer(service, track, signal, blob = null) {
  service.seeds.get(track.uid)?.stop(); service.seeds.delete(track.uid);
  const client = await service.getClient();
  assertLive(signal);
  if (client.destroyed || !service.allowed()) throw abortError();
  let store;
  const BaseStore = pieceStore(track, blob);
  const Store = class extends BaseStore { constructor(...args) { super(...args); store = this; } };
  const settings = { ...service.settings }, cap = limits(service.turbo);
  // Download jobs never upload; completed cached tracks use separate bounded seeding slots.
  const torrent = client.add(bytesFromBase64(track.torrent), {
    store: Store, storeCacheSlots: 0, destroyStoreOnDestroy: true,
    announce: P2P_CONFIG.trackers, urlList: [], maxWebConns: 1,
    uploads: blob && settings.share ? cap.connections : 0,
    skipVerify: !!blob, strategy: 'sequential', noPeersIntervalTime: 10
  });
  const stop = () => { if (!torrent.destroyed) torrent.destroy({ destroyStore: true }, () => {}); };
  if (blob) {
    service.seeds.set(track.uid, { torrent, started: Date.now(), stop });
    torrent.on('error', error => { service.note(error.message); stop(); service.seeds.delete(track.uid); });
    torrent.on('upload', bytes => { service.stats.uploaded += bytes; });
    return torrent;
  }
  return new Promise((resolve, reject) => {
    let settled = false, webSeedTimer, hardTimer;
    const sourceBytes = { p2p: 0, yandex: 0 };
    const end = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(webSeedTimer); clearTimeout(hardTimer);
      signal?.removeEventListener('abort', abort);
      service.active.delete(track.uid);
      if (error && error.name !== 'AbortError') recordTransferActivity({ uid: track.uid, title: window.TrackRegistry?.getTrackByUid?.(track.uid)?.title, source: 'p2p', status: 'failed', message: error.message });
      stop();
      error ? reject(error) : resolve(result);
    };
    const abort = () => end(abortError());
    service.active.set(track.uid, { torrent, stop: abort });
    signal?.addEventListener('abort', abort, { once: true });
    torrent.on('error', error => end(error));
    torrent.on('warning', error => {
      service.note(error.message);
      recordTransferActivity({ uid: track.uid, title: window.TrackRegistry?.getTrackByUid?.(track.uid)?.title, action: 'signaling', source: 'p2p', status: 'failed', message: error.message });
    });
    torrent.on('download', bytes => { service.stats.downloaded += bytes; });
    torrent.on('metadata', () => { if (torrent.infoHash !== track.infoHash) end(new Error('torrent_hash_mismatch')); });
    torrent.on('wire', wire => {
      if (!settings.receive && wire.type !== 'webSeed') wire.destroy();
      if (torrent.wires.length > cap.connections) wire.destroy();
      wire.on('download', bytes => { sourceBytes[wire.type === 'webSeed' ? 'yandex' : 'p2p'] += Number(bytes) || 0; });
    });
    torrent.once('done', () => {
      try {
        assertLive(signal);
        if (torrent.infoHash !== track.infoHash) throw new Error('torrent_hash_mismatch');
        const result = store.toBlob();
        if (result.size !== track.size) throw new Error('audio_size_mismatch');
        const source = sourceBytes.yandex > sourceBytes.p2p ? 'yandex' : 'p2p';
        recordTransferActivity({ uid: track.uid, title: window.TrackRegistry?.getTrackByUid?.(track.uid)?.title, source, action: 'download', status: 'success', bytes: result.size, message: sourceBytes.p2p && sourceBytes.yandex ? `Смешанный поток: WebRTC ${sourceBytes.p2p} Б, Яндекс ${sourceBytes.yandex} Б` : '' });
        const provider = source === 'yandex' ? 'webtorrent-yandex' : 'webtorrent-webrtc';
        result.provider = provider;
        end(null, result);
      } catch (error) { end(error); }
    });
    const addDisk = async () => {
      if (settled) return;
      if (!settings.yandex || !settings.webSeed) {
        if (!torrent.numPeers) end(new Error('p2p_no_peers'));
        return;
      }
      try {
        const href = await downloadLink(track.path, { signal });
        if (!settled && !torrent.destroyed) torrent.addWebSeed(href);
      } catch (error) { if (!torrent.numPeers) end(error); }
    };
    // Disk gets a head start; peer-only mode has a bounded discovery window.
    webSeedTimer = setTimeout(addDisk, settings.yandex && settings.webSeed ? 0 : 8000);
    hardTimer = setTimeout(() => end(new Error('p2p_timeout')), service.turbo ? 60000 : 35000);
    if (signal?.aborted) abort();
  });
}
