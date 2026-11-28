const KEY = 'offline:transferActivity:v1';
const LIMIT = 60;
const labels = Object.freeze({
  cache: 'Локальный кэш', p2p: 'WebTorrent · WebRTC', yandex: 'Яндекс Диск',
  archive: 'Internet Archive', jsdelivr: 'jsDelivr', github: 'GitHub Pages',
  cloudru: 'Cloud.ru', playback: 'Воспроизведение'
});
const read = () => {
  try { const rows = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(rows) ? rows.slice(0, LIMIT) : []; }
  catch { return []; }
};
export const activityLabel = id => labels[id] || String(id || 'Источник не определён');
export const getTransferActivity = () => read();
export const clearTransferActivity = () => {
  try { localStorage.removeItem(KEY); } catch {}
  window.dispatchEvent(new CustomEvent('transfer-activity:changed'));
};
export const recordTransferActivity = ({ uid, title, action = 'download', source, status = 'success', bytes = 0, message = '' } = {}) => {
  const row = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, at: Date.now(), uid: String(uid || '').slice(0, 80), title: String(title || '').slice(0, 120), action, source, status, bytes: Math.max(0, Number(bytes) || 0), message: String(message || '').slice(0, 180) };
  const rows = [row, ...read()].slice(0, LIMIT);
  try { localStorage.setItem(KEY, JSON.stringify(rows)); } catch {}
  window.dispatchEvent(new CustomEvent('transfer-activity:changed', { detail: row }));
  return row;
};
