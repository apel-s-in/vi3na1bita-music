import { clearGameDiagnostics, getGameDiagnostics, copyCloudUsageReport, downloadCloudUsageReport, getCloudUsageSnapshot, resetCloudUsage } from '../../core/cloud-usage-meter.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const bytes = value => window.Utils?.fmt?.bytes?.(Number(value || 0)) || `${Number(value || 0)} B`;
const rub = value => `${Number(value || 0).toLocaleString('ru-RU', { minimumFractionDigits: 6, maximumFractionDigits: 6 })} ₽`;

const renderFindings = rows => rows.length
  ? rows.map(item => `<li><b>${esc(item.action || item.code)}</b> · ${esc(item.message)}</li>`).join('')
  : '<li>В сохранённых наблюдениях явных аномалий нет; это не гарантия отсутствия утечек</li>';

export const renderConsoleSettingsSection = () => `<div class="settings-content" id="set-console"><section class="cloud-console" id="cloud-usage-console"></section></div>`;

export const bindConsoleSettingsSection = root => {
  const consoleRoot = root?.querySelector('#cloud-usage-console');
  if (!consoleRoot || consoleRoot._bound) return;
  consoleRoot._bound = true;

  let gameFilter = 'all';
  let paused = false;
  const render = () => {
    if (document.hidden || consoleRoot.closest('#set-console')?.offsetParent === null) return;
    if (paused) return;
    const openDetails = [...consoleRoot.querySelectorAll('details')].map(node => node.open);
    const snapshot = getCloudUsageSnapshot();
    const game = getGameDiagnostics();
    const lastError = game.events.filter(e => e.outcome === 'error').slice(-1)[0];
    const lifecycle = game.events.filter(e => e.stage === 'lifecycle').slice(-1)[0];
    const policy = game.events.filter(e => e.stage === 'signal_policy').slice(-1)[0];
    const advice = lastError?.code === 'wallet_payout_lock_missing'
      ? 'Выплата не подтверждена: нет блокировки ставки. Не сбрасывать кошелёк; нужна проверка escrow и операций матча.'
      : lastError?.status === 429 ? 'Ограничение запросов: проверьте cooldown и очередь; не нажимайте готовность многократно.'
      : lastError?.code === 'ranked_escrow_not_funded' ? 'Не подтверждены обе ставки. RPS не должен отправляться до funded.'
      : lastError?.code === 'ranked_rps_choice_unavailable' ? 'Сервер уже принял выбор RPS, но на странице нет его секрета. Новый commit не отправляется; отмените подготовку.'
      : 'Сопоставьте HTTP-код, безопасный код причины, этап матча и состояние DataChannel. Пустой код не означает отсутствие ошибки.';
    const activity = window.AppActivity?.getState?.() || {};
    const from = new Date(snapshot.observedFromAt).toLocaleString('ru-RU');
    const until = new Date(snapshot.observedUntilAt).toLocaleString('ru-RU');
    consoleRoot.innerHTML = `
      <div class="cloud-console-hero">
        <div><small>Сетевой режим</small><b>${activity.quiet ? 'ТИХИЙ' : activity.playing ? 'PLAYBACK' : 'АКТИВНЫЙ'}</b></div>
        <div><small>Наблюдаемых запросов</small><b>${snapshot.totals.networkCalls}</b></div>
        <div><small>Локальных cache hits</small><b>${snapshot.totals.cacheHits}</b></div>
        <div><small>Неизвестный размер</small><b>${snapshot.totals.unknownMediaOperations}</b></div>
        <div><small>Предотвращено</small><b>${snapshot.totals.suppressedAttempts}</b></div>
        <div><small>Ошибки</small><b>${snapshot.totals.errors}</b></div>
        <div><small>Измеренные байты ответа</small><b>${bytes(snapshot.totals.responseBytes)}</b></div>
        <div><small>Peak burst / 10 сек</small><b>${snapshot.diagnostics.peakBurst10s}</b></div>
      </div>
      <div class="cloud-console-hero">
        <div><small>YDB query</small><b>${snapshot.totals.queryCount}</b></div>
        <div><small>CAS attempts</small><b>${snapshot.totals.casAttempts}</b></div>
        <div><small>CAS conflicts</small><b>${snapshot.totals.casConflicts}</b></div>
        <div><small>Internal Web Push</small><b>${snapshot.totals.internalWebPushCalls}</b></div>
        <div><small>Server wall time</small><b>${Math.round(snapshot.totals.serverDurationMs)} мс</b></div>
        <div><small>Метаданные функций</small><b>${snapshot.diagnostics.metadataCoveragePct}%</b></div>
        <div><small>Max concurrent</small><b>${snapshot.diagnostics.maxInFlight}</b></div>
        <div><small>Обрезано событий</small><b>${snapshot.diagnostics.droppedEvents}</b></div>
      </div>
      <div class="cloud-console-cost">
        <span>Частичная оценка по сценарию тарифов — не счёт</span>
        <b>${rub(snapshot.totals.observedCostRub)}</b>
        <span>Проекция на 10 000 пользователей за то же окно с таким же поведением</span>
        <strong>${rub(snapshot.totals.projected10000Rub)}</strong>
      </div>
      <details class="cloud-console-unknown" open><summary>По разделам · оценка на 10 000 пользователей</summary>
        <div style="overflow-x:auto"><table><thead><tr><th>Раздел</th><th>₽ / 10 000</th><th>Доля цены</th><th>Вызовы</th><th>YDB query</th></tr></thead><tbody>
          ${(snapshot.categories||[]).map(g=>`<tr><td>${esc(g.label)}</td><td>${rub(g.projected10000Rub)}</td><td>${g.costSharePct.toFixed(1)}%</td><td>${g.calls}</td><td>${g.queryCount}</td></tr>`).join('')}
        </tbody></table></div><small>Одинаковое окно наблюдения и поведение. Стоимость YDB RU сюда не входит. Общие аккаунтные вызовы показаны отдельно; назначение статических ресурсов может быть неизвестно.</small>
      </details>
      <div class="cloud-console-note">Тарифы унаследованы и не подтверждены. Не включены YDB RU, вычисления функции, хранение, логи и часть внешнего трафика. Внешних обращений без цены: <b>${snapshot.totals.unpricedCalls}</b>. Экстраполяция не означает суточный или месячный счёт.</div>
      <div class="cloud-console-note">Скользящее окно: <b>${esc(from)}</b> — <b>${esc(until)}</b>. Всё старше 24 часов удаляется автоматически. Request/response body, OAuth token, social session, идентификаторы аккаунта и UID треков не сохраняются.</div>
      ${snapshot.diagnostics.truncated ? '<div class="cloud-console-note cloud-console-note--warn">Журнал достиг лимита 5000 событий. Агрегаты отражают только сохранённую часть суток; это само по себе может быть признаком request storm.</div>' : ''}
      <details class="cloud-console-unknown" open><summary>Автоматические диагностические находки</summary><ul>${renderFindings(snapshot.diagnostics.findings)}</ul></details>
      <details class="cloud-console-unknown"><summary>Что невозможно точно определить на устройстве</summary><ul>${snapshot.unknown.map(item => `<li>${esc(item)}</li>`).join('')}</ul></details>
      <div class="cloud-console-note cloud-console-note--warn">JSON-экспорт содержит безопасную хронологию, action patterns, initiator-файлы, quiet/hidden context, очереди и server metadata. Перед отправкой можно открыть файл обычным текстовым редактором.</div>
      <details class="cloud-console-unknown"><summary>Диагностика игрового моста: ${game.events.length} событий · ошибок ${game.errors} · вытеснено/ограничено ${game.dropped}</summary>
        <p>Отдельно от HTTP-ошибок. Локальный журнал за 24 часа, максимум 600 событий. Не полный журнал приложения. Входит в «Скачать JSON».</p>
        <p><b>Последний блокер:</b> ${esc(lastError?.action || 'не зафиксирован')} · HTTP ${esc(lastError?.status || '—')} · ${esc(lastError?.code || '—')}</p>
        <p>${esc(advice)}</p>
        <p>Матч: ${esc(lifecycle?.matchStatus || 'не наблюдался')} · ставка: ${esc(lifecycle?.economyStatus || 'не наблюдалась')} · на последнем ответе оставалось ${Math.ceil((lifecycle?.remainingMs || 0) / 1000)} с подготовки.</p>
        <p>Signaling: ${policy?.online ? 'polling остановлен, P2P открыт' : 'подключение/восстановление либо ещё нет событий'}. Ревизия: ${esc(game.events.slice(-1)[0]?.revision || 'нет')}.</p>
        <p>Сохранение: ${esc(game.retention)}. Диагностика не отправляет дополнительные сетевые запросы.</p>
        <ul>${renderFindings(game.findings || [])}</ul>
        <p><button type="button" class="om-btn" data-game-filter="all">Все</button> <button type="button" class="om-btn" data-game-filter="errors">Ошибки</button> <button type="button" class="om-btn" data-game-filter="transport">WebRTC</button> <button type="button" class="om-btn" data-game-pause>Пауза</button> <button type="button" class="om-btn" data-game-clear>Очистить игровой журнал</button></p>
        <p>Проверка риска: вывод экранируется; журнал содержит только разрешённые поля, без SDP, IP, токенов и содержимого сообщений. Отсутствие находок не подтверждает отсутствие уязвимостей.</p>
        <ul>${game.events.filter(e => gameFilter === 'all' || (gameFilter === 'errors' ? ['error','timeout'].includes(e.outcome) : e.stage === 'network_status')).slice(-100).map(item => `<li>${esc(new Date(item.at).toLocaleTimeString('ru-RU'))} · ${esc(item.stage)} · ${esc(item.action || item.label)} · ${esc(item.outcome)} HTTP ${esc(item.status)} ${esc(item.code)} · очередь ${esc(item.queueDepth)} · cooldown ${Math.ceil((item.retryInMs || 0) / 1000)} с · ${esc(item.peerState)} / ${esc(item.channelState)} · ICE ${esc(item.iceState)} · SDP ${esc(item.signalingState)} · recovery #${esc(item.recoveryGeneration)} · restart ${item.iceRestartInFlight ? "да" : "нет"} · канал ${Math.round((item.channelOpenDurationMs || 0) / 1000)} с</li>`).join('') || '<li>Событий пока нет. Откройте игру и повторите подключение после обновления всех компонентов.</li>'}</ul>
      </details>
      <div class="om-actions">
        <button type="button" class="om-btn om-btn--primary" data-cloud-console-export>Скачать JSON</button>
        <button type="button" class="om-btn om-btn--outline" data-cloud-console-copy>Копировать JSON</button>
      </div>
      <button type="button" class="om-btn om-btn--danger-outline om-fullw" data-cloud-console-reset>Сбросить суточное окно</button>
    `;
    consoleRoot.querySelectorAll('details').forEach((node, index) => { if (openDetails[index] !== undefined) node.open = openDetails[index]; });
  };

  consoleRoot.addEventListener('click', async event => {
    const filter = event.target.closest('[data-game-filter]');
    if (filter) { gameFilter = filter.dataset.gameFilter; paused = false; render(); return; }
    if (event.target.closest('[data-game-pause]')) { paused = !paused; event.target.textContent = paused ? 'Продолжить' : 'Пауза'; if (!paused) render(); return; }
    if (event.target.closest('[data-game-clear]')) { clearGameDiagnostics(); paused = false; render(); return; }
    const exportButton = event.target.closest('[data-cloud-console-export]');
    const copyButton = event.target.closest('[data-cloud-console-copy]');
    const resetButton = event.target.closest('[data-cloud-console-reset]');

    if (exportButton) {
      exportButton.disabled = true;
      try {
        await downloadCloudUsageReport();
        window.NotificationSystem?.success?.('JSON-отчёт подготовлен');
      } catch (error) {
        window.NotificationSystem?.error?.(`Экспорт не выполнен: ${error?.message || 'ошибка'}`);
      } finally {
        exportButton.disabled = false;
      }
      return;
    }

    if (copyButton) {
      copyButton.disabled = true;
      try {
        await copyCloudUsageReport();
        window.NotificationSystem?.success?.('JSON скопирован в буфер');
      } catch (error) {
        window.NotificationSystem?.error?.(`Не удалось скопировать: ${error?.message || 'ошибка'}`);
      } finally {
        copyButton.disabled = false;
      }
      return;
    }

    if (resetButton) {
      resetCloudUsage();
      render();
    }
  });

  let renderTimer = 0;
  const scheduleRender = () => {
    if (renderTimer || document.hidden || consoleRoot.closest('#set-console')?.offsetParent === null) return;
    renderTimer = setTimeout(() => {
      renderTimer = 0;
      if (consoleRoot.isConnected) render();
    }, 1000);
  };
  const controller = new AbortController();
  const observer = new MutationObserver(records => {
    if (records.every(record => consoleRoot.contains(record.target))) return;
    if (consoleRoot.isConnected) { scheduleRender(); return; }
    clearTimeout(renderTimer);
    controller.abort();
    observer.disconnect();
  });
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'] });
  document.addEventListener('visibilitychange', scheduleRender, { signal: controller.signal });
  window.addEventListener('cloud-usage:updated', scheduleRender, { signal: controller.signal });
  window.addEventListener('app:activity-mode', scheduleRender, { signal: controller.signal });
  render();
};

export default { renderConsoleSettingsSection, bindConsoleSettingsSection };
