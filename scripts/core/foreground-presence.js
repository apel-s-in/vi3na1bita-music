// Сообщает серверу «приложение на переднем плане» / «ушло в фон».
// Сервер не дублирует пуш (чат, приглашение в игру), пока приложение открыто на экране:
// на iOS service worker не видит открытых вкладок (clients.matchAll пуст), поэтому решает не он.
// «На переднем плане» = вкладка/PWA видима (document.hidden === false).
// Presence живёт 2 минуты, поэтому, пока приложение видно, продлеваем его раз в ~50 секунд.
import { requestSocialAction } from './social-session.js';
import { getDeviceId } from './device-context.js';

const REFRESH_MS = 50000;
let started = false;
let lastSentAt = 0;
let lastValue = null;
let timer = 0;
let refreshTimer = 0;

const send = (foreground, force = false) => {
  const value = foreground === true;
  const at = Date.now();
  if (!force && value === lastValue && at - lastSentAt < 45000) return;
  if (at - lastSentAt < 4000) return;
  lastValue = value;
  lastSentAt = at;
  try {
    requestSocialAction('presence_heartbeat', { deviceId: getDeviceId(), foreground: value }, { userInitiated: true }).catch(() => null);
  } catch {}
};

const onVisibility = () => {
  clearTimeout(timer);
  timer = setTimeout(() => send(!document.hidden), document.hidden ? 0 : 250);
};

export const initForegroundPresence = () => {
  if (started || typeof document === 'undefined') return;
  started = true;
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('focus', () => send(!document.hidden));
  window.addEventListener('pagehide', () => send(false, true));
  refreshTimer = setInterval(() => {
    if (!document.hidden) send(true);
  }, REFRESH_MS);
  send(!document.hidden, true);
};

export default { initForegroundPresence };
