import { traceFriends } from '../../core/friends-diagnostics.js';
let pendingId='', busy=false, completed=new Set();
const valid=id=>/^[A-Za-z0-9_-]{1,120}$/.test(id);
export const openMusicGameInvite = raw => {
  try {
    const url=new URL(raw || location.href,location.href);if(url.origin!==location.origin)return false;
    const id=url.searchParams.get('gameInvite')||url.searchParams.get('privateInvite')||'';if(!valid(id))return false;
    if(pendingId!==id)traceFriends('push_click',{source:'music',outcome:'received'});pendingId=id;void run();return true;
  } catch {return false;}
};
const run=async()=>{
  if(busy || !pendingId || completed.has(pendingId)) return;
  const auth=window.YandexAuth;
  if(auth?.getSessionStatus?.()!=='active' || !auth?.isTokenAlive?.()) return;
  const id=pendingId; busy=true;
  try {
    traceFriends('invite_ready',{outcome:'auth_ready'});
    const module=await import('./friends-block.js');
    if(await module.recoverPrivateGameInvite(id)) completed.add(id);
  } catch {traceFriends('invite_ready',{outcome:'error'});}
  finally {busy=false; if(pendingId!==id) void run();}
};
export const initMusicGameInvites=()=>{
  if(window.__musicGameInvites) return;
  window.__musicGameInvites=true;
  navigator.serviceWorker?.addEventListener('message',event=>{
    if(event.data?.type==='PUSH_NOTIFICATION_CLICK') openMusicGameInvite(event.data.url);
  });
  window.addEventListener('yandex:auth:changed',()=>void run());
  window.addEventListener('app:ready',()=>{openMusicGameInvite(location.href);void run();});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)void run();});
  openMusicGameInvite(location.href);
};
