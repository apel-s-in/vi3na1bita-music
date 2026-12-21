import { publishSessionAttention, noteSessionAction } from '../../core/game-session-attention.js';
import { traceFriends } from '../../core/friends-diagnostics.js';
import { requestSocialAction, getSocialServerBackoffState, getSocialSession, invalidateSocialSession } from '../../core/social-session.js';
const W = window;
const D = document;
const BASE_FRIENDS = 'https://vi3na1bita.website.yandexcloud.net/Friends';
const FRIENDS_BUILD = '9.6.53';
const FRIENDS_CORE_URL = `${BASE_FRIENDS}/friends-core.js?v=${FRIENDS_BUILD}-rev1`;
const FRIENDS_UI_URL = `${BASE_FRIENDS}/friends-ui.js?v=${FRIENDS_BUILD}-rev1`;
let _socialSessionRetryAt = 0;
let _core = null;
let _ui = null;
let _container = null;
let _bound = false;
let _lastFriendId = '';
let _pushTimer = 0;
let _heartbeatTimer = 0;
let _webPushReady = false;
let _unread = {};
let _pushBusy = false;
let _pushFails = 0;
let _heartbeatBusy = false;
let _lastHeartbeatAt = 0;
let _lastPushPollAt = 0;
const FRIENDS_KEY = '__friends__';
const _embeddedFriendsContexts = new Set();

const isFriendsSectionActive = () => W.AlbumsManager?.getCurrentAlbum?.() === (W.APP_CONFIG?.SPECIAL_FRIENDS_KEY || FRIENDS_KEY);
const isFriendsRuntimeActive = () => isFriendsSectionActive() || _embeddedFriendsContexts.size > 0;
const stopFriendsBackgroundTasks = () => {
  clearTimeout(_pushTimer);
  clearTimeout(_heartbeatTimer);
  stopPrivateInvitePolling();
  _pushTimer = 0;
  _heartbeatTimer = 0;
};
const resumeFriendsBackgroundTasks = async () => {
  if (D.hidden) {
    stopFriendsBackgroundTasks();
    return false;
  }
  if (!_core?.isReady?.()) {
    if (Date.now() < _socialSessionRetryAt) {
      stopFriendsBackgroundTasks();
      return false;
    }
    try {
      await applyIdentity();
    } catch {
      stopFriendsBackgroundTasks();
      return false;
    }
  }
  if (!_core?.isReady?.()) {
    stopFriendsBackgroundTasks();
    return false;
  }
  if (isFriendsRuntimeActive()) { startPresenceHeartbeat(); pollPrivateInvites(); }
  startPushPolling();
  return true;
};
const friendsFeatureCards = () => `
  <div class="friends-feature-grid">
    <div class="friends-feature-card"><span>💬</span><div><b>Личные сообщения</b><small>Чаты, ответы, реакции и отметки доставки.</small></div></div>
    <div class="friends-feature-card"><span>📞</span><div><b>Голосовые звонки</b><small>Прямое общение через WebRTC прямо в приложении.</small></div></div>
    <div class="friends-feature-card"><span>🔔</span><div><b>Push-уведомления</b><small>Сообщения и звонки не потеряются, даже если приложение свёрнуто.</small></div></div>
    <div class="friends-feature-card"><span>🎮</span><div><b>Игровые приглашения</b><small>Приглашайте друзей в «Войну Сердец» одним нажатием.</small></div></div>
    <div class="friends-feature-card"><span>🔗</span><div><b>Добавление по ссылке</b><small>Отправьте защищённое приглашение через мессенджер или почту.</small></div></div>
    <div class="friends-feature-card"><span>📍</span><div><b>Друг рядом</b><small>Добавляйте знакомых коротким временным кодом.</small></div></div>
  </div>
`;
const renderUnauthorizedExperience = () => {
  if (!_container) return;
  _container.classList.add('is-unauth');
  let box = _container.querySelector('.custom-ya-unauth');
  if (!box) {
    box = D.createElement('section');
    box.className = 'custom-ya-unauth';
    _container.appendChild(box);
  }
  box.innerHTML = `
    <div class="friends-hero-icon">👥</div>
    <div class="friends-hero-kicker">Витрина · социальный раздел</div>
    <h3>Музыка становится ближе с друзьями</h3>
    <p class="friends-hero-text">Общайтесь, получайте уведомления и приглашайте друзей играть вместе.</p>
    ${friendsFeatureCards()}
    <div class="friends-privacy-note">🔐 Вход выполняется через Яндекс. Пароль не передаётся приложению.</div>
    <button class="yandex-auth-mainbtn friends-login-btn" type="button" data-friends-login>
      <span class="friends-ya-letter">Я</span>
      <span>Войти через Яндекс</span>
    </button>
    <small class="friends-login-note">Один Яндекс-аккаунт — один постоянный профиль друга.</small>
  `;
  box.querySelector('[data-friends-login]')?.addEventListener('click', () => W.YandexAuth?.login?.());
};
const renderFriendsServiceError = error => {
  if (!_container) return;
  _container.classList.add('is-unauth');
  let box = _container.querySelector('.custom-ya-unauth');
  if (!box) {
    box = D.createElement('section');
    box.className = 'custom-ya-unauth';
    _container.appendChild(box);
  }
  const message = String(error?.message || 'social_service_unavailable');
  box.innerHTML = `
    <div class="friends-hero-icon">⚠️</div>
    <div class="friends-hero-kicker">Временная ошибка соединения</div>
    <h3>Раздел друзей сейчас недоступен</h3>
    <p class="friends-hero-text">Не удалось создать защищённую социальную сессию. Музыка продолжает работать.</p>
    <div class="friends-privacy-note">${W.Utils?.escapeHtml?.(message) || message}</div>
    <button class="yandex-auth-mainbtn friends-login-btn" type="button" data-friends-retry>
      <span>Повторить подключение</span>
    </button>
  `;
  box.querySelector('[data-friends-retry]')?.addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = 'Подключаемся...';
    _socialSessionRetryAt = 0;
    try {
      await applyIdentity();
    } catch (retryError) {
      renderFriendsServiceError(retryError);
    }
  });
};
const renderAuthorizedExperience = () => {
  if (!_container) return;
  _container.classList.remove('is-unauth');
  _container.querySelector('.custom-ya-unauth')?.remove();
  // Панель авторизованного Friends теперь принадлежит
  // каноническому /Friends/friends-ui.js.
  _container.querySelector(':scope > .friends-authorized-guide')?.remove();
};
const loadUnread = () => {
  try {
    _unread = JSON.parse(localStorage.getItem('vf_unread') || '{}') || {};
  } catch {
    _unread = {};
  }
};
const saveUnread = () => {
  try {
    localStorage.setItem('vf_unread', JSON.stringify(_unread));
  } catch {}
};
const addUnread = (friendId, meta = {}) => {
  if (!friendId) return;
  const old = typeof _unread[friendId] === 'object' ? _unread[friendId] : { count: Number(_unread[friendId] || 0) };
  _unread[friendId] = {
    count: Number(old.count || 0) + 1,
    name: String(meta.name || old.name || 'Друг').trim(),
    text: String(meta.text || old.text || '')
      .trim()
      .slice(0, 180),
    at: Date.now()
  };
  saveUnread();
  _ui?.refresh?.();
};
const clearUnread = (friendId, { refresh = true } = {}) => {
  if (!friendId || !_unread[friendId]) return;
  delete _unread[friendId];
  saveUnread();
  try {
    D.querySelectorAll(`[data-unread-chat="${CSS.escape(friendId)}"]`).forEach(node => {
      const small = D.createElement('small');
      small.textContent = 'не в сети';
      node.replaceWith(small);
    });
  } catch {}
  if (refresh && !D.querySelector('.vf-modal-ov')) _ui?.refresh?.();
};
const showMailOverlay = ({ friendId, name = 'Друг' } = {}) => {
  if (!friendId || D.getElementById('vf-mail-ov')) return;
  const ov = D.createElement('div');
  ov.id = 'vf-mail-ov';
  ov.className = 'vf-mail-ov';
  ov.innerHTML = `
    <div class="vf-mail-card" role="dialog" aria-modal="true">
      <div class="vf-mail-icon">💌</div>
      <div class="vf-mail-title">Новое сообщение</div>
      <div class="vf-mail-from">${W.Utils?.escapeHtml?.(name) || name}</div>
      <div class="vf-mail-text">Откройте чат, чтобы прочитать сообщение.</div>
      <div class="vf-mail-actions">
        <button class="vf-btn" type="button" data-vf-read>Прочитать</button>
        <button class="vf-btn vf-sec" type="button" data-vf-later>Позже</button>
      </div>
    </div>
  `;
  D.body.appendChild(ov);
  ov.querySelector('[data-vf-read]')?.addEventListener('click', async () => {
    ov.remove();
    await openFriendsChat(friendId);
  });
  ov.querySelector('[data-vf-later]')?.addEventListener('click', () => ov.remove());
};
const openFriendsVoiceCall = async (friendId, incoming = null) => {
  if (!friendId) return false;
  try {
    const friendsKey = W.APP_CONFIG?.SPECIAL_FRIENDS_KEY || '__friends__';
    if (W.AlbumsManager?.getCurrentAlbum?.() !== friendsKey) await W.AlbumsManager?.loadAlbum?.(friendsKey);
    return !!(await _ui?.openVoiceCall?.(friendId, incoming));
  } catch {
    return false;
  }
};
const openFriendsChat = async friendId => {
  if (!friendId) return false;
  try {
    const friendsKey = W.APP_CONFIG?.SPECIAL_FRIENDS_KEY || '__friends__';
    if (W.AlbumsManager?.getCurrentAlbum?.() !== friendsKey) await W.AlbumsManager?.loadAlbum?.(friendsKey);
    await resumeFriendsBackgroundTasks();
    if (!_core?.isReady?.()) return false;
    // Warm the existing chat cache before mounting the modal. This makes a
    // push-click show the stored history immediately instead of an empty shell.
    await _core.getChatMessages({ friendId, forceFull: false });
    return !!(await _ui?.openChat?.(friendId));
  } catch {
    return false;
  }
};
const readYandexProfile = () => {
  const ya = W.YandexAuth;
  const active = ya?.getSessionStatus?.() === 'active' && ya?.isTokenAlive?.();
  const p = active ? ya?.getProfile?.() || null : null;
  return { active: !!active, yandexId: String(p?.yandexId || p?.id || '').trim(), displayName: String(p?.displayName || p?.realName || p?.login || 'Слушатель').trim(), avatar: String(p?.avatar || '').trim() };
};
const isStaleSessionPush = push => {
  const t = Date.now();
  const createdAt = Number(push.createdAt || 0);
  const expiresAt = Number(push.expiresAt || 0);
  const age = createdAt ? t - createdAt : 0;
  if (expiresAt && expiresAt < t) return true;
  if (push.kind === 'GAME_INVITE' && age > 300000) return true;
  if (push.kind === 'VOICE_CALL' && age > 120000) return true;
  return false;
};
const shownGameInvites = new Set();
const shownChatPushes = new Set();
const chatNameCache = new Map();
const inviteSeen=new Map();
let directInviteLock = '';
const directInviteIntents = new Map();
const directInviteFastUntil = new Map();
const hasDirectInviteIntent = () => {
 const stamp=Date.now();
 for(const [id,until] of directInviteIntents)if(until<=stamp){directInviteIntents.delete(id);directInviteFastUntil.delete(id);if(directInviteLock===id){directInviteLock='';inviteUi?.close();}}
 return directInviteIntents.size>0;
};
const isDirectInviteBurst = () => [...directInviteFastUntil.values()].some(until=>until>Date.now());
const trackDirectInvite = id => {directInviteIntents.set(id,Date.now()+120000);directInviteFastUntil.set(id,Date.now()+20000);};
const directInviteActive = () => !!directInviteLock || W.__gameActivity?.active === true;
const rememberDirectInvite = inv => {
 if(directInviteLock && directInviteLock!==inv.id)throw new Error('private_invite_player_busy');
 directInviteLock=inv.id;trackDirectInvite(inv.id);
 inviteAwaitingResponse=true;
 clearTimeout(invitePollTimer);invitePollTimer=setTimeout(pollPrivateInvites,100);
};
const directInviteJobs = new Map();
const directInviteOpened = new Set();
let inviteFullAt=0,inviteUi=null, inviteCursor='', inviteRevision='', invitePollTimer=0, invitePollBusy=false, invitePollFailures=0;
const inviteChannel=typeof BroadcastChannel==='function'?new BroadcastChannel('vi3-private-game-invites-v1'):null;
const inviteTabId=(crypto.randomUUID?.()||`${Date.now()}-${Math.random()}`).slice(0,80);
const inviteLeaseKey='vi3:private-invite-coordinator:v1';
const inviteIsLeader=()=>{try{const lease=JSON.parse(localStorage.getItem(inviteLeaseKey)||'null');if(lease?.tab!==inviteTabId&&lease?.until>Date.now())return false;localStorage.setItem(inviteLeaseKey,JSON.stringify({tab:inviteTabId,until:Date.now()+40000}));return true;}catch{return true;}};
const inviteBroadcast=(type,data={})=>inviteChannel?.postMessage({type,data,at:Date.now(),tab:inviteTabId});
const continueDirectInvite = async inv => {
 if(['cancelled','declined','expired','completed'].includes(inv.status)){
  const wanted=directInviteIntents.has(inv.id)||directInviteLock===inv.id||inviteUi?.isShowing?.(inv.id);
  directInviteIntents.delete(inv.id);directInviteFastUntil.delete(inv.id);if(directInviteLock===inv.id)directInviteLock='';
  if(wanted){noteSessionAction('terminal',inv.status);if(inv.role==='sender'&&['cancelled','declined'].includes(inv.status))inviteUi?.show(inv,'sender');else inviteUi?.close();}
  return wanted;
 }
 const until=directInviteIntents.get(inv.id)||0;
 if(until<Date.now() || D.hidden || directInviteOpened.has(inv.id)) return false;
 if(directInviteLock && directInviteLock!==inv.id)return false;

 if(directInviteJobs.has(inv.id)) return true;
 if(W.__gameActivity?.active === true && !directInviteLock)return false;
 if(!['accepted','ready'].includes(inv.status)) return false;
 const job=(async()=>{
  let next=inv;
  directInviteLock=inv.id;
  traceFriends('invite_accept',{outcome:'launch'});
  inviteUi?.showLoading?.();
  if(inv.status==='accepted' && inv.role==='sender') {
   const response=await _core.respondGameInvite(inv.id,'start');
   next=response?.invite;
  }
  if(next?.status!=='ready')return;
  await startPrivateInvite({invite:next});
  directInviteOpened.add(inv.id);directInviteIntents.delete(inv.id);directInviteFastUntil.delete(inv.id);if(directInviteLock===inv.id)directInviteLock='';
  inviteUi?.close();
 })();
 directInviteJobs.set(inv.id,job);
 try {await job;} catch(error){directInviteIntents.delete(inv.id);directInviteFastUntil.delete(inv.id);if(directInviteLock===inv.id)directInviteLock='';inviteUi?.show?.(inv,inv.role);W.NotificationSystem?.warning?.('Не удалось продолжить подключение. Откройте приглашение и повторите.');}
 finally {directInviteJobs.delete(inv.id);}
 return true;
};
const showPrivateInvite=async inv=>{
 if(!inv?.id||!_core?.isReady?.())return false;
 if(await continueDirectInvite(inv))return true;
 if(['cancelled','declined','expired','completed'].includes(inv.status))return false;
 if(directInviteOpened.has(inv.id))return false;
 if(directInviteLock===inv.id && ['accepted','starting'].includes(inv.status)){inviteUi?.showLoading?.();return true;}
 if(directInviteActive() && directInviteLock!==inv.id)return false;
 const role=inv.role||(_core.identity?.friendId===inv.from?'sender':'recipient');
 if(!inviteUi){const {createInviteCenter}=await import('../../core/invite-center.js?v=session27');inviteUi=createInviteCenter({core:_core,onChat:id=>openFriendsChat(id),onAccept:rememberDirectInvite,onAccepted:async inv=>{await continueDirectInvite(inv);if(!directInviteOpened.has(inv.id)){inviteUi?.showLoading?.();clearTimeout(invitePollTimer);invitePollTimer=setTimeout(pollPrivateInvites,250);}},onCancelIntent:inv=>{directInviteIntents.delete(inv.id);directInviteFastUntil.delete(inv.id);if(directInviteLock===inv.id)directInviteLock='';},onStart:async result=>{const inv=result?.invite||result;if(!inv?.id)return;if(directInviteOpened.has(inv.id))return;rememberDirectInvite(inv);await continueDirectInvite(inv);}});}
 inviteUi.show(inv,role);if(['pending','accepted','starting'].includes(inv.status)){inviteAwaitingResponse=true;clearTimeout(invitePollTimer);invitePollTimer=setTimeout(pollPrivateInvites,isDirectInviteBurst()?1500+Math.random()*250:30000+Math.random()*3000);}inviteBroadcast('show',{id:inv.id,role});return true;
};
const startPrivateInvite=async result=>{
 const inv=result?.invite||result;if(!inv?.id)return false;
 const role=inv.role||(_core.identity?.friendId===inv.from?'sender':'recipient');
 const url=new URL(W.location.href);url.searchParams.set('gcGame',inv.gameId);url.searchParams.set('privateInvite',inv.id);url.searchParams.set('inviteRole',role==='sender'?'host':'guest');url.searchParams.set('inviteFriendId',role==='sender'?inv.to:inv.from);url.searchParams.set('inviteFriendName',role==='sender'?(inv.toName||'Друг'):(inv.fromName||'Друг'));url.searchParams.delete('openFriends');
 W.history.pushState(null,'',url.href);
 const key=W.APP_CONFIG?.SPECIAL_GAMES_KEY||'__games__';
 if(W.AlbumsManager?.getCurrentAlbum?.()===key)W.dispatchEvent(new CustomEvent('games:join-request'));
 else await W.AlbumsManager?.loadAlbum?.(key);
 return true;
};
const showPrivateInvitePush=async push=>{
 if(!push?.inviteId){let id='';try{id=new URL(push?.url||'',W.location.href).searchParams.get('gameInvite')||'';}catch{}if(!/^pi_[a-zA-Z0-9_-]{1,100}$/.test(id))return;push={...push,inviteId:id};}

 shownGameInvites.add(push.inviteId);if(shownGameInvites.size>200)shownGameInvites.delete(shownGameInvites.values().next().value);
 try{const result=await _core.getGameInvite(push.inviteId);if(result?.invite){if(inviteSeen.get(result.invite.id)===result.invite.revision)return;inviteSeen.set(result.invite.id,result.invite.revision);await showPrivateInvite(result.invite);}}
 catch{W.NotificationSystem?.warning?.('Приглашение уже недоступно. Откройте вкладку «Приглашения» в разделе «Друзья».');}
};
let inviteAwaitingResponse=false;
const pollPrivateInvites=async()=>{
 if(invitePollBusy||D.hidden||(!isFriendsRuntimeActive()&&!hasDirectInviteIntent())||!_core?.isReady?.()){return;}if(!hasDirectInviteIntent()&&!inviteIsLeader()){clearTimeout(invitePollTimer);invitePollTimer=setTimeout(pollPrivateInvites,15000);return;}
 if(directInviteLock && !directInviteOpened.has(directInviteLock) && (directInviteIntents.get(directInviteLock)||0)<Date.now()){directInviteIntents.delete(directInviteLock);directInviteFastUntil.delete(directInviteLock);directInviteLock='';inviteUi?.close();W.NotificationSystem?.warning?.('Время подключения истекло. Приглашение доступно во вкладке «Приглашения».');}
 invitePollBusy=true;const started=Date.now();
 try{
   const full=Date.now()-inviteFullAt>=300000;
   const result=await _core.listGameInvites({cursor:'',revision:full?'':inviteRevision});invitePollFailures=0;
   if(full)inviteFullAt=Date.now();
   // Other people's pending invitations never enable fast polling.
   inviteAwaitingResponse=hasDirectInviteIntent();
   for(const inv of result.invites||[]) { if(await continueDirectInvite(inv)) break; }
   if(result.revision&&(full||result.revision!==inviteRevision)){inviteRevision=result.revision;inviteBroadcast('changed',{revision:inviteRevision});
    for(const inv of result.invites||[]){if(directInviteOpened.has(inv.id))continue;if(inviteSeen.get(inv.id)===inv.revision)continue;inviteSeen.set(inv.id,inv.revision);if((inv.role==='recipient'&&inv.status==='pending')||(inv.role==='sender'&&inv.status==='accepted')||inv.status==='ready'){await showPrivateInvite(inv);break;}}
   }
   traceFriends('invite_poll',{outcome:'ok',durationMs:Date.now()-started,source:'active_tab'});
 }catch(error){invitePollFailures++;traceFriends('invite_poll',{outcome:'error',durationMs:Date.now()-started,source:'active_tab'});}
 finally{invitePollBusy=false;clearTimeout(invitePollTimer);if(!D.hidden&&(isFriendsRuntimeActive()||hasDirectInviteIntent()))invitePollTimer=setTimeout(pollPrivateInvites,Math.min(60000,invitePollFailures?30000+invitePollFailures*15000:isDirectInviteBurst()?3000+Math.random()*300:hasDirectInviteIntent()?10000+Math.random()*500:60000));}
};
const stopPrivateInvitePolling=()=>{clearTimeout(invitePollTimer);invitePollTimer=hasDirectInviteIntent()&&!D.hidden?setTimeout(pollPrivateInvites,isDirectInviteBurst()?3000:10000):0;};
inviteChannel?.addEventListener('message',event=>{const m=event.data;if(!m||m.tab===inviteTabId)return;if(m.type==='show'){if(inviteUi)inviteUi.close();return;} if(m.type==='changed'&&isFriendsRuntimeActive())_ui?.refresh?.();});
const onDirectFriendsChat = event => {
  const envelope = event?.detail;
  if (!envelope || envelope.senderId === _core?.identity?.friendId || envelope.recipientId !== _core?.identity?.friendId) return;
  if(!D.hidden && _ui?.getActiveChatFriendId?.()===envelope.senderId)_core?.wakeChat(envelope.senderId,900);
};
W.addEventListener('friends:chat-direct', onDirectFriendsChat);
const handlePushes = async items => {
  for (const push of items) {
    if (isStaleSessionPush(push)) continue;
    if (push.kind === 'GAME_INVITE_V2') { await showPrivateInvitePush(push); continue; }
    if (push.kind === 'CHAT_MESSAGE') {
      // Open dialog: wake the sync immediately (polling is already running while the chat is visible).
      if(!D.hidden && _core?.wakeChat(push.fromFriendId,0))continue;
      const pushKey = push.pushId || push.msgId || `${push.fromFriendId}:${push.createdAt || 0}`;
      if(shownChatPushes.has(pushKey))continue;
      shownChatPushes.add(pushKey);
      if(shownChatPushes.size>200)shownChatPushes.delete(shownChatPushes.values().next().value);
      const cachedName = chatNameCache.get(push.fromFriendId) || '';
      const name = cachedName || 'Друг';
      addUnread(push.fromFriendId, { name, text: 'Новое сообщение' });
      // Show the incoming dialog immediately; the profile name is filled in right after.
      showMailOverlay({ friendId: push.fromFriendId, name });
      void _core.markChatDelivered?.({ friendId: push.fromFriendId, msgId: push.msgId }).catch(() => null);
      if(!cachedName){
        void _core.getProfile(push.fromFriendId).then(prof=>{
          const resolved = prof?.displayName || '';
          if(!resolved)return;
          chatNameCache.set(push.fromFriendId, resolved);
          addUnread(push.fromFriendId, { name: resolved, text: 'Новое сообщение' });
          const card = D.getElementById('vf-mail-ov');
          if(card){ const el = card.querySelector('.vf-mail-from'); if(el) el.textContent = resolved; }
        }).catch(()=>null);
      }
      continue;
    }
    if (push.kind === 'VOICE_CALL') {
      let name = 'Друг';
      try {
        const prof = await _core.getProfile(push.fromFriendId);
        if (prof?.displayName) name = prof.displayName;
      } catch {}
      W.Modals?.choice?.({
        title: '📞 Входящий звонок',
        textHtml: `<b>${W.Utils?.escapeHtml?.(name) || name}</b> звонит вам.<br><br>Открыть голосовой чат?`,
        actions: [
          {
            key: 'answer',
            text: 'Ответить',
            primary: true,
            onClick: async () => {
              const room = await _core.getRoom(push.roomId, push.roomSecret).catch(() => null);
              if (!room?.room || room.room.status === 'closed') {
                W.NotificationSystem?.warning?.('Звонок уже завершён');
                return;
              }
              return openFriendsVoiceCall(push.fromFriendId, { callId: push.callId || push.pushId || '', roomId: push.roomId, roomSecret: push.roomSecret });
            }
          },
          { key: 'reject', text: 'Отклонить', onClick: () => {} }
        ]
      });
      continue;
    }
    if (push.kind === 'GAME_INVITE_ENDED') { W.NotificationSystem?.info?.(push.text || 'Приглашение закрыто'); continue; }
    if (push.kind === 'GAME_INVITE') {
      if(directInviteActive())continue;
      if (push.pushId && shownGameInvites.has(push.pushId)) continue;
      if (push.pushId) { shownGameInvites.add(push.pushId); if (shownGameInvites.size > 100) shownGameInvites.delete(shownGameInvites.values().next().value); }
      if (!W.Modals?.choice) {
        W.NotificationSystem?.warning?.('Приглашение в «Войну Сердец» получено. Откройте раздел «Друзья» повторно.');
        if (push.pushId) shownGameInvites.delete(push.pushId);
        throw new Error('game_invite_ui_unavailable');
      }
      const name = String(push.fromName || 'Друг'); // Never block the invitation on a profile request.
      traceFriends('invite_modal',{outcome:'shown'});
      const inviteModal = W.Modals?.choice?.({
        title: '🎮 Вызов на дуэль',
        textHtml: `<b>${W.Utils?.escapeHtml?.(name) || name}</b> приглашает вас в игру <b>Война Сердец</b>.<br><br>Рейтинговый бой, ставка 100 ♦.<br><span data-invite-countdown></span>`,
        actions: [
          {
            key: 'accept',
            text: 'Принять',
            primary: true,
            onClick: async () => {
              if (!push.joinToken) {
                W.NotificationSystem?.warning?.('Игровое приглашение уже устарело');
                return;
              }
              if (Date.now() >= Number(push.expiresAt)) { W.NotificationSystem?.warning?.('Время приглашения истекло'); return; }
              traceFriends('invite_accept',{outcome:'launch'});
              const u = new URL(W.location.href);
              u.searchParams.set('gcGame', push.gameId);
              u.searchParams.set('join', push.joinToken);
              u.searchParams.delete('gameInvite');
              u.searchParams.delete('openFriends');
              W.history.pushState(null, '', u.toString());
              const gamesKey = W.APP_CONFIG?.SPECIAL_GAMES_KEY || '__games__';
              if (W.AlbumsManager?.getCurrentAlbum?.() === gamesKey) W.dispatchEvent(new CustomEvent('games:join-request'));
              else await W.AlbumsManager?.loadAlbum?.(gamesKey);
              W.NotificationSystem?.info?.('Открываем комнату. Подключение ещё не подтверждено.');
            }
          },
          { key:'reject', text:'Отклонить', onClick:async()=>{
            traceFriends('invite_decline',{outcome:'sent'});
            try{await requestSocialAction('game_invite_decline',{joinToken:push.joinToken},{userInitiated:true});}
            catch(error){W.NotificationSystem?.warning?.('Не удалось отправить отказ');}
          }}
        ]
      });
      const updateCountdown=()=>{
        const left=Math.max(0,Math.ceil((Number(push.expiresAt)-Date.now())/1000));
        const label=inviteModal?.querySelector('[data-invite-countdown]');
        if(label)label.textContent=left>0?`Осталось ${Math.floor(left/60)}:${String(left%60).padStart(2,'0')}`:'Время приглашения истекло';
        const accept=inviteModal?.querySelector('[data-choice="accept"]');
        if(accept)accept.disabled=left<=0;
        return left;
      };
      updateCountdown();
      const clock=setInterval(()=>{if(!inviteModal?.isConnected || updateCountdown()<=0)clearInterval(clock);},1000);

    }
  }
};
const startPresenceHeartbeat = () => {
  clearTimeout(_heartbeatTimer);
  _heartbeatTimer = 0;
  if (D.hidden || !isFriendsRuntimeActive() || !_core?.isReady?.() || _heartbeatBusy) return;
  const intervalMs = 60000;
  const remainingMs = Math.max(0, intervalMs - (Date.now() - _lastHeartbeatAt));
  if (remainingMs > 0) {
    _heartbeatTimer = setTimeout(() => {
      _heartbeatTimer = 0;
      startPresenceHeartbeat();
    }, remainingMs);
    return;
  }
  _lastHeartbeatAt = Date.now();
  _heartbeatBusy = true;
  _core
    .heartbeat({ gameId: '', roomId: '' })
    .catch(() => null)
    .finally(() => {
      _heartbeatBusy = false;
      if (!D.hidden && isFriendsRuntimeActive()) startPresenceHeartbeat();
    });
};
const syncWebPushIfAllowed = async () => {
  if (!_core?.isReady?.() || !('Notification' in W) || W.Notification.permission !== 'granted') return;
  try {
    const mod = await import('../push/web-push.js');
    const previous = _webPushReady;
    const result = await mod.refreshExistingWebPushLease();
    _webPushReady = result?.ok === true && result?.reason !== 'subscription_missing';
    if (previous !== _webPushReady) {
      _ui?.refresh?.();
      if (isFriendsRuntimeActive()) startPushPolling();
    }
  } catch {}
};
let _inviteRecovery = null;
const recoverClickedGameInvite = async pushId => {
  if (_inviteRecovery) return _inviteRecovery;
  const id = String(pushId || '').trim();
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) return false;
  _inviteRecovery = (async () => {
    try {
      // Explicit user action. Exactly one read, no fast retry or bearer token in notification URL.
      traceFriends('invite_fetch',{outcome:'start'});
      const result = await requestSocialAction('push_poll', { deviceId: 'invite_click', pushId: id }, {userInitiated:true});
      const invite = (result.items || []).find(item => item.pushId === id && item.kind === 'GAME_INVITE');
      if (!invite) { W.NotificationSystem?.warning?.('Приглашение истекло. Попросите друга отправить новое.'); return false; }
      traceFriends('invite_fetch',{outcome:'ok'});
      await handlePushes([invite]);
      const url = new URL(W.location.href);
      if (url.searchParams.get('gameInvite') === id) {
        url.searchParams.delete('gameInvite'); W.history.replaceState(null, '', url.href);
      }
      return true;
    } catch (error) {
      const seconds = Math.max(1, Math.ceil(((Number(error?.retryAt) || Date.now() + 10000) - Date.now()) / 1000));
      W.NotificationSystem?.warning?.(`Приглашение не загружено. Повторите нажатие на уведомление через ${seconds} с.`);
      return false;
    }
  })();
  try { return await _inviteRecovery; } finally { _inviteRecovery = null; }
};
const recoverPendingPushes = async () => {
  if (D.hidden || !isFriendsRuntimeActive() || !_core?.isReady?.() || _pushBusy) return false;
  _pushBusy = true;
  try {
    const items = await _core.getPushes();
    _pushFails = 0;
    if (items.length) {
      await handlePushes(items);
      await _core.ackPushes(items.map(item => item.pushId).filter(Boolean));
    }
    return true;
  } catch {
    _pushFails++;
    return false;
  } finally {
    _pushBusy = false;
  }
};
const startPushPolling = () => {
  if (_pushTimer) return;
  const loop = async () => {
    _pushTimer = 0;
    if (D.hidden || !_core?.isReady?.()) return;
    if (!isFriendsRuntimeActive()) { _pushTimer=setTimeout(loop,60000); return; }
    // Видимая вкладка опрашивает инбокс заметно чаще: именно от этого зависит,
    // как быстро всплывёт модалка «Новое сообщение», если WebPush не донёс пуш.
    const intervalMs = _webPushReady ? 20000 : Math.min(60000, 20000 + _pushFails * 10000);
    const remainingMs = Math.max(0, intervalMs - (Date.now() - _lastPushPollAt));
    if (remainingMs > 0) {
      _pushTimer = setTimeout(loop, remainingMs);
      return;
    }
    _lastPushPollAt = Date.now();
    await recoverPendingPushes();
    if (D.hidden || !_core?.isReady?.()) return;
    const nextIntervalMs = _webPushReady ? 20000 : Math.min(60000, 20000 + _pushFails * 10000);
    _pushTimer = setTimeout(loop, nextIntervalMs);
  };
  loop();
};
export const issueSocialSession = async ({ force = false } = {}) => {
  const result = await getSocialSession({ force });
  _socialSessionRetryAt = 0;
  return result;
};
const applyIdentity = async () => {
  if (!_core) return;
  const prof = readYandexProfile();
  const url = new URL(W.location.href);
  const addId = url.searchParams.get('addFriend') || W.sessionStorage.getItem('pending_friend_id');
  const addKey = url.searchParams.get('key') || W.sessionStorage.getItem('pending_friend_key');
  if (!prof.active || !prof.yandexId) {
    _core.setIdentity({ friendId: '', yandexLinked: false });
    W.__vfIdentity = null;
    _lastFriendId = '';
    publishSessionAttention(null);if(_core)_core._gameRecoveryCache=null;
    stopFriendsBackgroundTasks();
    _ui?.refresh?.();
    renderUnauthorizedExperience();
    // Если есть инвайт, но юзер не авторизован - показываем окно и ждём входа
    if (addId && addKey && !W.sessionStorage.getItem('pending_friend_id')) {
      try {
        const info = await _core.getInviteInfo(addId, addKey);
        const inviterName = info?.fromProfile?.displayName || 'Пользователь';
        W.Modals?.choice?.({
          title: '👋 Заявка в друзья',
          textHtml: `<b>${W.Utils?.escapeHtml?.(inviterName)}</b> приглашает вас в друзья.<br><br>Авторизуйтесь через Яндекс Аккаунт, чтобы принять заявку.`,
          actions: [
            {
              key: 'login',
              text: 'Войти через Яндекс',
              primary: true,
              onClick: () => {
                W.sessionStorage.setItem('pending_friend_id', addId);
                W.sessionStorage.setItem('pending_friend_key', addKey);
                W.YandexAuth?.login?.();
              }
            },
            { key: 'cancel', text: 'Отмена', onClick: () => {} }
          ]
        });
      } catch (e) {
        W.NotificationSystem?.warning?.('Приглашение устарело или недействительно');
      }
      url.searchParams.delete('addFriend');
      url.searchParams.delete('key');
      W.history.replaceState(null, '', url.toString());
    }
    return;
  }
  let session;
  try {
    session = await issueSocialSession();
  } catch (error) {
    const message = String(error?.message || '');
    const status = Number(error?.status || 0);
    const authFailed = status === 401 || /oauth|required|expired|bad_social_session|account_changed/i.test(message);
    if (authFailed) {
      invalidateSocialSession();
    }
    const backoff = getSocialServerBackoffState();
    _socialSessionRetryAt = backoff.active ? backoff.retryAt : Date.now() + 30000;
    _core.setIdentity({ friendId: '', yandexLinked: false });
    W.__vfIdentity = null;
    stopFriendsBackgroundTasks();
    console.error('[Friends] social session failed:', error);
    renderFriendsServiceError(error);
    return false;
  }
  const id = _core.setIdentity({
    friendId: session.friendId,
    displayName: session.profile?.displayName || prof.displayName,
    avatar: session.profile?.avatarUrl || prof.avatar,
    yandexLinked: true,
    socialSession: session.socialSession,
    sessionExpiresAt: session.expiresAt,
    deviceStableId: localStorage.getItem('deviceStableId') || ''
  });
  W.__vfIdentity = { friendId: id.friendId, displayName: id.displayName, avatar: id.avatar, yandexLinked: true };
  renderAuthorizedExperience();
  if (id?.friendId && id.friendId !== _lastFriendId) {
    try {
      await _core.register();
      _lastFriendId = id.friendId;
      _core._gameRecoveryCache=null;void _core.getGameRecoveryState?.().catch(()=>{});
    } catch (error) {
      const message = String(error?.message || 'crypto_register_failed');
      console.error('[Friends] registration failed:', error);
      W.NotificationSystem?.warning?.(message.includes('chat_e2ee_disabled') ? 'Защищённый чат временно отключён на сервере' : 'Не удалось зарегистрировать устройство шифрования. Повторим при следующем открытии Friends');
    }
    // Если есть отложенный или URL инвайт — принимаем
    if (addId && addKey) {
      try {
        await _core.acceptInvite({ inviteId: addId, secret: addKey });
        W.NotificationSystem?.success?.('Друг успешно добавлен! 🤝');
      } catch (e) {
        const msg = e.message === 'self_friend_forbidden' ? 'Нельзя добавить в друзья самого себя' : 'Приглашение устарело или недействительно';
        W.NotificationSystem?.warning?.(msg);
      }
      W.sessionStorage.removeItem('pending_friend_id');
      W.sessionStorage.removeItem('pending_friend_key');
      url.searchParams.delete('addFriend');
      url.searchParams.delete('key');
      W.history.replaceState(null, '', url.toString());
    }
    _ui?.refresh?.({ force: true });
    resumeFriendsBackgroundTasks();
    syncWebPushIfAllowed();
    W.Vi3WebPush = { enable: () => import('../push/web-push.js').then(m => m.enableWebPush(_core)) };
  } else {
    _ui?.refresh?.();
  }
};
const enableWebPushFromUi = async () => {
  if (!_core?.isReady?.()) {
    W.NotificationSystem?.warning?.('Сначала войдите через Яндекс');
    return { ok: false, reason: 'friends_not_ready' };
  }
  try {
    const mod = await import('../push/web-push.js');
    const res = await mod.enableWebPush(_core);
    _webPushReady = !!res?.ok;
    _ui?.refresh?.({ force: true });
    return res;
  } catch (err) {
    return { ok: false, reason: err?.message || 'enable_failed' };
  }
};
const onGameInvite = async ({ friendId, gameId }) => {
  if(!_core?.isReady?.())await applyIdentity();
  const requestId=crypto.randomUUID?.()||`${Date.now()}_${Math.random()}`;
  const result=await _core.createGameInvite({toFriendId:friendId,gameId,requestId});
  if(!result?.ok||!result.invite)throw new Error(result?.reason||'Не удалось создать приглашение');
  trackDirectInvite(result.invite.id);
  inviteBroadcast('changed',{id:result.invite.id});
  await showPrivateInvite(result.invite);
  W.NotificationSystem?.success?.('Приватное приглашение отправлено');
};
export const getFriendsWebPushEnabled = () => !!_webPushReady;
export const enableFriendsWebPush = () => enableWebPushFromUi();
export const setFriendsEmbeddedActive = async ({ contextId = '', active = false } = {}) => {
  const id = String(contextId || '').trim();
  if (!id) throw new Error('friends_embed_context_required');
  if (active) {
    _embeddedFriendsContexts.add(id);
    await resumeFriendsBackgroundTasks();
  } else {
    _embeddedFriendsContexts.delete(id);
    if (!isFriendsRuntimeActive()) {
      stopFriendsBackgroundTasks();
    }
  }
  return { ok: true, active: _embeddedFriendsContexts.has(id), contexts: _embeddedFriendsContexts.size };
};
export const getFriendsCoreService = async () => {
  if (!_core) {
    const { FriendsCore } = await import(FRIENDS_CORE_URL);
    _core ||= new FriendsCore();
  }
  if (!_core.isReady()) {
    await applyIdentity();
  }
  if (!_core.isReady()) {
    throw new Error('friends_identity_required');
  }
  if (_core.identity?.friendId && _core.identity.friendId !== _lastFriendId) {
    await _core.register();
    _lastFriendId = _core.identity.friendId;
  }
  return _core;
};
const publishVoiceActivity = detail => {
  const state = { active: detail?.active === true, state: String(detail?.state || ''), friendId: String(detail?.friendId || ''), callId: String(detail?.callId || ''), updatedAt: Number(detail?.updatedAt || Date.now()) };
  W.__friendsVoiceActive = state.active;
  W.dispatchEvent(new CustomEvent('friends:voice-activity', { detail: state }));
};
export const mountFriendsBlock = async ({ container } = {}) => {
  if (!container) return false;
  _container = container;
  const [{ FriendsCore }, { mountFriendsUI }] = await Promise.all([import(FRIENDS_CORE_URL), import(FRIENDS_UI_URL)]);
  _core = _core || new FriendsCore();
  _core.onGameRecoveryState=publishSessionAttention;
  loadUnread();
  _ui = mountFriendsUI(container, _core, {
    onGameInvite,
    onRecoveryState:publishSessionAttention,
    onRecoveryAction:noteSessionAction,
    onPrivateInviteTerminal:inv=>{directInviteIntents.delete(inv.id);directInviteFastUntil.delete(inv.id);if(directInviteLock===inv.id)directInviteLock='';inviteUi?.close();},
    onRecoveryResume:async value=>{
      if(!value?.recovery?.canResume||!value?.draft)throw Error('game_resume_unavailable');
      // Existing game startup loads the cloud draft; ownership transfer remains behind «Продолжить».
      const url=new URL(W.location.href);['privateInvite','inviteRole','inviteFriend','join','gameInvite'].forEach(k=>url.searchParams.delete(k));url.searchParams.set('gcGame',value.recovery.gameId||'war_hearts');W.history.pushState(null,'',url.href);
      const key=W.APP_CONFIG?.SPECIAL_GAMES_KEY||'__games__';
      if(W.AlbumsManager?.getCurrentAlbum?.()===key)W.dispatchEvent(new CustomEvent('games:join-request'));else await W.AlbumsManager?.loadAlbum?.(key);
    },
    onRecoveryInvite:async(toFriendId,gameId)=>{const response=await _core.createGameInvite({toFriendId,gameId,requestId:crypto.randomUUID?.()||`retry_${Date.now()}`});await showPrivateInvite(response.invite);rememberDirectInvite(response.invite);},
    onPrivateInviteStart: startPrivateInvite,
    onPrivateInviteAccept: rememberDirectInvite,
    onEnableWebPush: enableWebPushFromUi,
    getWebPushEnabled: () => _webPushReady,
    getUnread: friendId => {
      const v = _unread[friendId];
      return Number(typeof v === 'object' ? v.count : v || 0);
    },
    onUnreadClick: friendId => openFriendsChat(friendId),
    onChatOpened: async friendId => {
      clearUnread(friendId, { refresh: false });
    },
    onVoiceStateChange: publishVoiceActivity
  });
  const clickedBeforeIdentity = new URL(W.location.href).searchParams.get('gameInvite');
  if (clickedBeforeIdentity) { try { await recoverPrivateGameInvite(clickedBeforeIdentity); } catch { if(!clickedBeforeIdentity.startsWith('pi_'))await recoverClickedGameInvite(clickedBeforeIdentity); } }
  await applyIdentity();
  const url = new URL(W.location.href);
  const chatWith = url.searchParams.get('chatWith');
  const voiceWith = url.searchParams.get('voiceWith');
  const clickedGameInvite = url.searchParams.get('gameInvite');
  if (clickedGameInvite) { try { await recoverPrivateGameInvite(clickedGameInvite); } catch { if(!clickedGameInvite.startsWith('pi_'))await recoverClickedGameInvite(clickedGameInvite); } }
  if (chatWith && _core?.isReady?.()) {
    setTimeout(() => openFriendsChat(chatWith), 350);
    url.searchParams.delete('chatWith');
    url.searchParams.delete('openFriends');
    W.history.replaceState(null, '', url.toString());
  }
  if (voiceWith && _core?.isReady?.()) {
    resumeFriendsBackgroundTasks();
    ['voiceWith', 'callId', 'openFriends'].forEach(key => url.searchParams.delete(key));
    W.history.replaceState(null, '', url.toString());
  }
  if (!_bound) {
    _bound = true;
    W.addEventListener('yandex:auth:changed', () => {
      applyIdentity().catch(() => {});
    });
    D.addEventListener('visibilitychange', () => {
      if (D.hidden) {
        stopFriendsBackgroundTasks();
        return;
      }
      if (_core?.isReady?.()) {
        resumeFriendsBackgroundTasks();
        // Вернулись на вкладку — сразу забираем накопившиеся пуши, не ждём таймер.
        void recoverPendingPushes();
        if (isFriendsSectionActive()) _ui?.refresh?.();
      }
    });
    W.addEventListener('album:changed', event => {
      const friendsKey = W.APP_CONFIG?.SPECIAL_FRIENDS_KEY || FRIENDS_KEY;
      if (event.detail?.key !== friendsKey && !_embeddedFriendsContexts.size) {
        if (_core?.isReady?.()) startPushPolling();
        else stopFriendsBackgroundTasks();
        return;
      }
      resumeFriendsBackgroundTasks();
      if (event.detail?.key === friendsKey) {
        _ui?.refresh?.();
      }
    });
    const onSwPushClick = async event => {
      const data = event.data || {};
      if(data.type==='PUSH_NOTIFICATION_DIALOG_QUERY'){
        const open=!D.hidden&&!!data.fromFriendId&&_ui?.getActiveChatFriendId?.()===data.fromFriendId;
        event.ports?.[0]?.postMessage({open});
        return;
      }
      if (data.type === 'PUSH_NOTIFICATION_RECEIVED') {
        if(data.kind==='CHAT_MESSAGE'&&!D.hidden&&_core?.isReady?.()&&data.fromFriendId){
          if (_ui?.getActiveChatFriendId?.() === data.fromFriendId) {
            _core.wakeChat(data.fromFriendId, 0);
          } else {
            // Foreground notification is an in-app toast/modal only, never a system push.
            const accepted = _ui?.pushIncomingChat?.({kind:'CHAT_MESSAGE',fromFriendId:data.fromFriendId,msgId:data.msgId,pushId:data.pushId,createdAt:data.createdAt});
            if (!accepted) void handlePushes([{kind:'CHAT_MESSAGE',fromFriendId:data.fromFriendId,msgId:data.msgId,pushId:data.pushId,createdAt:data.createdAt}]);
          }
          event.ports?.[0]?.postMessage({received:true});
          return;
        }
        if (data.kind === 'GAME_INVITE_V2') {
          if(D.hidden || !_core?.isReady?.())return;
          let id=String(data.inviteId||'');
          try {const url=new URL(data.url||W.location.href,W.location.href);if(url.origin===W.location.origin)id=id||url.searchParams.get('gameInvite')||'';}catch{}
          if(!/^pi_[A-Za-z0-9_-]+$/.test(id))return;
          event.ports?.[0]?.postMessage({received:true});
          await showPrivateInvitePush({inviteId:id});
          return;
        }
        if (['FRIENDS_CHANGED', 'FRIEND_ADDED', 'FRIEND_REMOVED'].includes(String(data.kind || ''))) {
          _core?.invalidateFriendsSnapshot?.(`webpush:${data.kind}`);
          if (isFriendsRuntimeActive()) _ui?.refresh?.({ force: true });
        }
        if (isFriendsRuntimeActive()) recoverPendingPushes().catch(() => null);
        return;
      }
      if (data.type !== 'PUSH_NOTIFICATION_CLICK') return;
      try {
        const url = new URL(data.url || W.location.href, W.location.href);
        const kind = String(data.kind || '');
        if (kind === 'CHAT_MESSAGE') {
          const friendId = url.searchParams.get('chatWith') || data.fromFriendId || '';
          if (friendId) await openFriendsChat(friendId);
          return;
        }
        if (kind === 'GAME_INVITE_V2') { const id=url.searchParams.get('gameInvite')||url.searchParams.get('privateInvite'); if(id){if(!isFriendsSectionActive())await W.AlbumsManager?.loadAlbum?.(W.APP_CONFIG?.SPECIAL_FRIENDS_KEY||FRIENDS_KEY);await recoverPrivateGameInvite(id);return;} }
        if (kind === 'GAME_INVITE') {
          const id = url.searchParams.get('gameInvite');
          if (id) { await recoverClickedGameInvite(id); return; }
        }
        if (kind === 'VOICE_CALL' || kind === 'GAME_INVITE') {
          const friendsKey = W.APP_CONFIG?.SPECIAL_FRIENDS_KEY || FRIENDS_KEY;
          if (!isFriendsSectionActive()) {
            await W.AlbumsManager?.loadAlbum?.(friendsKey);
          }
          await resumeFriendsBackgroundTasks();
          await recoverPendingPushes();
        }
      } catch {}
    };
    navigator.serviceWorker?.addEventListener?.('message', onSwPushClick);
    // Service-worker messages only; do not accept spoofed page/iframe invite navigation.

  }
  return true;
};
export default { mountFriendsBlock };

export const recoverPrivateGameInvite = async inviteId => {
  if(!_core){const {FriendsCore}=await import(FRIENDS_CORE_URL);_core=new FriendsCore();}
  await applyIdentity();if(!_core.isReady())return false;
  const result=await _core.getGameInvite(inviteId);return result?.invite?showPrivateInvite(result.invite):false;
};
export const recoverMusicGameInvite = async pushId => {
  if (!W.Modals?.choice) await import('../../ui/modals.js');
  return recoverClickedGameInvite(pushId);
};

export const createPrivateGameInvite = args => onGameInvite(args);
export const openPrivateGameInvite = result => startPrivateInvite(result);


let recoveryRefreshTimer=0;
W.addEventListener('game:activity',event=>{if(event.detail?.active!==false||!_core?.isReady?.())return;clearTimeout(recoveryRefreshTimer);recoveryRefreshTimer=setTimeout(()=>{if(!D.hidden)void _core.getGameRecoveryState({force:true}).catch(()=>{});},800);});
