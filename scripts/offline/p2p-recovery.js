import * as DB from './cache-db.js';
import { P2P_CONFIG, DEFAULT_SETTINGS, eligible, limits, networkReason } from './p2p-config.js';
import { catalog, verifyBlob } from './p2p-catalog.js';
import { abortError, assertLive, bounded, diskPath, fetchDiskBlob } from './yandex-disk-source.js';
import { transfer, webTorrentClass } from './p2p-transfer.js';
import { recordTransferActivity } from './transfer-activity.js';
const emit = () => window.dispatchEvent(new CustomEvent('p2p:changed'));
class P2PRecovery {
  constructor() {
    try { this.settings = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(P2P_CONFIG.settingsKey) || '{}') }; }
    catch { this.settings = { ...DEFAULT_SETTINGS }; }
    this.turbo = false; this.client = null; this.clientTask = null; this.active = new Map(); this.jobs = new Set(); this.seeds = new Map();
    this.stats = { downloaded: 0, uploaded: 0, restored: 0, fallbacks: 0 }; this.reason = ''; this.cursor = 0; this.owner = false; this.lockTask = null; this.release = null; this.epoch = 0;
  }
  allowed() { return !this.manager?.queue.p && !networkReason(this.settings); }
  note(message) { this.reason = String(message || '').slice(0, 240); emit(); }
  status() {
    return { settings: { ...this.settings }, turbo: this.turbo, ...this.stats, active: this.active.size, seeds: this.seeds.size,
      peers: [...this.active.values(), ...this.seeds.values()].reduce((n, v) => n + (v.torrent.numPeers || 0), 0),
      reason: networkReason(this.settings) || this.reason || (this.owner ? 'Ожидание задач' : 'Ожидание доступа'), limits: limits(this.turbo) };
  }
  initialize(manager) {
    if (this.manager) return;
    this.manager = manager;
    const wake = () => this.reconcile().catch(error => this.note(error.message));
    ['offline:ready', 'offline:stateChanged', 'netPolicy:changed', 'online', 'offline', 'visibilitychange', 'offline:trackCached', 'account:data-switched'].forEach(event => window.addEventListener(event, wake));
    document.addEventListener('visibilitychange', wake);
    navigator.connection?.addEventListener('change', wake);
    window.addEventListener('storage', event => {
      if (event.key === P2P_CONFIG.settingsKey) { try { this.configure(JSON.parse(event.newValue || '{}'), false); } catch {} }
    });
    window.addEventListener('pagehide', () => this.stop());
    window.addEventListener('account:data-switching', () => this.stop());
    this.timer = setInterval(wake, 15000);
    window.P2PRecovery = this;
    wake();
  }
  async configure(patch, persist = true) {
    const next = { ...this.settings };
    Object.keys(DEFAULT_SETTINGS).forEach(key => { if (typeof patch[key] === 'boolean') next[key] = patch[key]; });
    this.settings = next;
    if (persist) localStorage.setItem(P2P_CONFIG.settingsKey, JSON.stringify(next));
    this.stop();
    if (this.lockTask && !this.owner) await this.lockTask;
    await this.reconcile(); emit();
  }
  async acquire() {
    if (this.owner) return true;
    if (!navigator.locks) { this.reason = 'Браузер не поддерживает блокировку вкладок'; return false; }
    if (this.lockTask) return false;
    let ready;
    const acquired = new Promise(resolve => { ready = resolve; });
    this.lockTask = navigator.locks.request('offline:p2p:owner:v1', { ifAvailable: true }, async lock => {
      if (!lock || !this.allowed()) { ready(false); return; }
      this.owner = true; ready(true);
      await new Promise(resolve => { this.release = resolve; });
      this.owner = false; this.release = null;
    }).catch(error => { ready(false); this.note(error.message); }).finally(() => { this.lockTask = null; });
    return acquired;
  }
  stop() {
    this.epoch++; this.turbo = false;
    for (const controller of this.jobs) controller.abort();
    for (const job of this.active.values()) job.stop();
    this.active.clear();
    for (const job of this.seeds.values()) job.stop();
    this.seeds.clear();
    const client = this.client; this.client = null;
    if (client && !client.destroyed) client.destroy(() => {});
    for (const [uid, item] of this.manager?.queue.q || []) if (item.kind === 'library') this.manager.queue.q.delete(uid);
    for (const job of this.manager?.queue.act.values() || []) if (job.i.kind === 'library') job.c.abort();
    this.manager?.queue.setParallel(1);
    this.owner = false; this.release?.(); emit();
  }
  stopTrack(uid) { this.active.get(uid)?.stop(); this.seeds.get(uid)?.stop(); this.seeds.delete(uid); }
  async getClient() {
    if (this.client && !this.client.destroyed) return this.client;
    if (this.clientTask) return this.clientTask;
    const epoch = this.epoch;
    this.clientTask = (async () => {
      const WebTorrent = await webTorrentClass();
      if (!this.allowed() || !this.owner || epoch !== this.epoch) throw abortError();
      const cap = limits(this.turbo);
      const client = new WebTorrent({ dht: false, lsd: false, utPex: false, maxConns: cap.connections, torrentPort: 0,
        tracker: (this.settings.receive || this.settings.share) ? { announce: P2P_CONFIG.trackers } : false, uploadLimit: cap.upload, downloadLimit: cap.download });
      client.on('error', error => {
        this.note(error.message);
        recordTransferActivity({ action: 'signaling', source: 'p2p', status: 'failed', message: error.message });
      });
      this.client = client;
      return client;
    })();
    try { return await this.clientTask; } finally { this.clientTask = null; }
  }
  async fetch(uid, { signal, kind } = {}) {
    if (!this.allowed() || !['pinned', 'cloud', 'reCache', 'library'].includes(kind) || !await this.acquire()) return null;
    if (this.jobs.size >= limits(this.turbo).downloads) return null;
    const controller = new AbortController(), abort = () => controller.abort(), epoch = this.epoch;
    signal?.addEventListener('abort', abort, { once: true });
    this.jobs.add(controller);
    try {
      assertLive(signal);
      const meta = await DB.getTrackMeta(uid);
      if (kind === 'cloud' && !(meta?.type === 'cloud' && meta.cloudExpiresAt > Date.now())) return null;
      if (kind === 'pinned' && meta?.type !== 'pinned') return null;
      if (!eligible(meta) && kind !== 'library') return null;
      if (!await this.manager.hasSpace()) throw new Error('Недостаточно места');
      const track = (await bounded(controller.signal, 15000, catalog)).tracks[uid];
      if (!track) throw new Error('Трек отсутствует в P2P-каталоге');
      const local = window.TrackRegistry?.getTrackByUid?.(uid);
      if (local && diskPath(local) !== track.path) throw new Error('Путь трека изменился: обновите каталог');
      let result = null;
      if (this.settings.receive || (this.settings.yandex && this.settings.webSeed)) {
        try {
          const blob = await transfer(this, track, controller.signal);
          if (blob) result = { blob, provider: blob.provider || 'webtorrent-webrtc' };
        } catch (error) { assertLive(controller.signal); this.stats.fallbacks++; this.note(`WebTorrent: ${error.message}`); }
      }
      if (!result && this.settings.yandex && this.allowed()) {
        const blob = await bounded(controller.signal, this.turbo ? 90000 : 60000, s => fetchDiskBlob(track.path, { signal: s, maxBytes: track.size }));
        await verifyBlob(blob, track, controller.signal);
        this.stats.downloaded += blob.size;
        result = { blob, provider: 'yandex' };
        recordTransferActivity({ uid, title: window.TrackRegistry?.getTrackByUid?.(uid)?.title, source: 'yandex', action: 'download', status: 'success', bytes: blob.size, message: 'Прямая HTTP-загрузка с Яндекс Диска' });
      }
      assertLive(controller.signal);
      if (epoch !== this.epoch || !this.allowed()) throw abortError();
      if (result) { this.stats.restored++; return { ...result, quality: 'lo' }; }
      return null;
    } catch (error) {
      if (signal?.aborted || controller.signal.aborted) throw abortError();
      this.stats.fallbacks++; this.note(`HTTP-резерв: ${error.message}`);
      return null;
    } finally { this.jobs.delete(controller); signal?.removeEventListener('abort', abort); emit(); }
  }
  async reconcile() {
    if (this.reconciling) return;
    if (!this.allowed() || this.manager?.queue.p) { if (this.owner || this.client || this.jobs.size) this.stop(); return; }
    if (this.reconciling || !this.manager?.ready) return;
    this.reconciling = true;
    try {
      if (!await this.acquire()) return;
      const rows = await DB.getAllTrackMetas(), cap = limits(this.turbo);
      this.manager.queue.setParallel(cap.downloads);
      for (const row of rows.filter(eligible).sort((a, b) => (b.type === 'pinned') - (a.type === 'pinned'))) {
        if ((this.manager.queue.cooldowns.get(row.uid)?.until || 0) <= Date.now() && !await DB.getAudioBlob(row.uid, 'lo') && !this.manager.queue.q.has(row.uid) && !this.manager.queue.act.has(row.uid)) {
          this.manager.queue.add({ uid: row.uid, url: 'recovery', quality: 'lo', kind: row.type, priority: row.type === 'pinned' ? 80 : 60 });
        }
      }
      if (!this.manager.queue.q.size && !this.manager.queue.act.size && !this.jobs.size && this.turbo) { this.turbo = false; this.manager.queue.setParallel(limits(false).downloads); this.client?.throttleDownload(limits(false).download); }
      if (!this.settings.share) return;
      if (this.seeds.size >= cap.seeds) return;
      const data = await bounded(null, 15000, catalog);
      const candidates = rows.filter(row => !this.active.has(row.uid) && row.cachedComplete && data.tracks[row.uid] && (eligible(row) || (row.cachedComplete && row.type === 'playbackCache')));
      for (const [uid, seed] of this.seeds) { if (!candidates.some(row => row.uid === uid)) { seed.stop(); this.seeds.delete(uid); } }
      this.cursor %= Math.max(1, candidates.length);
      const wanted = candidates.slice(this.cursor, this.cursor + cap.seeds);
      if (!wanted.length && candidates.length) { this.cursor = 0; return; }
      if ([...this.seeds.values()].some(seed => Date.now() - seed.started > 90000 && !seed.torrent.wires.some(wire => wire.peerInterested))) {
        for (const seed of this.seeds.values()) seed.stop();
        this.seeds.clear(); this.cursor = (this.cursor + cap.seeds) % Math.max(1, candidates.length); return;
      }
      const epoch = this.epoch;
      for (const row of wanted) {
        if (this.seeds.size >= cap.seeds || this.seeds.has(row.uid) || !this.allowed() || epoch !== this.epoch) continue;
        if (this.active.has(row.uid)) continue;
        const blob = await DB.getAudioBlob(row.uid, 'lo');
        if (!blob) continue;
        await verifyBlob(blob, data.tracks[row.uid]);
        if (epoch === this.epoch && this.allowed()) await transfer(this, data.tracks[row.uid], null, blob);
      }
    } catch (error) { this.note(error.message); }
    finally { this.reconciling = false; emit(); }
  }
  async setTurbo(value) {
    this.turbo = !!value && this.allowed();
    const cap = limits(this.turbo);
    this.manager.queue.setParallel(cap.downloads);
    this.client?.throttleDownload(cap.download);
    emit(); await this.reconcile();
  }
  async downloadLibrary() {
    if (!this.allowed() || !await this.acquire()) throw new Error('Включите эксперимент и разрешите текущую сеть');
    await window.TrackRegistry.ensurePopulated();
    const tracks = (await bounded(null, 15000, catalog)).tracks;
    for (const uid of window.TrackRegistry.getAllUids()) {
      if (!tracks[uid]) continue;
      const blob = await DB.getAudioBlob(uid, 'lo'), meta = await DB.getTrackMeta(uid);
      if (!eligible(meta)) await DB.updateTrackMeta(uid, { type: 'playbackCache', p2pLibrary: true, cachedComplete: !!blob });
      if (blob) continue;
      this.manager.queue.add({ uid, url: 'recovery', quality: 'lo', kind: 'library', priority: 40 });
    }
    emit();
  }
}
export const p2pRecovery = new P2PRecovery();
