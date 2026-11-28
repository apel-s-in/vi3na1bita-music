import { buildGalleryRecommendationCards, recordGalleryRecommendationClicked, recordGalleryRecommendationShown, renderGalleryRecommendationCard } from './gallery-recommendation-cards.js';
import { openRecommendedTrack, playRecommendedTrack } from './recommendation-playback.js';

const W = window;
const D = document;
const $ = id => D.getElementById(id);
const BASE = 'https://vi3na1bita.s3.cloud.ru/albums/gallery/';
const LOGO = 'https://vi3na1bita.s3.cloud.ru/img/logo.png';

const MAP = { krevetochka: '00', 'mezhdu-zlom-i-dobrom': '01', 'golos-dushi': '02', 'odnazhdy-v-skazke': '03', 'ne-vse-ravno': '04', neizvestniy: '05', 'v-ssore': '06', 'byt-igrushkoy': '07' };

class GalleryManager {
  it = [];
  idx = 0;
  tm = null;
  pre = new Map();
  pending = new Map();
  queue = Promise.resolve();
  controller = new AbortController();
  albumKey = null;
  loaded = false;
  viewSeq = 0;
  visibilityState = null;

  visible() {
    const wrap = $('cover-wrap');
    return !D.hidden && !!wrap && wrap.getClientRects().length > 0 && getComputedStyle(wrap).visibility !== 'hidden';
  }

  releaseImages() {
    this.controller.abort();
    this.controller = new AbortController();
    this.viewSeq++;
    for (const url of this.pre.values()) URL.revokeObjectURL(url);
    this.pre.clear();
    this.pending.clear();
    this.queue = Promise.resolve();
    const slot = $('cover-slot');
    if (slot) slot.innerHTML = '';
  }

  refreshVisibility() {
    const visible = this.visible();
    if (visible === this.visibilityState) return;
    this.visibilityState = visible;
    if (!visible) {
      this.stop();
      this.controller.abort();
      this.viewSeq++;
      return;
    }
    if (this.controller.signal.aborted) {
      this.controller = new AbortController();
      this.pending.clear();
      this.queue = Promise.resolve();
    }
    if (!this.loaded && this.albumKey) this.loadGallery(this.albumKey);
    else { this.show(this.idx); this.play(); }
  }

  ensureImage(item) {
    const key = W.StaticMedia.assetPath(item.src) || item.src;
    if (this.pre.has(key)) {
      W.StaticMedia.report('cache', key);
      return Promise.resolve(this.pre.get(key));
    }
    if (this.pending.has(key)) return this.pending.get(key);
    const signal = this.controller.signal, sequence = this.loadSeq;
    const task = this.queue.catch(() => {}).then(async () => {
      if (!this.visible() || signal.aborted || sequence !== this.loadSeq) throw new DOMException('Aborted', 'AbortError');
      const response = await W.StaticMedia.fetchResponse(item.src, { signal, cache: 'force-cache' });
      const blob = await response.blob();
      if (!this.visible() || signal.aborted || sequence !== this.loadSeq) throw new DOMException('Aborted', 'AbortError');
      const url = URL.createObjectURL(blob);
      while (this.pre.size >= 4) {
        const oldest = this.pre.keys().next().value;
        URL.revokeObjectURL(this.pre.get(oldest));
        this.pre.delete(oldest);
      }
      this.pre.set(key, url);
      return url;
    });
    this.queue = task;
    this.pending.set(key, task);
    task.finally(() => { if (this.pending.get(key) === task) this.pending.delete(key); }).catch(() => {});
    return task;
  }
  flip = 0;
  loadSeq = 0;

  initialize() {
    const move = direction => {
      if (this.it.length <= 1) return;
      this.show((this.idx + direction + this.it.length) % this.it.length);
      this.play();
    };
    $('cover-gallery-arrow-left')?.addEventListener('click', () => move(-1));
    $('cover-gallery-arrow-right')?.addEventListener('click', () => move(1));

    const wrap = $('cover-wrap');
    const slot = $('cover-slot');
    if (wrap) {
      let startX = null;
      wrap.addEventListener('touchstart', event => {
        startX = event.touches[0].clientX;
      }, { passive: true });
      wrap.addEventListener('touchend', event => {
        if (startX !== null && Math.abs(event.changedTouches[0].clientX - startX) > 50) {
          move(event.changedTouches[0].clientX < startX ? 1 : -1);
        }
        startX = null;
      }, { passive: true });
      wrap.addEventListener('mouseenter', () => this.stop());
      wrap.addEventListener('mouseleave', () => this.play());
      wrap.addEventListener('focusin', () => this.stop());
      wrap.addEventListener('focusout', () => this.play());
    }

    slot?.addEventListener('click', event => {
      const playUid = event.target.closest('[data-gallery-play]')?.dataset.galleryPlay;
      const openUid = event.target.closest('[data-gallery-open]')?.dataset.galleryOpen;
      const albumKey = event.target.closest('[data-gallery-album]')?.dataset.galleryAlbum;
      const card = this.it[this.idx]?.type === 'recommendation' ? this.it[this.idx] : null;

      if (playUid) {
        event.preventDefault();
        recordGalleryRecommendationClicked(card, playUid).catch(() => null);
        playRecommendedTrack(playUid).catch(() => null);
      } else if (openUid) {
        event.preventDefault();
        recordGalleryRecommendationClicked(card, openUid).catch(() => null);
        openRecommendedTrack(openUid).catch(() => null);
      } else if (albumKey) {
        event.preventDefault();
        W.AlbumsManager?.loadAlbum?.(albumKey);
      }
    });

    D.addEventListener('visibilitychange', () => this.refreshVisibility());
    this.visibilityState = this.visible();
    if (wrap) {
      const observer = new MutationObserver(() => this.refreshVisibility());
      for (let node = wrap; node; node = node.parentElement) observer.observe(node, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
      if (W.ResizeObserver) new ResizeObserver(() => this.refreshVisibility()).observe(wrap);
    }
    W.addEventListener('dataSources:changed', () => {
      if (!this.visible()) return;
      this.controller.abort();
      this.controller = new AbortController();
      this.pending.clear();
      this.queue = Promise.resolve();
      this.show(this.idx);
    });
  }

  _norm(item, directory) {
    if (!item || item.type === 'html' || (typeof item === 'string' && /\.html/i.test(item))) return null;
    const path = typeof item === 'string' ? item : item.formats?.webp || item.formats?.full || item.src;
    if (!path) return null;
    const src = /^(https?:)?\/\//.test(path) ? path : /^(albums|img|icons)\//.test(path) ? `./${path}` : `${directory}${path}`;
    return { type: 'image', src: W.StaticMedia.primary(src) };
  }

  async _loadMeta(id) {
    const album = W.StaticMediaCatalog.find(item => item.gallery_id === id);
    // These four files are pinned with the repository commit; no index request needed.
    return album?.gallery_files || [];
  }

  async loadGallery(albumKey) {
    this.albumKey = albumKey;
    this.loaded = false;
    const sequence = ++this.loadSeq;
    this.stop();
    this.releaseImages();
    this.it = [];
    this.idx = 0;

    if (!this.visible()) return false;
    const id = MAP[albumKey];
    const slot = $('cover-slot');
    const directory = id ? `${BASE}${id}/` : '';
    const setLogo = () => {
      if (slot) slot.innerHTML = `<img src="${LOGO}" alt="Cover" draggable="false" style="width:100%;height:100%;object-fit:contain">`;
    };

    let images = [];
    if (id) {
      try {
        const metadata = await this._loadMeta(id);
        images = metadata.map(item => this._norm(item, directory)).filter(Boolean);
      } catch {}
    }

    const recommendations = await buildGalleryRecommendationCards().catch(() => []);
    if (sequence !== this.loadSeq || !this.visible()) return false;
    this.loaded = true;

    this.it = [...images, ...recommendations];
    if (this.it.length) {
      this.show(0);
      this.play();
    } else {
      setLogo();
    }
    this._nav();
    return true;
  }

  show(index) {
    if (!this.it.length || !this.visible()) return;
    const view = ++this.viewSeq, sequence = this.loadSeq;
    this.idx = Math.max(0, Math.min(this.it.length - 1, Number(index) || 0));
    const item = this.it[this.idx];
    const slot = $('cover-slot');
    if (!slot || !item) return;

    if (item.type === 'recommendation') {
      slot.innerHTML = renderGalleryRecommendationCard(item);
      slot.dataset.galleryType = 'recommendation';
      recordGalleryRecommendationShown(item).catch(() => null);
      this._pre();
      return;
    }

    slot.dataset.galleryType = 'image';
    if (slot.children.length < 2 || slot.querySelector('.gallery-rec-card')) {
      slot.innerHTML = `<img style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain;transition:opacity .3s ease-out;opacity:0" alt="Cover" draggable="false">`.repeat(2);
      this.flip = 0;
    }
    const images = slot.querySelectorAll('img');
    images.forEach(image => { image.onload = null; });
    const next = images[this.flip === 0 ? 1 : 0];
    const current = images[this.flip];
    this.ensureImage(item).then(url => {
      if (view !== this.viewSeq || sequence !== this.loadSeq || !this.visible()) return;
      const previous = this.flip;
      next.onload = () => {
        if (view !== this.viewSeq || sequence !== this.loadSeq || !this.visible()) return;
        next.style.opacity = '1';
        current.style.opacity = '0';
        current.removeAttribute('src');
        this.flip = previous === 0 ? 1 : 0;
        this._pre();
      };
      next.src = url;
    }).catch(() => {});
  }

  async _pre() {
    const sequence = this.loadSeq;
    for (let offset = 1; offset < this.it.length; offset++) {
      if (sequence !== this.loadSeq || !this.visible()) return;
      const item = this.it[(this.idx + offset) % this.it.length];
      if (item?.type !== 'image') continue;
      try { await this.ensureImage(item); } catch { return; }
    }
  }

  _nav() {
    $('cover-wrap')?.classList.toggle('gallery-nav-ready', this.it.length > 1);
  }

  play() {
    this.stop();
    if (this.it.length <= 1 || !this.visible()) return;
    const current = this.it[this.idx];
    const delay = current?.type === 'recommendation' ? 9000 : 5000;
    this.tm = setTimeout(() => {
      this.tm = null;
      this.show((this.idx + 1) % this.it.length);
      this.play();
    }, delay);
  }

  stop() {
    clearTimeout(this.tm);
    this.tm = null;
  }

  clear() {
    this.loadSeq++;
    this.stop();
    this.it = [];
    this.releaseImages();
    this.albumKey = null;
    this.loaded = false;
    const slot = $('cover-slot');
    if (slot) {
      slot.innerHTML = '';
      delete slot.dataset.galleryType;
    }
    this._nav();
  }

  getItemsCount() {
    return this.it.length;
  }

  getCurrentIndex() {
    return this.idx;
  }

  getItemsSnapshot() {
    return this.it.map(item => item.type === 'image'
      ? { type: 'image', src: item.src }
      : { type: 'recommendation', id: item.id, title: item.title });
  }

  async getFirstCoverUrl(albumKey) {
    const id = MAP[albumKey];
    if (!id) return LOGO;
    try {
      const items = await this._loadMeta(id);
      return this._norm(items[0], `${BASE}${id}/`)?.src || LOGO;
    } catch {
      return LOGO;
    }
  }
}

W.GalleryManager = new GalleryManager();
export default W.GalleryManager;

