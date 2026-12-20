import { startMeasurement, stopMeasurement } from '../../core/measurement-diagnostics.js';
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
    consoleRoot.innerHTML = `
      <section class="cloud-console-card">
        <h3>Замер сценария · диагностика v4</h3>
        <p>Сервер: ${esc([...new Set(snapshot.recent.map(e=>e.serverUsage?.serverBuild).filter(Boolean))].join(", ")||"не наблюдался")}</p>
        <p>Минут с запросами: ${measure.activeMinutes}. RU/час таких минут: ${Number(measure.ruPerRequestActiveHour||0).toFixed(1)}. Это не время активности пользователя.</p>
        <div>${[['idle','Простой'],['chat','Чат'],['battle','Бой'],['music','Музыка']].map(([k,v])=>`<button type="button" data-measure-start="${k}">Начать: ${v}</button>`).join(' ')} <button type="button" data-measure-stop>Закончить замер</button></div>
        <p>Предыдущий экспорт: ${measure.previousExport?`${new Date(measure.previousExport.at).toLocaleString()} · Δ ${Number(measure.comparison.ruDelta).toFixed(1)} RU / ${measure.comparison.callsDelta} вызовов (разница накопительных окон, не равных сценариев)`:'нет'}</p>
        <p>Потери: cloud ${measure.dataLoss.cloudDropped||0}; game ${measure.dataLoss.gameDropped||0}. В журнале запросов ${measure.dataLoss.retained}/${measure.dataLoss.cloudCapacity}.</p>
        <table><thead><tr><th>Топ по RU</th><th>Вызовы</th><th>RU</th><th>p50/p95/max, мс</th></tr></thead><tbody>${measure.top5.map(x=>`<tr><td>${esc(x.action)}</td><td>${x.calls}</td><td>${x.ru.toFixed(1)}</td><td>${x.latencyMs.p50}/${x.latencyMs.p95}/${x.latencyMs.max}</td></tr>`).join('')}</tbody></table>
        <details><summary>Сегменты замера</summary>${measure.segments.map(x=>`<p>${esc(x.scenario)}: ${Math.round(x.durationMs/1000)} с · ${x.ru.toFixed(1)} RU · ${x.calls} вызовов ${x.endAt?'':'· идёт замер'}</p>`).join('')||'<p>Начните замер сценария выше.</p>'}</details>
        <details><summary>Поминутный таймлайн (последние 60 минут с запросами)</summary><pre>${esc(JSON.stringify(measure.timeline.slice(-60),null,2))}</pre></details>
        <details><summary>Режимы вызовов и стоимость боёв</summary><pre>${esc(JSON.stringify({byAction:measure.byAction,battles:measure.battleCosts},null,2))}</pre></details>
        <button type="button" data-push-journal>Показать журнал push</button><pre data-push-output></pre>
      </section>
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
        <span>Измеренные YDB RU + частичный сценарий других услуг; до бесплатных пакетов, округление вверх</span>
        <b>${rub(snapshot.totals.observedCostRub)}</b>
        <span>Проекция на 10 000 пользователей за то же окно с таким же поведением</span>
        <strong>${rub(snapshot.totals.projected10000Rub)}</strong>
      </div>
      <div class="cloud-console-hero">
        <div><small>Измеренные YDB RU</small><b>${Math.ceil(snapshot.totals.ydbConsumedRu || 0)}</b></div>
        <div><small>YDB до бесплатного пакета</small><b>${rub(snapshot.totals.ydbCostRub)}</b></div>
        <div><small>Query без RU (не ноль)</small><b>${snapshot.totals.ydbRuMissingQueries}</b></div>
        <div><small>SDK попыток с RU / всего</small><b>${snapshot.totals.ydbRuReportedAttempts} / ${snapshot.totals.ydbRuAttempts}</b></div>
      </div>
      <details class="cloud-console-unknown"><summary>Серверный фон YDB · импорт Monium</summary>
        <p><input type="file" accept=".json,.jsonl,.ndjson" data-ydb-import> <button type="button" data-ydb-clear>Очистить импорт</button></p>
        <p>Импорт локальный, без API-запросов. Время без зоны трактуется как MSK. Хранится до 2000 безопасных записей; исходные сообщения не сохраняются. Старые sweep с отсутствующими RU показываются как неизвестные расходы.</p>
        <table><thead><tr><th>Источник / действие</th><th>Вызовы</th><th>RU</th><th>Без RU / неполные</th><th>YDB ₽*</th><th>Закрыто</th></tr></thead><tbody>
        ${getYdbServerCosts().groups.map(g=>`<tr><td>${esc(g.family)} / ${esc(g.action)}</td><td>${g.calls}</td><td>${g.missing===g.calls?'нет данных':Math.ceil(g.ru)}</td><td>${g.missing} / ${g.incomplete}</td><td>${g.missing===g.calls?'неизвестно':rub(g.ru*snapshot.costModel.rates.ydbMillionRu/1e6)}</td><td>${g.closed}</td></tr>`).join('')}
        </tbody></table><p>Две группы логов могут описывать один вызов: server_cost и maintenance_summary не складываются. Браузерные вызовы тоже могут пересекаться с серверными. Для сверки счёта нужен полный серверный интервал и Billing.</p>
      </details>
      <details class="cloud-console-unknown" open><summary>Синхронизация · cost2 · ${(snapshot.observedWindowMs/60000).toFixed(1)} мин</summary>
        <p>RU — измеренный расход, не счёт. * — неполные данные. Пустые включают notModified. Метрики пустых ответов доступны только с сервером cost2. p95 — время 95-го процентиля запроса с сетью.</p>
        <div style="overflow-x:auto"><table><thead><tr><th>Действие</th><th>Вызовы / мин</th><th>RU / мин</th><th>Запросы YDB / вызов</th><th>notModified / пустые</th><th>YDB / пустой</th><th>RU пустых</th><th>p95 мс</th><th>HTTP · ошибки внутри пакета</th><th>HEAD вкл / cost2 / всего</th><th>Режим</th></tr></thead><tbody>
        ${snapshot.rows.filter(r=>r.operation==='invoke'&&!r.suppressed&&/^(chat_|signal_|push_|game_invite_|game_draft|room_|ranked_)/.test(r.action)).sort((a,b)=>b.ydbConsumedRu-a.ydbConsumedRu).map(r=>{
          const m=r.sync||{},mins=snapshot.observedWindowMs/60000;
          const pairs=o=>Object.entries(o||{}).map(([k,v])=>`${esc(k)}: ${v}`).join(' · ');
          const partial=r.ydbRuMissingQueries||r.serverUsageCalls<r.calls?'*':'';
          return `<tr><td>${esc(r.action)}</td><td>${mins?(r.calls/mins).toFixed(2):'—'}</td><td>${mins&&r.ydbRuReportedAttempts?(r.ydbConsumedRu/mins).toFixed(1)+partial:'—'}</td><td>${r.serverUsageCalls?(r.queryCount/r.serverUsageCalls).toFixed(2):'—'}</td><td>${m.buildCalls?m.notModified+' / '+m.empty:'—'}</td><td>${m.empty?(m.emptyQueries/m.empty).toFixed(2):'—'}</td><td>${m.empty?m.emptyRu+(m.emptyMissing?'*':''):'—'}</td><td>${m.p95Ms??'—'}</td><td>${pairs(r.statuses)} · ${m.batchErrors||0}</td><td>${m.headsOn||0} / ${m.buildCalls||0} / ${r.calls}</td><td>${pairs(m.modes)}</td></tr>`;
        }).join('')}
        </tbody></table></div>
      </details>
      <details class="cloud-console-unknown"><summary>YDB: действия и дорогие запросы</summary>
        <p>Окно ${new Date(snapshot.observedFromAt).toLocaleString('ru-RU')} — ${new Date(snapshot.observedUntilAt).toLocaleString('ru-RU')}. Сортировка по измеренным RU, не по числу query. Старые события не содержат RU. Отсутствующие измерения не считаются бесплатными.</p>
        <div style="overflow-x:auto"><table><thead><tr><th>Действие</th><th>Вызовы</th><th>RU</th><th>RU/вызов*</th><th>Query без RU</th><th>YDB ₽*</th><th>Quiet / hidden</th></tr></thead><tbody>
        ${snapshot.rows.filter(r=>r.queryCount).sort((a,b)=>(b.ydbConsumedRu||0)-(a.ydbConsumedRu||0)).map(r=>`<tr><td>${esc(r.action)}</td><td>${r.calls}</td><td>${r.ydbRuReportedAttempts ? Math.ceil(r.ydbConsumedRu) : 'нет данных'}</td><td>${r.ydbRuMissingQueries ? 'неполно' : (r.ydbConsumedRu/Math.max(1,r.calls)).toFixed(2)}</td><td>${r.ydbRuMissingQueries}</td><td>${r.ydbRuReportedAttempts ? rub(r.ydbConsumedRu*snapshot.costModel.rates.ydbMillionRu/1e6) : 'неизвестно'}</td><td>${r.quietCalls} / ${r.hiddenCalls}</td></tr>`).join('')}
        </tbody></table></div>
        <details><summary>Отпечатки SQL · первые 20 по RU</summary><ul>${snapshot.rows.flatMap(r=>(r.ydbQueries||[]).map(q=>({...q,action:r.action}))).sort((a,b)=>b.consumedRu-a.consumedRu).slice(0,20).map(q=>`<li>${esc(q.action)} · ${esc(q.fingerprint)} · ${esc(q.family)} · RU ${Math.ceil(q.consumedRu)} · попыток ${q.attempts} · ошибок ${q.errors} · прочитано строк ${q.rowsRead}</li>`).join('')}</ul></details>
        <p>* Только полученные RU, без бесплатного пакета аккаунта. Отпечатки SQL в JSON не содержат текста запроса, параметров или идентификаторов. Фоновые ydb_cost из Monium учитываются отдельно; не складывайте одну и ту же операцию из браузера и сервера.</p>
      </details>
      <details class="cloud-console-unknown" open><summary>По разделам · оценка на 10 000 пользователей</summary>
        <div style="overflow-x:auto"><table><thead><tr><th>Раздел</th><th>₽ / 10 000</th><th>Доля цены</th><th>Вызовы</th><th>YDB query</th></tr></thead><tbody>
          ${(snapshot.categories||[]).map(g=>`<tr><td>${esc(g.label)}</td><td>${rub(g.projected10000Rub)}</td><td>${g.costSharePct.toFixed(1)}%</td><td>${g.calls}</td><td>${g.queryCount}</td></tr>`).join('')}
        </tbody></table></div><small>Одинаковое окно наблюдения и поведение. Измеренные YDB RU включены по 24,64 ₽/млн; неполученные RU неизвестны. Серверные таймеры сюда не входят. Общие аккаунтные вызовы показаны отдельно; назначение статических ресурсов может быть неизвестно.</small>
      </details>
      <div class="cloud-console-note">Ставка YDB подтверждена приложенным экспортом: 24,64 ₽/млн RU. Остальные ставки — сценарий. Не включены неполученные RU, серверные таймеры, вычисления функции, хранение, логи и часть внешнего трафика. Это частичная оценка, не верхняя граница счёта. Внешних обращений без цены: <b>${snapshot.totals.unpricedCalls}</b>. Экстраполяция не означает суточный или месячный счёт.</div>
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
    const start=event.target.closest('[data-measure-start]');if(start){startMeasurement(start.dataset.measureStart);render();return;}
    if(event.target.closest('[data-measure-stop]')){stopMeasurement();render();return;}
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
