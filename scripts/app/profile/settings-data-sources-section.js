const { ORDER: DATA_SOURCE_ORDER, LABELS: DATA_SOURCE_LABELS, getPolicy: getDataSourcePolicy, getOrder: getDataSourceOrder, setPolicy: setDataSourcePolicy } = window.StaticMedia;
import { markDeviceSettingsDirty } from '../../analytics/sync-dirty-events.js';

export const renderDataSourcesSettingsSection = () => `<button type="button" class="set-acc-btn">ИСТОЧНИКИ ДАННЫХ</button><div class="set-acc-body"><div id="data-source-settings"></div></div>`;
export const bindDataSourcesSettingsSection = root => {
  const host = root?.querySelector('#data-source-settings');
  if (!host) return;
  let policy;
  const render = () => {
    policy = getDataSourcePolicy();
    const manual = policy.mode === 'manual';
    const order = manual ? policy.order : [...DATA_SOURCE_ORDER];
    host.innerHTML = `<fieldset class="audio-source-modes"><legend>Режим выбора</legend><label><input type="radio" name="data-source-mode" value="auto" ${manual ? '' : 'checked'}> Автоматический</label><label><input type="radio" name="data-source-mode" value="manual" ${manual ? 'checked' : ''}> Ручной</label></fieldset><p class="set-sub">${manual ? 'Отметьте нужные источники. Верхний используется первым, следующий — при отказе. Отключённые источники данных не используются.' : 'Все источники включены. При отказе автоматически пробуем следующий: CDN → GitHub Pages → Архив → Cloud.ru → Яндекс.'}</p><ol class="audio-source-list" aria-label="Приоритет источников данных">${order.map((id, index) => {
      const enabled = !manual || policy.enabled.includes(id);
      const activeRank = order.slice(0, index + 1).filter(key => !manual || policy.enabled.includes(key)).length;
      return `<li class="audio-source-row ${enabled ? '' : 'is-disabled'}" data-provider="${id}"><span class="audio-source-rank" aria-hidden="true">${enabled ? activeRank : '—'}</span><label><input type="checkbox" data-source="${id}" ${enabled ? 'checked' : ''} ${manual ? '' : 'disabled'}><span>${DATA_SOURCE_LABELS[id]}</span></label><button type="button" class="dl-arr" data-source-move="${id}" data-dir="-1" aria-label="Поднять ${DATA_SOURCE_LABELS[id]}" ${!manual || index === 0 ? 'disabled' : ''}>↑</button><button type="button" class="dl-arr" data-source-move="${id}" data-dir="1" aria-label="Опустить ${DATA_SOURCE_LABELS[id]}" ${!manual || index === order.length - 1 ? 'disabled' : ''}>↓</button></li>`;
    }).join('')}</ol><p class="set-sub audio-source-summary" role="status" aria-live="polite">Порядок: ${getDataSourceOrder().map(id => DATA_SOURCE_LABELS[id]).join(' → ') || 'нет включённых источников'}</p><p class="set-sub">Сначала используется кэш устройства, затем выбранные источники. Настройки действуют для галереи, обложек, TXT с текстами, JSON караоке и конфигураций альбомов. Галерея хранит до четырёх картинок текущего альбома в памяти; при смене альбома эта память освобождается.</p>`;
  };
  const save = (next, focus) => {
    try {
      setDataSourcePolicy(next);
      markDeviceSettingsDirty();
      render();
      if (focus) host.querySelector(focus)?.focus();
    } catch (error) {
      render();
      window.NotificationSystem?.show?.(error.message === 'data_source_required' ? 'Оставьте включённым хотя бы один источник.' : 'Не удалось сохранить настройки источников.', 'warning');
    }
  };
  host.onchange = event => {
    const target = event.target;
    policy = getDataSourcePolicy();
    if (target.name === 'data-source-mode') save({ ...policy, mode: target.value }, `[value="${target.value}"]`);
    else if (target.dataset.source) {
      const id = target.dataset.source;
      save({ ...policy, enabled: target.checked ? [...policy.enabled, id] : policy.enabled.filter(key => key !== id) }, `[data-source="${id}"]`);
    } 
  };
  host.onclick = event => {
    const button = event.target.closest('[data-source-move]');
    if (!button || button.disabled) return;
    policy = getDataSourcePolicy();
    if (policy.mode !== 'manual') return;
    const order = [...policy.order], index = order.indexOf(button.dataset.sourceMove), next = index + Number(button.dataset.dir);
    if (index < 0 || next < 0 || next >= order.length) return;
    [order[index], order[next]] = [order[next], order[index]];
    save({ ...policy, order }, `[data-source-move="${button.dataset.sourceMove}"][data-dir="${button.dataset.dir}"]`);
  };
  // Refresh on accordion opening, including settings restored from a device backup.
  host.parentElement.previousElementSibling?.addEventListener('click', render);
  render();
};

