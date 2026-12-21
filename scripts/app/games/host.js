import { requestSocialAction } from '../../core/social-session.js';
import { createGameBridgeHost } from './bridge-host.js?rev=20261216-wake-recovery-1';
const W = window;
const esc = s => W.Utils?.escapeHtml?.(String(s || '')) || String(s || '');
const fallbackConfig = { status: 'off', enterEnabled: false, title: 'Зал Витрины', eyebrow: 'Game Center', message: 'Раздел временно недоступен.', disabledReason: 'Вход закрыт.', buttonText: 'Войти', roomUrl: './Games/index.html', revision: 'fallback', bridgeVersion: 1 };
const GAME_URL_PARAMS = Object.freeze(['gcGame', 'game', 'inviteFriend', 'privateInvite', 'inviteRole', 'join', 'room', 'key', 'secret']);
const clearGameUrlParams = ({ replace = true } = {}) => {
  const url = new URL(W.location.href);
  let changed = false;
  GAME_URL_PARAMS.forEach(key => {
    if (!url.searchParams.has(key)) return;
    url.searchParams.delete(key);
    changed = true;
  });
  if (changed && replace) {
    W.history.replaceState(null, '', url.toString());
  }
  return changed;
};
const loadConfig = async () => {
  try {
    const m = await import(`./config.js?gc-hard=${Date.now()}`);
    return m.normalizeGameCenterSwitch?.(m.GAME_CENTER_SWITCH || m.default) || m.default || fallbackConfig;
  } catch {
    return fallbackConfig;
  }
};
const getInviteParams = () => {
  const params = new URLSearchParams(W.location.search);
  const gcGame = params.get('gcGame') || params.get('game') || '';
  const joinToken = params.get('join') || '';
  const inviteFriend = params.get('inviteFriend') || '';
  const privateInvite = params.get('privateInvite') || '';
  const inviteRole = params.get('inviteRole') || '';
  return { hasPrivateInvite: gcGame === 'war_hearts' && !!privateInvite, privateInvite, inviteRole, hasInvite: gcGame === 'war_hearts' && !!joinToken, isSendingInvite: gcGame === 'war_hearts' && !!inviteFriend, gcGame, joinToken, inviteFriend };
};
const makeRoomUrl = cfg => {
  const url = new URL(String(cfg.roomUrl || './Games/index.html'), W.location.href);
  const invite = getInviteParams();
  url.searchParams.set('bridge', '1');
  url.searchParams.set('rev', cfg.revision || 'dev');
  if (invite.hasPrivateInvite) {
    url.searchParams.set('gcGame',invite.gcGame);url.searchParams.set('privateInvite',invite.privateInvite);url.searchParams.set('inviteRole',invite.inviteRole);
  } else if (invite.hasInvite) {
    url.searchParams.set('gcGame', invite.gcGame);
    url.searchParams.set('join', invite.joinToken);
  } else if (invite.isSendingInvite) {
    url.searchParams.set('gcGame', invite.gcGame);
    url.searchParams.set('inviteFriend', invite.inviteFriend);
  }
  return url.toString();
};
const render = ({ cfg, mounted = false } = {}) => {
  const canEnter = (cfg.status === 'on' && cfg.enterEnabled) || getInviteParams().hasPrivateInvite || getInviteParams().hasInvite;
  const invite = getInviteParams();
  const buttonText = invite.hasPrivateInvite ? (invite.inviteRole==='host'?'Начать игру':'Подключиться к игре') : invite.hasInvite ? 'Принять приглашение' : invite.isSendingInvite ? 'Запустить и пригласить' : esc(cfg.buttonText);
  const message = invite.hasPrivateInvite ? (invite.inviteRole==='host'?'Друг подтвердил приглашение. Начните игру.':'Отправитель подтвердил игру. Подключайтесь.') : invite.hasInvite ? 'Вас пригласили в сетевую игру. Можно войти как гость или авторизоваться, чтобы позже сохранять прогресс.' : invite.isSendingInvite ? 'Запустите игру, чтобы отправить вызов.' : esc(cfg.message);
  return `<section class="gc-host" data-gc-status="${esc(cfg.status)}">
      <div class="gc-panel">
        <div class="gc-panel-kicker">${esc(cfg.eyebrow)}</div>
        <div class="gc-panel-title">${esc(cfg.title)}</div>
        <div class="gc-panel-text">${message}</div>
        ${!canEnter ? `<div class="gc-panel-note">${esc(cfg.disabledReason)}</div>` : ''}
        <button class="gc-enter-btn" type="button" data-gc-enter ${canEnter ? '' : 'disabled'}>${mounted ? 'Комната открыта' : buttonText}</button>
        ${(invite.hasInvite||invite.hasPrivateInvite) && !mounted ? `<button class="gc-enter-btn" type="button" data-gc-decline style="background:transparent; border:1px solid rgba(255,49,89,0.4); color:#ff3159; box-shadow:none; margin-top:8px;">Убрать приглашение</button>` : ''}
        <div class="gc-devline">rev: ${esc(cfg.revision)} · bridge v${Number(cfg.bridgeVersion || 1)}</div>
      </div>
      <div class="gc-frame-wrap" id="gc-frame-wrap" hidden></div>
    </section>`;
};
export const renderGameCenterHost = async ({ container } = {}) => {
  if (!container) return false;
  const cfg = await loadConfig();
  const launch=getInviteParams();
  if(launch.hasPrivateInvite){
    try{const r=await requestSocialAction('game_invite_get_v2',{inviteId:launch.privateInvite},{userInitiated:true});
      if(!r.invite||['completed','expired','cancelled','declined'].includes(r.invite.status)){clearGameUrlParams();}
    }catch(error){if(/not_found|room_closed/.test(error.message))clearGameUrlParams();}
  }
  try {
    const { shardWallet } = await import('../shards/wallet-service.js');
    await shardWallet.refresh();
  } catch {}
  let bridge = null;
  container.innerHTML = render({ cfg });
  const btn = container.querySelector('[data-gc-enter]');
  const declineBtn = container.querySelector('[data-gc-decline]');
  const frameWrap = container.querySelector('#gc-frame-wrap');
  declineBtn?.addEventListener('click', () => {
    clearGameUrlParams();
    renderGameCenterHost({ container });
  });
  const mountGameCenter = () => {
    if (btn?.disabled || !frameWrap) return;
    const host = container.querySelector('.gc-host');
    const panel = container.querySelector('.gc-panel');
    const invite = getInviteParams();
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Открываем...';
    }
    host?.classList.add('is-mounted');
    W.__gameActivity = { active: true, state: 'active', gameId: invite.gcGame || 'game_center', updatedAt: Date.now() };
    W.dispatchEvent(new CustomEvent('game:activity', { detail: { ...W.__gameActivity } }));
    if (panel) panel.hidden = true;
    frameWrap.hidden = false;
    frameWrap.innerHTML = `
        <div class="gc-launch-cover">
          <div class="gc-launch-logo">💔</div>
          <b>${invite.hasPrivateInvite ? 'Открываем приватное приглашение' : invite.hasInvite ? 'Подключаемся к вызову' : invite.isSendingInvite ? 'Готовим приглашение' : 'Открываем Зал Витрины'}</b>
          <span>Соединение будет настроено автоматически...</span>
          <div class="gc-cover-actions" style="display:none;gap:8px;margin-top:6px;pointer-events:auto">
            <button type="button" data-gc-cover-retry style="padding:10px 18px;border-radius:12px;border:1px solid #ffffff33;background:#ffffff11;color:#fff;font-weight:800;cursor:pointer">Повторить</button>
            <button type="button" data-gc-cover-cancel style="padding:10px 18px;border-radius:12px;border:1px solid #ffffff33;background:#ffffff11;color:#fff;font-weight:800;cursor:pointer">Закрыть</button>
          </div>
        </div>
        <iframe class="gc-frame" title="Game Center" src="${esc(makeRoomUrl(cfg))}" sandbox="allow-scripts allow-forms allow-popups" allow="fullscreen" allowfullscreen referrerpolicy="no-referrer"></iframe>
      `;
    const iframe = frameWrap.querySelector('iframe');
    // Страховка от зависшего экрана запуска: если игра не ответила (не загрузилась, ошибка в app.js, сеть),
    // через 8 секунд показываем «Повторить» и «Закрыть», чтобы окно нельзя было «не закрыть, не отменить».
    const coverNode = frameWrap.querySelector('.gc-launch-cover');
    const coverActions = coverNode?.querySelector('.gc-cover-actions');
    let coverTimer = 0;
    const armCoverTimeout = () => {
      clearTimeout(coverTimer);
      coverTimer = setTimeout(() => {
        if (!coverNode || !coverNode.isConnected) return;
        if (coverActions) coverActions.style.display = 'flex';
        const span = coverNode.querySelector('span');
        if (span) span.textContent = 'Игра не открылась за 8 секунд. Нажмите «Повторить» или закройте окно.';
      }, 8000);
    };
    armCoverTimeout();
    coverNode?.querySelector('[data-gc-cover-retry]')?.addEventListener('click', () => {
      if (coverActions) coverActions.style.display = 'none';
      const span = coverNode.querySelector('span');
      if (span) span.textContent = 'Соединение будет настроено автоматически...';
      armCoverTimeout();
      if (iframe) iframe.src = makeRoomUrl(cfg);
    });
    coverNode?.querySelector('[data-gc-cover-cancel]')?.addEventListener('click', () => {
      clearTimeout(coverTimer);
      bridge?.destroy?.(); bridge = null;
      try { clearGameUrlParams(); } catch {}
      frameWrap.hidden = true; frameWrap.innerHTML = '';
      host?.classList.remove('is-mounted');
      if (panel) panel.hidden = false;
      if (btn) { btn.disabled = false; btn.textContent = esc(cfg.buttonText); }
      W.__gameActivity = { active: false, state: 'closed', gameId: invite.gcGame || 'game_center', updatedAt: Date.now() };
      W.dispatchEvent(new CustomEvent('game:activity', { detail: { ...W.__gameActivity } }));
    });
    // Сразу стираем параметр из родительского URL, чтобы при обновлении страницы (F5) не отправить дубль-вызов
    if (invite.hasInvite || invite.isSendingInvite || invite.hasPrivateInvite) {
      clearGameUrlParams();declineBtn?.remove();
      const message=container.querySelector('.gc-panel-text');if(message)message.textContent=cfg.message;
    }
    iframe?.addEventListener(
      'load',
      () => {
        if (!invite.hasPrivateInvite) { clearTimeout(coverTimer); frameWrap.querySelector('.gc-launch-cover')?.remove(); }
      },
      { once: true }
    );
    bridge?.destroy?.();
    bridge = createGameBridgeHost({
      iframe,
      config: cfg,
      onState: st => {
        if (st?.state === 'game_visible') { clearTimeout(coverTimer); frameWrap.querySelector('.gc-launch-cover')?.remove(); }
        if (st?.state === 'closed_by_game') {
          clearGameUrlParams();
          declineBtn?.remove();
          const message=container.querySelector('.gc-panel-text');if(message)message.textContent=cfg.message;
          bridge?.destroy?.();
          bridge = null;
          try {
            clearGameUrlParams();
          } catch {}
          try {
            W.eventLogger?.log?.('FEATURE_USED', 'global', { feature: 'game_center_exit', revision: cfg.revision });
            W.dispatchEvent(new CustomEvent('analytics:forceFlush'));
          } catch {}
          frameWrap.hidden = true;
          frameWrap.innerHTML = '';
          host?.classList.remove('is-mounted');
          if (panel) panel.hidden = false;
          btn.disabled = false;
          btn.textContent = getInviteParams().hasPrivateInvite ? (getInviteParams().inviteRole==='host'?'Начать игру':'Подключиться к игре') : getInviteParams().hasInvite ? 'Принять приглашение' : esc(cfg.buttonText);
          // Если хост был перенесен в body при сворачивании, удаляем его
          if (host && host.parentElement === document.body) {
            host.remove();
          }
        }
      }
    });
    try {
      W.eventLogger?.log?.('FEATURE_USED', 'global', { feature: 'game_center_enter', revision: cfg.revision });
      W.dispatchEvent(new CustomEvent('analytics:forceFlush'));
    } catch {}
    if (btn) btn.textContent = 'Комната открыта';
  };
  if (W.__gcJoinRequestHandler) W.removeEventListener('games:join-request', W.__gcJoinRequestHandler);
  W.__gcJoinRequestHandler = () => {
    if (!container.isConnected || !(getInviteParams().hasInvite || getInviteParams().hasPrivateInvite)) return;
    bridge?.destroy?.(); bridge = null;
    if (btn) btn.disabled = false;
    mountGameCenter();
  };
  W.addEventListener('games:join-request', W.__gcJoinRequestHandler);
  btn?.addEventListener('click', mountGameCenter);
  const invite = getInviteParams();
  if (invite.hasInvite || invite.isSendingInvite || invite.hasPrivateInvite) {
    setTimeout(mountGameCenter, 80);
  }
  return true;
};
export default { renderGameCenterHost };

