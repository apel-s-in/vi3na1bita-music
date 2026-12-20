import { importYdbServerCosts, getYdbServerCosts, clearYdbServerCosts } from '../../core/ydb-server-cost-import.js';
import { clearGameDiagnostics, getGameDiagnostics, copyCloudUsageReport, downloadCloudUsageReport, getCloudUsageSnapshot, resetCloudUsage } from '../../core/cloud-usage-meter.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const bytes = value => window.Utils?.fmt?.bytes?.(Number(value || 0)) || `${Number(value || 0)} B`;
const rub = value => value == null || !Number.isFinite(Number(value)) ? 'неизвестно' : `${(Math.ceil(Math.max(0,Number(value))*1e6)/1e6).toLocaleString('ru-RU', { minimumFractionDigits: 6, maximumFractionDigits: 6 })} ₽`;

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
    const measure=snapshot.measurement;
    const top = measure.top5 || [];
    consoleRoot.innerHTML = `
      <section class="cloud-console-card cloud-console-clean">
        <header><h3>Диагностика за последние 24 часа</h3><small>Сбор идёт автоматически · ${esc(snapshot.deviceLabel || 'устройство')} · сервер: ${esc([...new Set(snapshot.recent.map(e=>e.serverUsage?.serverBuild).filter(Boolean))].join(', ') || 'не указан')}</small></header>
        <div class="cloud-console-summary"><b>${Number(snapshot.totals.ydbConsumedRu || 0).toFixed(0)} RU</b><span>${snapshot.totals.calls} обращений</span><span>${bytes(snapshot.totals.responseBytes)} ответов</span><span>${measure.activeMinutes} минут с обращениями</span></div>
        <h4>Топ-5 действий по RU</h4>
        <table><thead><tr><th>Действие</th><th>Вызовы</th><th>RU</th><th>p50 / p95 / max, мс</th></tr></thead><tbody>${top.map(x=>`<tr><td>${esc(x.action)}</td><td>${x.calls}</td><td>${Number(x.ru||0).toFixed(0)}</td><td>${x.latencyMs?.p50 ?? 0} / ${x.latencyMs?.p95 ?? 0} / ${x.latencyMs?.max ?? 0}</td></tr>`).join('') || '<tr><td colspan="4">Пока нет обращений</td></tr>'}</tbody></table>
        <div class="cloud-console-status">Потери: cloud ${measure.dataLoss?.cloudDropped || 0}, game ${measure.dataLoss?.gameDropped || 0}; сохранено ${measure.dataLoss?.retained || 0}/${measure.dataLoss?.cloudCapacity || 0}</div>
        <details><summary>Детали для анализа</summary><pre>${esc(JSON.stringify({timeline:measure.timeline,byAction:measure.byAction,battleCosts:measure.battleCosts,pushDecisions:snapshot.pushDecisions},null,2))}</pre></details>
        <div class="cloud-console-actions"><button type="button" data-cloud-console-export>Скачать полный отчёт</button><button type="button" data-cloud-console-copy>Копировать отчёт</button><button type="button" data-cloud-console-reset>Очистить локальные данные</button></div>
        <details><summary>Импорт Monium / Yandex</summary><p>Файл читается только после выбора вручную; браузер не имеет доступа к журналам Yandex Cloud без авторизации API.</p><input type="file" accept=".json,.jsonl,.ndjson" data-ydb-import><button type="button" data-ydb-clear>Очистить импорт</button></details>
      </section>`;
    consoleRoot.querySelectorAll('details').forEach((node, index) => { if (openDetails[index] !== undefined) node.open = openDetails[index]; });
  };

  consoleRoot.addEventListener('change', async event => {
    if (!event.target.matches('[data-ydb-import]')) return;
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 20*1024*1024) { window.NotificationSystem?.error?.('Лимит импорта: 20 МБ'); return; }
    try {
      const result=await importYdbServerCosts(await file.text());
      window.NotificationSystem?.success?.(`Импорт: ${result.accepted}, повторов ${result.duplicates}, прочих ${result.ignored}, вытеснено ${result.dropped}`);
      render();
    } catch { window.NotificationSystem?.error?.('Не удалось прочитать JSON/JSONL или сохранить импорт'); }
  });
  consoleRoot.addEventListener('click', async event => {
    if(event.target.closest('[data-push-journal]')){const {readPushJournal}=await import('../../core/measurement-diagnostics.js');consoleRoot.querySelector('[data-push-output]').textContent=JSON.stringify(await readPushJournal(),null,2);return;}
    if (event.target.closest('[data-ydb-clear]')) { clearYdbServerCosts(); render(); return; }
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
