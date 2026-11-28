import { catalog, verifyBlob } from './p2p-catalog.js';
import { bounded } from './yandex-disk-source.js';
import * as DB from './cache-db.js';
import { p2pRecovery } from './p2p-recovery.js';
import { recordTransferActivity } from './transfer-activity.js';
const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));
const networkAllowed = () => window.NetPolicy?.isNetworkAllowed?.() ?? navigator.onLine;
export class DownloadQueue {
  constructor(manager) {
    this.m = manager; this.q = new Map(); this.act = new Map(); this.cooldowns = new Map(); this.par = 1; this.p = false;
    ['netPolicy:changed', 'online'].forEach(event => window.addEventListener(event, () => this.pump()));
    window.addEventListener('account:data-switching', () => { this.q.clear(); for (const job of this.act.values()) job.c.abort(); });
  }
  add(item) {
    const uid = String(item.uid || '').trim();
    if (!uid || !item.url || this.act.has(uid)) return;
    const old = this.q.get(uid);
    if (!old || old.priority < item.priority) this.q.set(uid, { ...item, uid, ts: Date.now() });
    this.pump();
  }
  cancel(uid) { this.q.delete(uid); this.act.get(uid)?.c.abort(); }
  clearOldQualities(quality) { for (const [uid, item] of this.q) if (item.quality !== quality) this.q.delete(uid); }
  getStatus() { return { active: this.act.size, queued: this.q.size }; }
  pause() { this.p = true; for (const job of this.act.values()) job.c.abort(); p2pRecovery.stop(); }
  resume() { this.p = false; this.pump(); p2pRecovery.reconcile().catch(() => {}); this.m.restoreMissing?.().catch(() => {}); }
  setParallel(value) { this.par = Math.max(1, Math.min(6, Number(value) || 1)); this.pump(); }
  pump() {
    if (this.p || !networkAllowed() || window.__accountDataSwitching) return;
    while (this.act.size < this.par && this.q.size) {
      const item = [...this.q.values()].sort((a, b) => b.priority - a.priority || a.ts - b.ts)[0];
      this.q.delete(item.uid);
      const c = new AbortController();
      this.act.set(item.uid, { c, i: item });
      this.run(item, c).catch(error => console.error('[DownloadQueue]', error));
    }
  }
  async run(item, controller) {
    const { uid } = item, signal = controller.signal;
    const perform = async () => {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (item.kind !== 'reCache' && await DB.getAudioBlob(uid, 'lo')) return;
      if (!await this.m.hasSpace()) { await this.m.evictDynamic(); if (!await this.m.hasSpace()) throw new Error('Недостаточно места'); }
      const before = await DB.getTrackMeta(uid);
      if (item.kind === 'cloud' && !(before?.type === 'cloud' && before.cloudExpiresAt > Date.now())) return;
      if (item.kind === 'pinned' && before?.type !== 'pinned') return;
      let result = await p2pRecovery.fetch(uid, { signal, kind: item.kind });
      if (!result) {
        if (signal.aborted || !networkAllowed() || window.__accountDataSwitching) throw new DOMException('Aborted', 'AbortError');
        result = await window.TrackRegistry.fetchAudioBlob(uid, { signal });
      }
      if (signal.aborted || window.__accountDataSwitching) throw new DOMException('Aborted', 'AbortError');
      if (p2pRecovery.settings.enabled && result.provider !== 'p2p-recovery') {
        let track;
        try { track = (await bounded(signal, 15000, catalog)).tracks[uid]; } catch (error) { if (signal.aborted) throw error; }
        if (track) await verifyBlob(result.blob, track, signal);
      }
      await DB.commitDownloadedAudio(uid, result.blob, { signal, requiredKind: item.kind });
      recordTransferActivity({ uid, title: window.TrackRegistry?.getTrackByUid?.(uid)?.title, source: result.provider === 'p2p-recovery' ? 'yandex' : result.provider?.startsWith('webtorrent-') ? (result.provider === 'webtorrent-yandex' ? 'yandex' : 'p2p') : result.provider || 'unknown', action: 'cache', status: 'success', bytes: result.blob.size, message: `${item.kind || 'offline'} · кэш подтверждён` });
      if ((await DB.getTrackMeta(uid))?.type === 'dynamic') await this.m.touchMRU(uid);
      if (window.playerCore?.getCurrentTrackUid?.() !== uid) await DB.deleteAudioVariant(uid, 'hi');
      else (window._orphanedBlobs ??= new Set()).add(uid);
      this.cooldowns.delete(uid);
      emit('offline:trackCached', { uid });
    };
    emit('offline:downloadStart', { uid });
    try {
      if (navigator.locks) await navigator.locks.request(`offline:download:${uid}`, { signal }, perform);
      else await perform();
    } catch (error) {
      if (error.name !== 'AbortError') {
        const old = this.cooldowns.get(uid);
        const attempts = (old?.attempts || 0) + 1;
        this.cooldowns.set(uid, { attempts, until: Date.now() + Math.min(300000, 15000 * 2 ** Math.min(attempts, 5)) });
        recordTransferActivity({ uid, title: window.TrackRegistry?.getTrackByUid?.(uid)?.title, action: 'cache', source: 'unknown', status: 'failed', message: error.message });
        emit('offline:downloadFailed', { uid, error: error.message });
      }
    } finally {
      this.act.delete(uid); emit('offline:stateChanged'); this.pump();
    }
  }
}
