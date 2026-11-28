export const P2P_CONFIG = Object.freeze({
  publicKey: 'https://disk.yandex.ru/d/CMICLN7Um7QnKw',
  api: 'https://cloud-api.yandex.net/v1/disk/public/resources/download',
  catalog: new URL('../../data/p2p/catalog-v1.json', import.meta.url).href,
  trackers: ['wss://tracker.openwebtorrent.com', 'wss://tracker.webtorrent.dev'],
  pieceLength: 262144,
  maxFileBytes: 40 * 1048576,
  settingsKey: 'offline:p2p:v1'
});
export const DEFAULT_SETTINGS = Object.freeze({ enabled: false, receive: true, share: false, cellular: false, unknownNetwork: false, yandex: true, webSeed: true });
export const isMobile = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
export const limits = turbo => ({ downloads: turbo ? (isMobile() ? 2 : 6) : (isMobile() ? 1 : 3), seeds: isMobile() ? 1 : 3, connections: isMobile() ? 3 : 6, upload: (isMobile() ? 64 : 256) * 1024, download: (turbo ? (isMobile() ? 2048 : 8192) : (isMobile() ? 512 : 2048)) * 1024 });
export const eligible = meta => meta?.type === 'pinned' || (meta?.type === 'cloud' && Number(meta.cloudExpiresAt) > Date.now());
export const networkReason = settings => {
  if (!settings.enabled) return 'Выключено';
  if (!(window.NetPolicy?.isNetworkAllowed?.() ?? navigator.onLine)) return 'Сеть недоступна';
  if (document.hidden) return 'Пауза: приложение скрыто';
  if (window.__accountDataSwitching || window._isRestoring) return 'Смена аккаунта';
  const type = String(navigator.connection?.type || navigator.mozConnection?.type || navigator.webkitConnection?.type || '').toLowerCase();
  if (type === 'cellular' && !settings.cellular) return 'Мобильная сеть запрещена';
  if (!['wifi', 'ethernet', 'cellular'].includes(type) && !settings.unknownNetwork) return 'Тип сети неизвестен: нужно ручное разрешение';
  return '';
};
