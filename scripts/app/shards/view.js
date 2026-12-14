import { shardWallet } from './wallet-service.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]));
const money = value => Number(value || 0).toLocaleString('ru-RU');
const date = value => new Date(Number(value)).toLocaleString('ru-RU');
const errorText = error => ({
  wallet_insufficient_shards: 'Недостаточно доступных осколков.',
  wallet_quote_expired: 'Предложение обновилось. Обновите кошелёк и подтвердите актуальную цену.',
  wallet_quote_invalid: 'Предложение недействительно. Обновите кошелёк.',
  wallet_confirmation_required: 'Обновите приложение и подтвердите покупку.',
  wallet_refund_expired: 'Час для возврата уже истёк.',
  wallet_purchase_not_found: 'Нет подтверждённой покупки для возврата.',
  wallet_operation_pending: 'Дождитесь завершения текущей операции.',
  wallet_account_changed: 'Аккаунт изменился. Откройте кошелёк заново.'
}[error?.message] || 'Операция не подтверждена. Проверьте связь и обновите кошелёк перед повтором.');

// Focus starts on cancel; opening/closing the dialog never makes a purchase.
const confirmOperation = ({ title, textHtml, confirmText }) => new Promise(resolve => {
  if (!window.Modals?.open) return resolve(false);
  let settled = false;
  const finish = value => { if (!settled) { settled = true; resolve(value); } };
  const modal = window.Modals.open({ title, maxWidth: 420, onClose: () => finish(false),
    bodyHtml: `<div class="modal-confirm-text">${textHtml}</div><div class="om-actions">
      <button type="button" class="modal-action-btn modal-confirm-btn" data-wallet-cancel>Отмена</button>
      <button type="button" class="modal-action-btn online modal-confirm-btn" data-wallet-confirm>${esc(confirmText)}</button></div>` });
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', title);
  modal.addEventListener('click', event => {
    if (event.target.closest('[data-wallet-cancel]')) { finish(false); modal.remove(); }
    if (event.target.closest('[data-wallet-confirm]')) { finish(true); modal.remove(); }
  });
  modal.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const buttons = [...modal.querySelectorAll('button:not(:disabled)')];
    const first = buttons[0], last = buttons[buttons.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  });
  modal.querySelector('[data-wallet-cancel]')?.focus();
});

const renderHistory = wallet => {
  const catalog = new Map(shardWallet.getCatalog().map(item => [item.id, item]));
  const labels = { grant: 'Бонус за регистрацию', achievement_grant: 'Награда за достижение',
    loyalty_grant: 'Бонус преданности', avatar_purchase: 'Покупка аватара', avatar_refund: 'Возврат аватара',
    stake: 'Осколки заблокированы для игры', refund: 'Блокировка ставки снята', payout: 'Расчёт игровой ставки' };
  return (wallet.history || []).slice(0, 300).map(entry => {
    const item = catalog.get(entry.matchId);
    const positive = ['grant', 'achievement_grant', 'loyalty_grant', 'avatar_refund'].includes(entry.kind);
    const delta = entry.delta ?? (positive ? entry.amount : entry.kind === 'avatar_purchase' ? -entry.amount : null);
    const amount = ['stake','refund'].includes(entry.kind) ? `${money(entry.amount)} ♦ · ${entry.kind === 'stake' ? 'резерв' : 'освобождено'}` : delta == null ? `${money(entry.amount)} ♦ · ${entry.kind === 'payout' ? 'расчёт' : 'резерв'}` : `${delta > 0 ? '+' : ''}${money(delta)} ♦`;
    return `<li class="shards-history-row"><div><b>${esc(labels[entry.kind] || 'Операция кошелька')}${item ? ` · ${esc(item.title)}` : ''}</b>
      <small><time datetime="${new Date(Number(entry.at) || 0).toISOString()}">${esc(date(entry.at))}</time></small>
      <small class="shards-operation-id">${esc(entry.id)}</small></div><strong>${esc(amount)}</strong></li>`;
  }).join('') || '<li class="shards-note">Сохранённых операций пока нет.</li>';
};

const serverRewardMap = () =>
  new Map(
    (
      window.ListeningReceipts
        ?.getRewardCatalog?.() || []
    ).map(item => [
      String(item?.id || ''),
      item
    ])
  );

const nearestAchievements = () => {
  const rewards = serverRewardMap();

  return (window.achievementEngine?.achievements || [])
    .filter(item =>
      !item.isUnlocked &&
      !item.isHidden &&
      item.progress &&
      rewards.has(String(item.id || ''))
    )
    .map(item => ({
      ...item,
      shardReward: Number(
        rewards.get(String(item.id || ''))?.amount || 0
      )
    }))
    .sort((a, b) =>
      Number(b.progress?.pct || 0) -
      Number(a.progress?.pct || 0)
    )
    .slice(0, 3);
};

const renderAchievements = () => {
  const items = nearestAchievements();

  if (!items.length) {
    return `
      <div class="shards-empty">
        Ближайшие музыкальные достижения пока недоступны.
      </div>
    `;
  }

  return items.map(item => `
    <div class="shards-achievement">
      <span class="shards-achievement-icon">
        ${esc(item.icon)}
      </span>
      <div class="shards-achievement-info">
        <b>${esc(item.name)}</b>
        <small>${esc(item.short)}</small>
        <div class="shards-achievement-progress">
          <i style="width:${Math.max(
            0,
            Math.min(100, Number(item.progress?.pct || 0))
          )}%"></i>
        </div>
      </div>
      <strong>
        +${Number(item.shardReward || 0)} ♦
        <small>после проверки</small>
      </strong>
    </div>
  `).join('');
};

const openInsufficientModal = (item, wallet) => {
  window.Modals?.open?.({
    title: 'Недостаточно Осколков',
    maxWidth: 400,
    bodyHtml: `
      <div class="shards-modal-note">
        Для покупки «<b>${esc(item.title)}</b>» требуется
        <b>${Number(item.price || 0)} ♦</b>.<br><br>
        Доступно: <b>${Number(wallet.spendable || 0)} ♦</b>.
        Новые музыкальные награды появятся после
        серверного подтверждения достижения.
      </div>
      <div class="shards-achievements">
        ${renderAchievements()}
      </div>
    `
  });
};

export const loadShardsView = async ctx => {
  ctx.renderAlbumTitle('♦ ОСКОЛКИ ♦', 'shards');

  const cover = document.getElementById('cover-wrap');
  if (cover) cover.style.display = 'none';

  window.GalleryManager?.clear?.();

  const root = document.getElementById('track-list');
  if (!root) return;

  if (!shardWallet.isAuthorized()) {
    root.innerHTML = `
      <div class="shards-empty">
        <b>🔒 Осколки доступны после входа через Яндекс</b>
        <span>
          Авторизация нужна для серверного кошелька,
          покупок и будущих рейтинговых ставок.
        </span>
      </div>
    `;
    return;
  }

  root.innerHTML = `
    <div class="shards-loading">
      Загружаем кошелёк...
    </div>
  `;

  let busy = false;
  const render = () => {
    const wallet = shardWallet.getSnapshot();
    const owned = new Set(wallet.purchasedAvatarIds || []);

    root.innerHTML = `
      <section class="shards-view">
        <div class="shards-wallet-card">
          <span class="shards-wallet-icon">♦</span>
          <div>
            <small>Кошелёк Осколков</small>
            <b>${Number(wallet.shards || 0)}</b>
            <span>
              Доступно: ${Number(wallet.spendable || 0)}
              · Заблокировано: ${Number(wallet.locked || 0)}
            </span>
            <span>Начислено: ${money(wallet.earned)} · Потрачено с учётом возвратов: ${money(wallet.spent)}</span>
          </div>
        </div>

        <div class="shards-note">
          За регистрацию через Яндекс начисляется
          <b>100 Осколков</b>.
          Размер каждой награды задаётся
          <b>серверным каталогом достижений</b>.
          Награда зачисляется после серверной проверки
          и не может быть повторно получена через restore
          или другое устройство.
        </div>

        <h2 class="shards-section-title">
          Магазин аватаров
        </h2>

        <div class="shards-shop">
          ${shardWallet.getCatalog().length ? '' : '<div class="shards-note">Каталог не загрузился. Нажмите «Обновить кошелёк».</div>'}
          ${shardWallet.getCatalog().map(item => `
            <button
              class="shards-product ${owned.has(item.id) ? 'is-owned' : ''}"
              type="button"
              data-shard-item="${esc(item.id)}"
            >
              <span>${esc(item.avatar)}</span>
              <b>${esc(item.title)}</b>
              <small>
                ${owned.has(item.id)
                  ? 'Куплено'
                  : `${Number(item.price || 0)} ♦`}
              </small>
            </button>
          `).join('')}
        </div>

        <div class="shards-note">Покупка спишет осколки только после подтверждения. Новый аватар можно вернуть в течение часа с момента покупки.</div>
        ${(wallet.purchases || []).filter(purchase => !purchase.refundedAt && owned.has(purchase.itemId)).map(purchase => {
          const item = shardWallet.getCatalog().find(row => row.id === purchase.itemId);
          return `<div class="shards-refund-row"><span>${esc(item?.avatar || '')} ${esc(item?.title || purchase.itemId)}<small>Возврат до ${esc(date(purchase.refundableUntil))}</small></span>
            <button type="button" class="modal-action-btn" data-shard-refund="${esc(purchase.purchaseId)}" ${Date.now() >= purchase.refundableUntil ? 'disabled' : ''}>Вернуть ${money(purchase.amount)} ♦</button></div>`;
        }).join('')}
        <div class="shards-history-heading"><h2 class="shards-section-title">История операций</h2>
          <button type="button" class="modal-action-btn" data-wallet-refresh>Обновить кошелёк</button></div>
        <p class="shards-note">Последние 300 сохранённых операций. Покупки до обновления не содержат даты и суммы: их подробности и срок возврата восстановить нельзя.</p>
        <ol class="shards-history" aria-label="История операций">${renderHistory(wallet)}</ol>

        <h2 class="shards-section-title">
          Ближайшие достижения
        </h2>

        <div class="shards-achievements">
          ${renderAchievements()}
        </div>
      </section>
    `;

    const run = async operation => {
      if (busy) return;
      busy = true;
      root.querySelectorAll('button').forEach(button => { button.disabled = true; });
      try { await operation(); }
      catch (error) { window.NotificationSystem?.error?.(errorText(error)); }
      finally { busy = false; if (root.querySelector('.shards-view')) render(); }
    };
    root.querySelector('[data-wallet-refresh]')?.addEventListener('click', () => run(() => shardWallet.refresh({ force: true })));
    root.querySelectorAll('[data-shard-item]').forEach(button => {
      button.addEventListener('click', () => run(async () => {
        const item = shardWallet.getCatalog().find(row => row.id === button.dataset.shardItem);
        if (!item || shardWallet.getSnapshot().purchasedAvatarIds.includes(item.id)) return;
        const current = shardWallet.getSnapshot();
        if (Number(current.spendable) < Number(item.price)) return openInsufficientModal(item, current);
        if (!await confirmOperation({ title: 'Купить аватар?', confirmText: `Купить за ${money(item.price)} ♦`,
          textHtml: `<p>${esc(item.avatar)} <b>${esc(item.title)}</b></p><p>Будет списано <b>${money(item.price)} ♦</b>.<br>Доступно сейчас: ${money(current.spendable)} ♦.<br>После покупки: ${money(current.spendable - item.price)} ♦.</p><p>Вернуть аватар и всю списанную сумму можно в течение часа. При возврате аватар станет недоступен.</p>` })) return;
        const result = await shardWallet.purchaseAvatar(item, { confirmed: true });
        if (result.refunded) window.NotificationSystem?.info?.('Эта покупка уже возвращена. Осколки не списаны.');
        else window.NotificationSystem?.success?.(result.duplicate ? 'Аватар уже куплен. Повторного списания нет.' : `${item.avatar} Аватар куплен за ${money(item.price)} ♦`);
      }));
    });
    root.querySelectorAll('[data-shard-refund]').forEach(button => {
      button.addEventListener('click', () => run(async () => {
        const purchase = shardWallet.getSnapshot().purchases.find(row => row.purchaseId === button.dataset.shardRefund);
        if (!purchase) return;
        if (!await confirmOperation({ title: 'Вернуть аватар?', confirmText: `Вернуть ${money(purchase.amount)} ♦`,
          textHtml: `<p>На кошелёк вернётся <b>${money(purchase.amount)} ♦</b>. Аватар удалится из купленных. Если он выбран в профиле, приложение заменит его обычным аватаром.</p>` })) return;
        const result = await shardWallet.refundAvatar(purchase, { confirmed: true });
        window.NotificationSystem?.success?.(result.duplicate ? 'Возврат уже выполнен. Повторного начисления нет.' : `Возвращено ${money(purchase.amount)} ♦`);
      }));
    });
  };

  try {
    await window.ListeningReceipts?.refreshStatus?.().catch(() => null);
    await shardWallet.refresh();
    render();
  } catch (error) {
    root.innerHTML = `
      <div class="shards-empty">
        Не удалось загрузить кошелёк:
        ${esc(error?.message || 'wallet_unavailable')}
      </div>
    `;
  }
};

export default { loadShardsView };
