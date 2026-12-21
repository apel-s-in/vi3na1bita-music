import { diagnosticSummary, rememberDiagnosticExport, readPushJournal } from './measurement-diagnostics.js';
import { getYdbServerCosts } from './ydb-server-cost-import.js';
import { getBattleJournal } from './battle-journal.js';
import { getFriendsDiagnostics } from './friends-diagnostics.js';
const gameSafeCodes = new Set(["self_friend_forbidden","friendship_required","friend_required","friends_identity_required","friends_identity_changed","game_draft_room_mismatch","game_resume_room_mismatch","game_reset_room_mismatch","game_draft_conflict","game_resume_conflict","account_game_owned_elsewhere","account_game_slot_required","ydb_resource_exhausted", "ydb_query_error", "server_rate_limited", "social_server_backoff_active", "ranked_rps_commit_conflict", "ranked_rps_round_mismatch", "ranked_escrow_not_funded", "ranked_rps_match_not_pending", "ranked_rps_reveal_not_ready", "ranked_rps_reveal_mismatch", "ranked_rps_reveal_conflict", "ranked_rps_round_limit", "ranked_stake_match_not_pending", "wallet_insufficient_shards", "wallet_payout_lock_missing", "wallet_payout_balance_invalid", "wallet_stake_after_finalization", "wallet_settlement_direction_conflict", "ranked_preparation_expired", "room_preparation_expired", "room_closed", "room_not_found", "ranked_match_not_found", "ranked_match_economy_conflict", "ranked_settlement_conflict", "social_server_backoff_active", "game_rpc_backpressure", "game_rpc_expired", "server_settlement_pending", "ranked_rps_choice_unavailable", "game_recovery_in_progress"]);
// Local bounded game diagnostics. Never stores RPC bodies, SDP, candidates or identifiers.
const gameEvents = [];
const GAME_STORAGE = 'vi3:game-diagnostics:v3';
let gamePersistTimer = 0;
let restoringGameEvents = false;
const persistGameEvents = () => {
  clearTimeout(gamePersistTimer); gamePersistTimer = 0;
  try { localStorage.setItem(GAME_STORAGE, JSON.stringify({ savedAt: Date.now(), events: gameEvents, dropped: gameDropped })); } catch {}
};
window.addEventListener('pagehide', persistGameEvents);
let gameDropped = 0;
let gameRateAt = 0;
let gameRateCount = 0;
const gameStages = new Set(['rpc_queue','rpc_result', 'rpc_send', 'network_status', 'host_rpc', 'host_ready', 'host_save', 'lifecycle', 'signal_policy', 'recovery']);
export const recordGameDiagnostic = input => {
  if (!input || !gameStages.has(input.stage)) return;
  const at = Date.now();
  if (at - gameRateAt >= 1000) { gameRateAt = at; gameRateCount = 0; }
  if (!restoringGameEvents && ++gameRateCount > 30) { gameDropped++; return; }
  const row = { at, source: input.stage.startsWith('host_') ? 'game_host' : 'game_network', revision: ['20261208-diagnostics-8', '20261208-diagnostics-9', '20261208-recovery-10', '20261210-room-lifecycle-12', '20261210-invite-idle-13', '20261214-stability-14', '20261214-stability-15'].includes(input.revision) ? input.revision : 'unknown',
    stage: input.stage,
    recoveryGeneration: Math.min(10000, Math.max(0, Number(input.recoveryGeneration) || 0)),
    channelOpenDurationMs: Math.min(86400000, Math.max(0, Number(input.channelOpenDurationMs) || 0)),
    lastRemoteSignalAgeMs: Math.min(86400000, Math.max(0, Number(input.lastRemoteSignalAgeMs) || 0)),
    iceRestartInFlight: input.iceRestartInFlight === true,
    matchStatus: ['pending','forfeit_pending','settling','settled','forfeited','aborted','disputed','refunded'].includes(input.matchStatus) ? input.matchStatus : '',
    economyStatus: ['locking','funded','paying','paid','refunding','refunded','not_required'].includes(input.economyStatus) ? input.economyStatus : '',
    remainingMs: Math.min(86400000, Math.max(0, Number(input.remainingMs) || 0)),
    queueDepth: Math.min(1000, Math.max(0, Number(input.queueDepth) || 0)),
    retryInMs: Math.min(3600000, Math.max(0, Number(input.retryInMs) || 0)),
    action: /^[a-z][a-z0-9_]{0,63}$/.test(input.action || '') ? input.action : '',
    outcome: ['ok','error','timeout','start'].includes(input.outcome) ? input.outcome : '',
    code: gameSafeCodes.has(input.code) ? input.code : ['data_clone_error','post_message_failed','rpc_rejected','rpc_timeout','bridge_missing'].includes(input.code) ? input.code : '',
    label: ["waiting", "connecting", "transport connected", "online", "closed", "reconnecting", "ice failed", "send offer", "offer sent", "offer received", "send answer", "answer sent", "answer received", "send ice", "ice sent", "ice received", "ice retry", "signal retry", "signal wait", "signaling degraded", "presence degraded", "lan waiting", "lan connecting", "ice gathering slow"].includes(input.label) ? input.label : 'other',
    role: ['host','guest'].includes(input.role) ? input.role : '',
    signalingState: ['stable','have-local-offer','have-remote-offer','have-local-pranswer','have-remote-pranswer','closed'].includes(input.signalingState) ? input.signalingState : '',
    iceState: ['new','checking','connected','completed','disconnected','failed','closed'].includes(input.iceState) ? input.iceState : '',
    peerState: ['new','connecting','connected','disconnected','failed','closed'].includes(input.peerState) ? input.peerState : '',
    channelState: ['connecting','open','closing','closed'].includes(input.channelState) ? input.channelState : '',
    online: input.online === true,
    status: Number.isFinite(input.status) ? Math.max(0, Math.min(599, input.status)) : 0,
    durationMs: Number.isFinite(input.durationMs) ? Math.max(0, Math.min(3600000, Math.round(input.durationMs))) : 0 };
  if (gameEvents.length >= 600) { gameEvents.shift(); gameDropped++; }
  gameEvents.push(row);
  if (restoringGameEvents) return;
  if (!gamePersistTimer) gamePersistTimer = setTimeout(persistGameEvents, 1500);
  // Existing console refresh is throttled by its subscriber.
  window.dispatchEvent(new CustomEvent('cloud-usage:updated'));
};
// Revalidate persisted fields through the same allowlist; never replay arbitrary JSON.
try {
  const raw = localStorage.getItem(GAME_STORAGE);
  const stored = raw && raw.length < 1500000 ? JSON.parse(raw) : null;
  if (stored && Date.now() - stored.savedAt < 86400000 && Array.isArray(stored.events)) {
    restoringGameEvents = true;
    for (const event of stored.events.slice(-600)) {
      if (!Number.isFinite(event.at) || event.at > Date.now() || Date.now() - event.at > 86400000) continue;
      const size = gameEvents.length;
      recordGameDiagnostic(event);
      if (gameEvents.length > size) gameEvents[gameEvents.length - 1].at = event.at;
    }
    gameDropped = Math.max(0, Math.min(1000000, Number(stored.dropped) || 0));
  }
} catch {} finally { restoringGameEvents = false; }
export const clearGameDiagnostics = () => {
  gameEvents.length = 0; gameDropped = 0; persistGameEvents();
  window.dispatchEvent(new CustomEvent('cloud-usage:updated'));
};
const analyzeGameEvents = () => {
  const findings = [];
  const has = predicate => gameEvents.some(predicate);
  if (has(e => e.code === 'ydb_resource_exhausted')) findings.push({ code: 'ydb_resource_exhausted', message: 'YDB отклоняла запросы. Проверить RU/s и нагрузку в момент ошибки; HTTP 429 сам по себе не определяет лимит.' });
  if (has(e => e.label === 'ice failed')) findings.push({ code: 'ice_failed', message: 'Зафиксирован отказ ICE. Сопоставьте состояния обоих устройств; причина разрыва ещё не установлена.' });
  if (has(e => ['data_clone_error','post_message_failed','bridge_missing'].includes(e.code))) findings.push({ code: 'bridge_failure', message: 'Есть отказ postMessage-моста до сетевого запроса.' });
  if (has(e => e.revision === 'unknown')) findings.push({ code: 'revision_unknown', message: 'Есть события неизвестной ревизии: возможны старые файлы или неполное обновление.' });
  if (!has(e => e.stage === 'network_status')) findings.push({ code: 'transport_not_observed', message: 'Нет событий WebRTC. Это пробел наблюдения, а не подтверждение отсутствия ошибки.' });
  return findings;
};
export const getGameDiagnostics = () => ({
  schema: 'vi3-game-diagnostics-v2', hostObserved: gameEvents.some(row => row.stage === 'host_ready' || row.stage === 'host_rpc'), networkObserved: gameEvents.some(row => row.stage === 'network_status'), scope: 'game_network_bridge_only',
  retention: 'local_device_24h_bounded', capacity: 600, findings: analyzeGameEvents(), dropped: gameDropped,
  errors: gameEvents.filter(row => ['error','timeout'].includes(row.outcome)).length,
  battles: getBattleJournal(),
  events: gameEvents.map(row => ({ ...row }))
});

// Read-only, local console view; causes no requests.
window.vi3GameDebug = Object.freeze({
  snapshot: () => getGameDiagnostics(),
  table: () => { const report = getGameDiagnostics(); console.table(report.events); return report; },
  summary: () => {
    const report = getGameDiagnostics();
    return { revision: '20261210-room-lifecycle-12', errors: report.errors, dropped: report.dropped,
      blockers: [...new Set(report.events.filter(e => e.outcome === 'error').map(e => e.code || `http_${e.status}`))],
      lastError: report.events.filter(e => ['error','timeout'].includes(e.outcome)).slice(-1)[0] || null,
      transport: report.events.filter(e => e.stage === 'network_status').slice(-1)[0] || null,
      signaling: report.events.filter(e => e.stage === 'signal_policy').slice(-1)[0] || null };
  }
});

// Privacy-safe измеритель наблюдаемых Yandex Cloud операций.
// Хранит только скользящее окно 24 часа и никогда не сохраняет body,
// headers, OAuth token, social session, playerId, friendId или track UID.
const STORAGE_KEY = 'cloudUsage:device:v2';
const LEGACY_STORAGE_KEY = 'cloudUsage:device:v1';
const VERSION = 2;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_EVENTS = 5000;
const encoder = new TextEncoder();
const safe = value => String(value == null ? '' : value).trim();
const number = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
const bytes = value => encoder.encode(typeof value === 'string' ? value : JSON.stringify(value ?? null)).byteLength;
const correlationKey = () => `cu_${crypto.randomUUID().replace(/-/g, '')}`;

// Persist only known machine codes/categories, never raw server messages or bodies.
const knownErrorCodes = new Set([
  "self_friend_forbidden","friendship_required","friend_required","friends_identity_required","friends_identity_changed","game_draft_room_mismatch","game_resume_room_mismatch","game_reset_room_mismatch","game_draft_conflict","game_resume_conflict","account_game_owned_elsewhere","account_game_slot_required",
  'account_game_owned_elsewhere', 'account_game_already_active', 'account_game_slot_required', 'account_game_claim_conflict', 'game_instance_required', 'game_resume_conflict', 'room_closed', 'room_expired', 'ranked_settlement_pending', 'game_reset_confirmation_required', 'private_invite_not_found', 'private_invite_player_busy', 'private_invite_conflict', 'private_invite_not_ready', 'private_invite_slot_missing', 'private_invite_wrong_state', 'private_invite_start_in_progress', 'private_invite_expired', 'private_invite_unavailable', 'private_invite_reminder_cooldown', 'private_invite_already_starting',
  'resource_exhausted', 'overloaded', 'capacity_limit', 'too_many_requests',
  'timeout', 'unavailable', 'network_error', 'aborted', 'unclassified_error',
  'rate_limit_exceeded', 'rate_limit_conflict', 'listen_track_not_catalogued',
  'listen_session_not_active', 'listen_session_expired', 'listen_session_not_found',
  'listen_heartbeat_conflict', 'listen_credit_segments_incomplete',
  'music_feature_not_supported', 'music_feature_session_required',
  'music_feature_session_mismatch', 'music_feature_observation_required',
  'playback_owner_changed', 'playback_owner_not_active', 'playback_grant_required',
  'playback_fence_epoch_mismatch', 'playback_fence_token_mismatch',
  'playback_fence_track_mismatch', 'playback_claim_conflict', 'playback_lease_conflict',
  'account_device_revoked', 'account_device_initialization_required',
  'bad_social_session', 'social_session_expired', 'social_session_required',
  'yandex_oauth_required', 'bad_yandex_oauth', 'ydb_not_ready', 'ydb_env_missing'
]);
const normalizeErrorCode = value => {
  const text = typeof value === 'string' ? value.slice(0, 8192) : '';
  const lower = text.trim().toLowerCase();
  if (!lower) return '';
  if (knownErrorCodes.has(lower) || /^http_[1-5][0-9]{2}$/.test(lower)) return lower;
  if (/resource[_ ]exhausted/.test(lower)) return 'resource_exhausted';
  if (/overload/.test(lower)) return 'overloaded';
  if (/throughput|request units|ru\/s|capacity.*exceed/.test(lower)) return 'capacity_limit';
  if (/too many requests/.test(lower)) return 'too_many_requests';
  if (/deadline[_ ]exceeded|timed? ?out|timeout/.test(lower)) return 'timeout';
  if (/unavailable/.test(lower)) return 'unavailable';
  if (/failed to fetch|networkerror|network error/.test(lower)) return 'network_error';
  if (lower === 'aborterror') return 'aborted';
  return 'unclassified_error';
};
const responseRetryAfterMs = response => {
  const raw = response.headers.get('Retry-After');
  if (!raw) return 0;
  const seconds = Number(raw);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(delay) ? Math.min(86400000, Math.max(0, Math.round(delay))) : 0;
};
const percentile = (values, fraction) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]) : 0;
};

const errorFingerprint = async value => {
  if (!globalThis.crypto?.subtle) return '';
  if (!value || normalizeErrorCode(value) !== 'unclassified_error') return '';
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(value).slice(0,8192)));
  return [...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,'0')).join('').slice(0,32);
};
const resourceKey = async value => {
  const url = new URL(String(value || ''), location.href);
  url.hash = '';
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(url.href));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 32);
};
const empty = () => ({ version: VERSION, windowMs: WINDOW_MS, startedAt: Date.now(), updatedAt: 0, events: [], droppedEvents: 0, persistenceErrors: 0 });
let state = readState();
const explicitStarts = [];
let inFlight = 0;
let maxInFlight = 0;
let saveTimer = 0;

function readState() {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (value?.version !== VERSION || !Array.isArray(value.events)) return empty();
    return {
      ...empty(),
      ...value,
      events: value.events.filter(Boolean).sort((a, b) => number(b.at) - number(a.at)),
      droppedEvents: number(value.droppedEvents),
      persistenceErrors: number(value.persistenceErrors)
    };
  } catch {
    return empty();
  }
}

function pruneState(at = Date.now()) {
  const before = state.events.length;
  state.events = state.events.filter(item => number(item?.at) >= at - WINDOW_MS);
  if (state.events.length > MAX_EVENTS) {
    state.droppedEvents += state.events.length - MAX_EVENTS;
    state.events.length = MAX_EVENTS;
  }
  state.startedAt = state.events.length ? Math.max(at - WINDOW_MS, state.events[state.events.length - 1].at) : at;
  return before !== state.events.length;
}

function saveState() {
  state.updatedAt = Date.now();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    return true;
  } catch {
    state.persistenceErrors++;
    return false;
  }
}

const scheduleSave = () => {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = 0;
    saveState();
  }, 15000);
};

window.addEventListener('pagehide', () => {
  clearTimeout(saveTimer);
  saveTimer = 0;
  saveState();
}, { once: true });

const normalizeServerUsage = raw => ({
  serverBuild: /^[a-zA-Z0-9_.:-]{1,100}$/.test(raw?.serverBuild||'')?raw.serverBuild:'unknown',
  syncBuild:raw?.syncBuild==='cost2'?'cost2':'',
  headsEnabled:typeof raw?.headsEnabled==='boolean'?raw.headsEnabled:null,
  notModified:raw?.notModified===true, emptyPoll:raw?.emptyPoll===true,
  ydbConsumedRu: raw?.ydbConsumedRu != null && Number.isFinite(Number(raw.ydbConsumedRu)) && Number(raw.ydbConsumedRu) >= 0 ? Number(raw.ydbConsumedRu) : null,
  ydbRuAttempts: Math.floor(number(raw?.ydbRuAttempts)),
  ydbRuReportedAttempts: Math.floor(number(raw?.ydbRuReportedAttempts)),
  ydbRuComplete: raw?.ydbRuComplete === true,
  ydbQueryOverflow: raw?.ydbQueryOverflow === true,
  ydbQueries: (Array.isArray(raw?.ydbQueries) ? raw.ydbQueries : []).slice(0,32).filter(q=>/^[a-f0-9]{16}$/.test(q?.fingerprint || '')).map(q=>({fingerprint:q.fingerprint, family:/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(q.family||'')?q.family:'other', attempts:Math.floor(number(q.attempts)), reported:Math.floor(number(q.reported)), consumedRu:number(q.consumedRu), durationMs:number(q.durationMs), errors:Math.floor(number(q.errors)), rowsRead:number(q.rowsRead)})),
  queryDurationMs: number(raw?.queryDurationMs),
  maxQueryDurationMs: number(raw?.maxQueryDurationMs),
  failureSource: ['ydb_resource_exhausted','ydb_query_error'].includes(raw?.failureSource) ? raw.failureSource : '',
  queryCount: Math.floor(number(raw?.queryCount)),
  casAttempts: Math.floor(number(raw?.casAttempts)),
  casConflicts: Math.floor(number(raw?.casConflicts)),
  internalWebPushCalls: Math.floor(number(raw?.internalWebPushCalls)),
  authorityCalls: Math.floor(number(raw?.authorityCalls)),
  diskApiCalls: Math.floor(number(raw?.diskApiCalls)),
  diskOperations: {
    list: Math.floor(number(raw?.diskOperations?.list)),
    download: Math.floor(number(raw?.diskOperations?.download)),
    upload: Math.floor(number(raw?.diskOperations?.upload)),
    delete: Math.floor(number(raw?.diskOperations?.delete)),
    mkdir: Math.floor(number(raw?.diskOperations?.mkdir))
  },
  networkCalls: Math.floor(number(raw?.networkCalls)),
  networkRequestBytes: Math.floor(number(raw?.requestBytes)),
  networkResponseBytes: Math.floor(number(raw?.responseBytes)),
  redirects: Math.floor(number(raw?.redirects)),
  durationMs: number(raw?.durationMs),
  responseBytes: Math.floor(number(raw?.responseBytesFinal ?? raw?.responseBytes))
});

const runtimeContext = () => {
  const activity = window.AppActivity?.getState?.() || {};
  const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  return {
    visibility: document.visibilityState || 'unknown',
    activityMode: safe(activity.mode || (document.hidden ? 'quiet' : 'active')),
    quiet: activity.quiet === true,
    playing: window.playerCore?.isPlaying?.() === true,
    online: navigator.onLine !== false,
    networkType: safe(window.NetPolicy?.detectNetworkType?.() || connection?.type || connection?.effectiveType || 'unknown'),
    appAgeMs: Math.max(0, Math.floor(performance.now()))
  };
};

// No Error().stack allocation on every observed request.
const captureInitiator = () => '';

const keyOf = row => [
  safe(row.service),
  safe(row.operation),
  safe(row.action || row.host),
  ...(row.source === 'resource_timing' ? [safe(row.host),safe(row.resourceKey)] : []),
  row.cached ? 'cache' : 'network',
  row.suppressed ? safe(row.suppressionReason) : ''
].join(':');

const aggregateEvents = events => {
  const map = new Map();
  events.forEach(item => {
    const key = keyOf(item);
    const row = map.get(key) || {
      service: item.service,
      operation: item.operation,
      resourceKey: item.resourceKey || '', source: item.source || '',
      action: item.action,
      host: item.host,
      suppressed: item.suppressed === true,
      suppressionReason: item.suppressionReason || '',
      calls: 0,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: 0,
      errors: 0,
      cacheHits: 0,
      cached: item.cached === true,
      exactCalls: 0,
      estimatedCalls: 0,
      queryCount: 0,
      ydbConsumedRu: 0, ydbRuAttempts: 0, ydbRuReportedAttempts: 0,
      ydbRuMissingQueries: 0, ydbQueries: [],
      casAttempts: 0,
      casConflicts: 0,
      internalWebPushCalls: 0,
      authorityCalls: 0,
      diskApiCalls: 0,
      diskListCalls: 0,
      diskDownloadCalls: 0,
      diskUploadCalls: 0,
      diskDeleteCalls: 0,
      diskMkdirCalls: 0,
      redirects: 0,
      serverDurationMs: 0,
      serverUsageCalls: 0,
      hiddenCalls: 0,
      quietCalls: 0,
      playbackCalls: 0,
      statuses: {},
      initiators: {},
      firstAt: 0,
      lastAt: 0
    };
    row.calls++;
    const stats=row.sync||={modes:{},notModified:0,empty:0,emptyRu:0,emptyQueries:0,emptyMissing:0,buildCalls:0,headsOn:0,batchErrors:0,latency:[]};
    const u=item.serverUsage||{};
    if(item.rpcMode)stats.modes[item.rpcMode]=(stats.modes[item.rpcMode]||0)+1;
    stats.batchErrors+=number(item.batchErrors);
    if(u.syncBuild==='cost2'){stats.buildCalls++;if(u.headsEnabled)stats.headsOn++;}
    if(u.notModified)stats.notModified++;
    if(u.notModified||(['chat_poll','push_poll','signal_poll','game_invite_list_v2'].includes(item.action)&&u.emptyPoll)){
      stats.empty++;stats.emptyRu+=number(u.ydbConsumedRu);stats.emptyQueries+=number(u.queryCount);
      if(u.ydbConsumedRu==null||u.ydbRuReportedAttempts<Math.max(u.queryCount,u.ydbRuAttempts))stats.emptyMissing++;
    }
    stats.latency.push(number(item.durationMs));
    row.requestBytes += number(item.requestBytes);
    row.responseBytes += number(item.responseBytes);
    row.durationMs += number(item.durationMs);
    const unknownResourceStatus = item.source === 'resource_timing' && number(item.status) === 0;
    row.errors += !item.suppressed && !unknownResourceStatus && (number(item.status) >= 400 || number(item.status) === 0) ? 1 : 0;
    row.cacheHits += item.cached ? 1 : 0;
    row.cached = row.cached || item.cached === true;
    row.exactCalls += item.exact ? 1 : 0;
    row.estimatedCalls += item.estimated ? 1 : 0;
    row.queryCount += number(item.serverUsage?.queryCount);
    row.ydbConsumedRu += number(item.serverUsage?.ydbConsumedRu);
    row.ydbRuAttempts += number(item.serverUsage?.ydbRuAttempts);
    row.ydbRuReportedAttempts += number(item.serverUsage?.ydbRuReportedAttempts);
    const expected = Math.max(number(item.serverUsage?.queryCount), number(item.serverUsage?.ydbRuAttempts));
    row.ydbRuMissingQueries += Math.max(0, expected - number(item.serverUsage?.ydbRuReportedAttempts));
    for (const q of item.serverUsage?.ydbQueries || []) {
      let target = row.ydbQueries.find(value => value.fingerprint === q.fingerprint);
      if (!target && row.ydbQueries.length < 32) { target={fingerprint:q.fingerprint,family:q.family,attempts:0,reported:0,consumedRu:0,errors:0,durationMs:0,rowsRead:0}; row.ydbQueries.push(target); }
      if(target) for(const key of ['attempts','reported','consumedRu','errors','durationMs','rowsRead']) target[key]+=number(q[key]);
    }
    row.casAttempts += number(item.serverUsage?.casAttempts);
    row.casConflicts += number(item.serverUsage?.casConflicts);
    row.internalWebPushCalls += number(item.serverUsage?.internalWebPushCalls);
    row.authorityCalls += number(item.serverUsage?.authorityCalls);
    row.diskApiCalls += number(item.serverUsage?.diskApiCalls);
    row.diskListCalls += number(item.serverUsage?.diskOperations?.list);
    row.diskDownloadCalls += number(item.serverUsage?.diskOperations?.download);
    row.diskUploadCalls += number(item.serverUsage?.diskOperations?.upload);
    row.diskDeleteCalls += number(item.serverUsage?.diskOperations?.delete);
    row.diskMkdirCalls += number(item.serverUsage?.diskOperations?.mkdir);
    row.redirects += number(item.serverUsage?.redirects);
    row.serverDurationMs += number(item.serverUsage?.durationMs);
    row.serverUsageCalls += item.serverUsagePresent ? 1 : 0;
    row.hiddenCalls += item.context?.visibility === 'hidden' ? 1 : 0;
    row.quietCalls += item.context?.quiet ? 1 : 0;
    row.playbackCalls += item.context?.playing ? 1 : 0;
    const status = item.suppressed ? `SUPPRESSED:${item.suppressionReason}` : String(item.status || 'ERR');
    row.statuses[status] = number(row.statuses[status]) + 1;
    if (item.initiator) row.initiators[item.initiator] = number(row.initiators[item.initiator]) + 1;
    row.firstAt = row.firstAt ? Math.min(row.firstAt, item.at) : item.at;
    row.lastAt = Math.max(row.lastAt, item.at);
    map.set(key, row);
  });
  for(const {sync} of map.values()){
    const sorted=sync.latency.sort((a,b)=>a-b);
    sync.p95Ms=Math.round(sorted[Math.ceil(sorted.length*0.95)-1]);delete sync.latency;
  }
  return [...map.values()].sort((left, right) => right.calls - left.calls || right.lastAt - left.lastAt);
};

const median = values => {
  const rows = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (!rows.length) return 0;
  const middle = Math.floor(rows.length / 2);
  return rows.length % 2 ? rows[middle] : (rows[middle - 1] + rows[middle]) / 2;
};

const burstCount = (timestamps, windowMs) => {
  const rows = [...timestamps].sort((left, right) => left - right);
  let best = 0;
  let left = 0;
  for (let right = 0; right < rows.length; right++) {
    while (rows[right] - rows[left] > windowMs) left++;
    best = Math.max(best, right - left + 1);
  }
  return best;
};

const buildDiagnostics = events => {
  const paid = events.filter(item => !item.suppressed && !item.cached);
  const byAction = new Map();
  paid.forEach(item => {
    const key = `${item.service}:${item.action || item.operation}`;
    if (!byAction.has(key)) byAction.set(key, []);
    byAction.get(key).push(item);
  });

  const actionPatterns = [...byAction.entries()].map(([key, items]) => {
    const ordered = [...items].sort((left, right) => left.at - right.at);
    const intervals = ordered.slice(1).map((item, index) => item.at - ordered[index].at);
    const medianIntervalMs = median(intervals);
    const deviations = intervals.map(value => Math.abs(value - medianIntervalMs));
    const periodicityRatio = medianIntervalMs > 0 ? median(deviations) / medianIntervalMs : 0;
    const queryCounts = ordered.map(item => number(item.serverUsage?.queryCount));
    return {
      key,
      calls: ordered.length,
      firstAt: ordered[0]?.at || 0,
      lastAt: ordered[ordered.length - 1]?.at || 0,
      minIntervalMs: intervals.length ? Math.min(...intervals) : 0,
      medianIntervalMs,
      maxIntervalMs: intervals.length ? Math.max(...intervals) : 0,
      periodic: intervals.length >= 3 && medianIntervalMs >= 1000 && periodicityRatio <= 0.25,
      periodicityRatio: Math.round(periodicityRatio * 1000) / 1000,
      maxBurst10s: burstCount(ordered.map(item => item.at), 10000),
      averageQueryCount: queryCounts.length ? Math.round(queryCounts.reduce((sum, value) => sum + value, 0) / queryCounts.length * 100) / 100 : 0,
      maxQueryCount: queryCounts.length ? Math.max(...queryCounts) : 0,
      errors: ordered.filter(item => !(item.source === 'resource_timing' && item.status === 0) && (item.status >= 400 || item.status === 0)).length,
      hiddenCalls: ordered.filter(item => item.context?.visibility === 'hidden').length,
      quietCalls: ordered.filter(item => item.context?.quiet).length
    };
  }).sort((left, right) => right.calls - left.calls);

  const findings = [];
  actionPatterns.forEach(item => {
    if (item.periodic && item.calls >= 4) findings.push({ severity: 'info', code: 'periodic_request', action: item.key, message: `Периодический запрос: медианный интервал ${Math.round(item.medianIntervalMs / 1000)} сек`, value: item.calls });
    if (item.maxBurst10s >= 4) findings.push({ severity: item.maxBurst10s >= 8 ? 'high' : 'medium', code: 'request_burst', action: item.key, message: `До ${item.maxBurst10s} запросов за 10 секунд`, value: item.maxBurst10s });
    if (item.averageQueryCount >= 15) findings.push({ severity: item.averageQueryCount >= 30 ? 'high' : 'medium', code: 'high_ydb_query_fanout', action: item.key, message: `Среднее число YDB query на вызов: ${item.averageQueryCount}`, value: item.averageQueryCount });
    if (item.errors > 0) findings.push({ severity: 'high', code: 'request_errors', action: item.key, message: `Ошибок: ${item.errors}`, value: item.errors });
    if (item.quietCalls > 0) findings.push({ severity: 'medium', code: 'paid_request_in_quiet_mode', action: item.key, message: `Наблюдаемых запросов в quiet mode: ${item.quietCalls}`, value: item.quietCalls });
    if (item.hiddenCalls > 0 && !/listen_session_heartbeat/.test(item.key)) findings.push({ severity: 'medium', code: 'background_request', action: item.key, message: `Запросов при скрытом документе: ${item.hiddenCalls}`, value: item.hiddenCalls });
  });

  const functions = paid.filter(item => item.service === 'cloud_functions');
  const metadataCalls = functions.filter(item => item.serverUsagePresent).length;
  return {
    meterRevision: 'invite-recovery-1',
    errorDetails: [...events].filter(item => !item.suppressed && (item.status >= 400 || item.status === 0) && item.service === 'cloud_functions')
      .sort((a, b) => b.at - a.at).slice(0, 100).map(item => ({
        at: item.at, action: item.action, status: item.status,
        errorCode: item.errorCode || 'legacy_not_recorded', retryAfterMs: number(item.retryAfterMs),
        queryCount: number(item.serverUsage?.queryCount), casConflicts: number(item.serverUsage?.casConflicts),
        durationMs: number(item.durationMs), serverDurationMs: number(item.serverUsage?.durationMs),
        concurrentAtStart: number(item.concurrentAtStart), correlationKey: item.correlationKey,
        context: item.context
      })),
    latencyByAction: [...byAction.entries()].filter(([key]) => key.startsWith('cloud_functions:')).map(([key, items]) => ({
      key, calls: items.length,
      p50Ms: percentile(items.map(item => number(item.durationMs)), 0.50),
      p95Ms: percentile(items.map(item => number(item.durationMs)), 0.95),
      maxMs: Math.round(Math.max(...items.map(item => number(item.durationMs)))),
      statuses: items.reduce((counts, item) => { const key = String(item.status || 0); counts[key] = (counts[key] || 0) + 1; return counts; }, {})
    })),
    actionPatterns,
    findings: findings.slice(0, 100),
    peakBurst10s: burstCount(paid.map(item => item.at), 10000),
    metadataCalls,
    metadataCoveragePct: functions.length ? Math.round(metadataCalls / functions.length * 10000) / 100 : 0,
    maxInFlight,
    suppressedAttempts: events.filter(item => item.suppressed).length,
    droppedEvents: state.droppedEvents,
    persistenceErrors: state.persistenceErrors,
    truncated: state.droppedEvents > 0
  };
};

const recordUsageUnsafe = row => {
  pruneState();
  const rawServerUsage = row?.serverUsage;
  const item = {
    service: safe(row?.service || 'unknown').slice(0, 48),
    operation: safe(row?.operation || 'request'),
    action: /^[a-zA-Z0-9_:-]{0,100}$/.test(safe(row?.action)) ? safe(row?.action) : 'redacted',
    host: safe(row?.host).split(/[/?#]/)[0].slice(0, 180),
    correlationKey: safe(row?.correlationKey).slice(0, 80),
    resourceKey: safe(row?.resourceKey).slice(0, 64),
    source: safe(row?.source || 'page'),
    status: Math.floor(number(row?.status)),
    requestBytes: Math.floor(number(row?.requestBytes)),
    responseBytes: Math.floor(number(row?.responseBytes)),
    transferSize: Math.floor(number(row?.transferSize)),
    encodedBodySize: Math.floor(number(row?.encodedBodySize)),
    decodedBodySize: Math.floor(number(row?.decodedBodySize)),
    unknownBytes: row?.unknownBytes === true,
    rangeRequest: row?.rangeRequest === true,
    durationMs: number(row?.durationMs),
    exact: row?.exact === true,
    estimated: row?.estimated === true,
    cached: row?.cached === true,
    suppressed: row?.suppressed === true,
    suppressionReason: safe(row?.suppressionReason),
    rpcMode:['draft_read','draft_write','recovery','offer','answer','ice','full','revision','initial'].includes(row?.rpcMode)?row.rpcMode:'',
    batchErrors:Math.floor(number(row?.batchErrors)),
    serverUsagePresent: !!rawServerUsage && typeof rawServerUsage === 'object',
    serverUsage: normalizeServerUsage(rawServerUsage),
    trigger: ['timer','visibility_return','push_wake','after_send','recovery','retry','user_open'].includes(row?.trigger)?row.trigger:'unknown',
    modeReason: /^[a-zA-Z0-9_:-]{1,80}$/.test(row?.modeReason||'')?row.modeReason:'unknown',
    resourceClass: ['js','album_json','json','cover','audio','other'].includes(row?.resourceClass)?row.resourceClass:'other',
    initiator: safe(row?.initiator || (row?.source === 'resource_timing' ? 'resource_timing' : row?.action ? classifyCloudUsage(row) : 'unknown')).slice(0,80),
    concurrentAtStart: Math.floor(number(row?.concurrentAtStart)),
    context: row?.context && typeof row.context === 'object' ? { ...runtimeContext(), ...row.context } : runtimeContext(),
    errorCode: normalizeErrorCode(row?.errorCode),
    errorFingerprint: /^[a-f0-9]{32}$/.test(String(row?.errorFingerprint||'')) ? row.errorFingerprint : '',
    retryAfterMs: Math.floor(number(row?.retryAfterMs)),
    at: Math.floor(number(row?.at) || Date.now())
  };
  const duplicateIndex = item.correlationKey
    ? state.events.findIndex(existing => existing.correlationKey === item.correlationKey && existing.service === item.service)
    : -1;
  if (duplicateIndex >= 0) {
    const existing = state.events[duplicateIndex];
    state.events[duplicateIndex] = {
      ...existing,
      ...item,
      errorCode: item.errorCode || existing.errorCode || '',
      retryAfterMs: Math.max(number(existing.retryAfterMs), item.retryAfterMs),
      status: item.status || existing.status,
      requestBytes: Math.max(number(existing.requestBytes), item.requestBytes),
      responseBytes: Math.max(number(existing.responseBytes), item.responseBytes),
      transferSize: Math.max(number(existing.transferSize), item.transferSize),
      encodedBodySize: Math.max(number(existing.encodedBodySize), item.encodedBodySize),
      decodedBodySize: Math.max(number(existing.decodedBodySize), item.decodedBodySize),
      durationMs: Math.max(number(existing.durationMs), item.durationMs),
      cached: existing.cached || item.cached,
      unknownBytes: existing.unknownBytes && item.unknownBytes,
      source: [...new Set([existing.source, item.source].filter(Boolean))].join('+')
    };
  } else {
    state.events.unshift(item);
  }
  pruneState();
  scheduleSave();
  window.dispatchEvent(new CustomEvent('cloud-usage:updated'));
  return item;
};

export const recordCloudUsage = row => {
  try { return recordUsageUnsafe(row); } catch { return null; }
};

export const recordSuppressedCloudAttempt = ({ action = '', reason = 'client_guard', service = 'cloud_functions', initiator = '' } = {}) =>
  recordCloudUsage({
    service: 'client_guard',
    operation: 'suppressed',
    action: safe(action),
    host: service,
    suppressed: true,
    suppressionReason: safe(reason),
    initiator: initiator || captureInitiator(),
    exact: true
  });

function rpcMode(action,body){
  if(!['game_draft','signal_send','chat_poll','chat_sync','push_poll','game_invite_list_v2'].includes(action))return '';
  try{
    const data=JSON.parse(body);
    if(action==='game_draft')return data.write?'draft_write':data.recoveryInfo?'recovery':'draft_read';
    if(action==='signal_send')return ['offer','answer','ice'].includes(data.type)?data.type:'';
    if(action==='chat_sync')return data.snapshot?'full':(data.cursor?'revision':'initial');
    return data.forceFull?'full':(data.knownRev||data.knownMsgRev||data.revision)?'revision':'initial';
  }catch{return '';}
}
export const meteredJsonFetch = async (url, { action = '', service = 'cloud_functions', operation = 'invoke', trigger = 'unknown', modeReason = 'unknown', init = {} } = {}) => {
  const startedAt = performance.now();
  const initiator = captureInitiator();
  const context = runtimeContext();
  const concurrentAtStart = ++inFlight;
  maxInFlight = Math.max(maxInFlight, inFlight);
  const requestBody = typeof init.body === 'string' ? init.body : init.body == null ? '' : JSON.stringify(init.body);
  const requestCorrelationKey = correlationKey();
  const headers = new Headers(init.headers || {});
  headers.set('X-Vi3-Correlation', requestCorrelationKey);
  let status = 0;
  let responseText = '';
  try {
    const target = new URL(url,location.href);
    explicitStarts.push({endpoint:target.origin+target.pathname,at:performance.now()});
    if(explicitStarts.length>512)explicitStarts.shift();
    const response = await fetch(url, { ...init, headers, body: requestBody || init.body });
    status = response.status;
    responseText = await response.text();
    let result = {};
    try {
      result = JSON.parse(responseText || '{}') || {};
    } catch {}
    recordCloudUsage({
      service,
      operation,
      action, trigger, modeReason,
      host: new URL(url, location.href).host,
      correlationKey: requestCorrelationKey,
      status,
      requestBytes: bytes(requestBody),
      responseBytes: bytes(responseText),
      durationMs: performance.now() - startedAt,
      serverUsage: result?.usage,
      rpcMode:rpcMode(action,requestBody),
      batchErrors:action==='chat_send_batch_v2'&&Array.isArray(result?.results)?result.results.filter(x=>x?.ok!==true).length:0,
      errorCode: status >= 400 || result?.ok === false ? safe(result?.errorCode || result?.error || result?.reason || result?.code || `http_${status}`) : '',
      errorFingerprint: await errorFingerprint(status >= 400 || result?.ok === false ? result?.errorCode || result?.error || result?.reason || result?.code || '' : ''),
      retryAfterMs: responseRetryAfterMs(response),
      initiator,
      concurrentAtStart,
      context,
      exact: true
    });
    return { response, result, responseText };
  } catch (error) {
    recordCloudUsage({
      service,
      operation,
      action, trigger, modeReason,
      host: new URL(url, location.href).host,
      correlationKey: requestCorrelationKey,
      status,
      errorCode: error?.name === 'AbortError' ? 'AbortError' : error?.message || 'network error',
      requestBytes: bytes(requestBody),
      responseBytes: bytes(responseText),
      durationMs: performance.now() - startedAt,
      initiator,
      concurrentAtStart,
      context,
      exact: true
    });
    throw error;
  } finally {
    inFlight = Math.max(0, inFlight - 1);
  }
};

export const recordYandexStorageResponse = ({ url, method = 'GET', response, responseBytes = 0, durationMs = 0, cached = false, correlationKey = '' } = {}) => {
  let host = '';
  try {
    host = new URL(url, location.href).host;
  } catch {}
  if (!host.endsWith('storage.yandexcloud.net')) return null;
  return recordCloudUsage({
    service: 'object_storage',
    operation: safe(method || 'GET').toUpperCase(),
    host,
    correlationKey: safe(correlationKey),
    status: Number(response?.status || 0),
    responseBytes: Math.floor(number(responseBytes || response?.headers?.get?.('content-length'))),
    durationMs,
    cached,
    estimated: true
  });
};

// These inherited rates are a scenario, NOT verified current tariffs or an invoice.
const defaultRates = { ydbMillionRu: 24.64, functionMillion: 18.97, storageGet10000: 0.46,
  storageWrite1000: 0.5692, storageEgressGiB: 1.67994, functionEgressGiB: 1.42 };
const rates = () => ({ ...defaultRates, ...(window.APP_CONFIG?.CLOUD_USAGE_RATES || {}) });
// Marginal RU price derived from the supplied 2026-12-16 billing export.
// Free tier belongs to the whole billing account, never to one browser/device.
const ydbCost = row => number(row.ydbConsumedRu) * number(rates().ydbMillionRu) / 1e6;
const operationCost = row => {
  if (row.suppressed || row.cached) return 0;
  const rate = rates();
  if (row.service === 'cloud_functions' && row.operation === 'invoke') return row.calls * number(rate.functionMillion) / 1e6;
  if (['object_storage', 'object_storage_media'].includes(row.service)) {
    if (['GET', 'HEAD', 'OPTIONS', 'RANGE'].includes(row.operation)) return row.calls * number(rate.storageGet10000) / 1e4;
    if (['PUT', 'POST', 'PATCH', 'LIST'].includes(row.operation)) return row.calls * number(rate.storageWrite1000) / 1e3;
  }
  return 0;
};
const egressCost = rows => rows.reduce((sum, row) => {
  if (row.cached || row.suppressed) return sum;
  const rate = rates(), gib = number(row.responseBytes) / 1024 ** 3;
  if (['object_storage', 'object_storage_media'].includes(row.service)) return sum + gib * number(rate.storageEgressGiB);
  if (row.service === 'cloud_functions') return sum + gib * number(rate.functionEgressGiB);
  return sum;
}, 0);

const USAGE_GROUPS={music:'Музыка',statistics:'Статистика',achievements:'Достижения',games:'Игры',messages:'Сообщения и звонки',backup:'Бэкап',social:'Друзья и уведомления',account:'Аккаунт и кошелёк',resources:'Ресурсы приложения',other:'Прочее'};
export const classifyCloudUsage = row => {
  const a=String(row.action||'');
  if(/^backup[:_]/.test(a))return 'backup';
  if(/^(game_|room_|signal_|ranked_|lan_|nearby_game|leaderboard_)/.test(a))return 'games';
  if(/^(chat_|voice_|crypto_|rtc_config)/.test(a))return 'messages';
  if(/^(achievement_|loyalty_|pwa_|sleep_timer)/.test(a))return 'achievements';
  if(/^(listen_|logical_listen|playback_|favorite_|music_)/.test(a)||row.service==='object_storage_media')return 'music';
  if(/^(stat|analytics)/.test(a))return 'statistics';
  if(/^(friend|presence_|push_|webpush_|nearby_friend)/.test(a))return 'social';
  if(/^(social_session|account_|profile_|wallet_|timezone_)/.test(a))return 'account';
  if(a==='RESOURCE'||row.service==='object_storage')return 'resources';
  return 'other';
};
const classifyDiagnosticChannel = row => {
  const action=String(row?.action||'');
  const stage=String(row?.stage||'');
  if(/^voice_(?:call_|history|log)/.test(action))return {area:'voice',channel:'voice.direct'};
  if(/^chat_peer_(?:register|signal_)/.test(action))return {area:'chat',channel:'chat.p2p_signaling'};
  if(/^chat_(?:poll|send|update|delete|delivery|read|settings|clear|purge|message)/.test(action))return {area:'chat',channel:'chat.general'};
  if(/^(?:push_|webpush_)/.test(action)||/^(?:push_|sw_push)/.test(stage))return {area:'chat',channel:'chat.push'};
  if(/^game_chat_/.test(action)||/^(?:game_chat|chat_game)_/.test(stage))return {area:'chat',channel:'chat.game'};
  if(/^(?:game_|room_|signal_|ranked_|lan_|nearby_game|leaderboard_)/.test(action))return {area:'game',channel:'game.network'};
  if(/^(?:achievement_|loyalty_)/.test(action))return {area:'achievements',channel:'achievements.rewards'};
  if(/^(?:listen_|logical_listen|playback_|favorite_|music_)/.test(action))return {area:'music',channel:'music.playback'};
  if(/^friends_(?:chat|direct)/.test(stage))return {area:'chat',channel:'chat.general'};
  if(/^friends_(?:voice|call)/.test(stage))return {area:'voice',channel:'voice.direct'};
  if(/^rpc_(?:send|result|queue)$/.test(stage)&&/^game_/.test(action))return {area:'game',channel:'game.network'};
  if(['game_host','game_network'].includes(String(row?.source||''))||String(row?.stage||'').startsWith('host_'))return {area:'game',channel:'game.network'};
  if(/^(?:friend|presence_|nearby_friend)/.test(action)||/^invite_/.test(action))return {area:'social_other',channel:'social.other'};
  if(/^(?:diagnostic_|cloud_usage_|measurement_)/.test(action))return {area:'platform',channel:'platform.diagnostics'};
  return {area:'unclassified',channel:'unclassified'};
};
const diagnosticAreaSummary = (rows, friendsEvents=[], gameEvents=[]) => {
  const data=new Map();
  const add=(key,kind,item)=>{
    let x=data.get(key);if(!x){x={area:kind.area,channel:kind.channel,requestCount:0,queryCount:0,serverRu:0,errors:0,latencyMs:[],localEvents:0,unclassified:kind.area==='unclassified'};data.set(key,x);}
    if(item.local){x.localEvents++;if(item.durationMs>0)x.latencyMs.push(item.durationMs);if(item.outcome==='error'||item.outcome==='timeout')x.errors++;}
    else {x.requestCount+=number(item.calls);x.queryCount+=number(item.queryCount);x.serverRu+=number(item.ydbConsumedRu);x.errors+=number(item.errors);if(item.sync?.latency?.length)x.latencyMs.push(...item.sync.latency);}
  };
  for(const row of rows){const kind=classifyDiagnosticChannel(row);add(`${kind.area}:${kind.channel}`,kind,row);}
  for(const row of friendsEvents){const kind=classifyDiagnosticChannel(row);add(`${kind.area}:${kind.channel}`,kind,{...row,local:true});}
  for(const row of gameEvents){const kind=classifyDiagnosticChannel(row);add(`${kind.area}:${kind.channel}`,kind,{...row,local:true});}
  return [...data.values()].map(x=>{const vals=x.latencyMs.sort((a,b)=>a-b);const percentile=p=>vals.length?vals[Math.min(vals.length-1,Math.ceil(vals.length*p)-1)]:0;return{...x,p50Ms:percentile(.5),p95Ms:percentile(.95),latencyMs:undefined};}).sort((a,b)=>a.area.localeCompare(b.area)||a.channel.localeCompare(b.channel));
};
const usageCategories = rows => {
  const groups=Object.entries(USAGE_GROUPS).map(([id,label])=>({id,label,calls:0,queryCount:0,errors:0,observedCostRub:0,projected10000Rub:0,actions:[]}));
  for(const row of rows){const g=groups.find(g=>g.id===classifyCloudUsage(row));g.calls+=number(row.calls);g.queryCount+=number(row.queryCount);g.errors+=number(row.errors);
    g.observedCostRub+=ydbCost(row)+operationCost(row)+egressCost([row])+number(row.internalWebPushCalls)*number(rates().functionMillion)/1e6;
    g.actions.push({action:row.action,calls:row.calls,queryCount:row.queryCount});}
  const total=groups.reduce((s,g)=>s+g.observedCostRub,0);
  return groups.map(g=>({...g,projected10000Rub:g.observedCostRub*10000,costSharePct:total?100*g.observedCostRub/total:0}));
};
export const getCloudUsageSnapshot = () => {
  const changed = pruneState();
  if (changed) saveState();
  const events = state.events.map(item => ({ ...item, serverUsage: { ...item.serverUsage }, context: { ...item.context } }));
  const allRows = aggregateEvents(events);
  const rows = allRows.filter(row => !row.suppressed);
  const suppressedRows = allRows.filter(row => row.suppressed);
  const directCost = rows.reduce((sum, row) => sum + operationCost(row), 0);
  const internalInvocationCost = rows.reduce((sum, row) => sum + number(row.internalWebPushCalls), 0) * number(rates().functionMillion) / 1e6;
  const measuredYdbRu = rows.reduce((sum,row)=>sum+number(row.ydbConsumedRu),0);
  const measuredYdbCost = rows.reduce((sum,row)=>sum+ydbCost(row),0);
  const missingYdbQueries = rows.reduce((sum,row)=>sum+number(row.ydbRuMissingQueries),0);
  const observedCost = directCost + internalInvocationCost + egressCost(rows) + measuredYdbCost;
  const observedFromAt = events.length ? Math.min(...events.map(e=>e.at)) : Date.now();
  const observedUntilAt = Date.now();
  return {
    version: VERSION,
    costModel: { kind: 'partial_scenario_not_invoice', users: 10000, verified: false,
      rates: rates(), rateOrigin: 'YDB=24.64_RUB_per_million_RU_from_2026-12-16_export;_other_rates_legacy_scenario_or_override',
      ydbFreeTierPolicy: 'marginal_cost_before_account_wide_free_tier',
      missingRuPolicy: 'unknown_not_zero_not_upper_bound',
      rounding: 'ceil_for_display_only',
      excludes: ['unreported YDB RU and background server invocations', 'function compute/memory/billing rounding', 'logging', 'storage capacity', 'Cloud.ru tariffs', 'unobserved server traffic', 'free tiers and discounts', 'unseen worker/P2P traffic'] },
    windowMs: WINDOW_MS,
    observationCoverage: { httpResourceTiming: typeof PerformanceObserver !== 'undefined', unknownHosts: true, urlBodiesStored: false, queryStringsStored: false, webRtcPacketBytes: false, otherOriginsIframes: false, workerRequestsRequireExplicitReporting: true },
    observedFromAt,
    observedUntilAt,
    observedWindowMs: Math.max(0,observedUntilAt-observedFromAt),
    updatedAt: state.updatedAt,
    measurement: diagnosticSummary(events,getBattleJournal(),{cloudDropped:state.droppedEvents,cloudCapacity:MAX_EVENTS,retained:events.length,gameDropped:getGameDiagnostics().dropped,gameCapacity:600,persistenceErrors:state.persistenceErrors}),
    rows,
    categories:usageCategories(rows),
    diagnosticAreas:diagnosticAreaSummary(rows,getFriendsDiagnostics().events||[],getGameDiagnostics().events||[]),
    importedServerCosts:getYdbServerCosts(),
    suppressedRows,
    recent: events,
    totals: {
      calls: rows.reduce((sum, row) => sum + row.calls, 0),
      networkCalls: rows.reduce((sum, row) => sum + (row.cached ? 0 : row.calls), 0),
      cacheHits: rows.reduce((sum, row) => sum + row.cacheHits, 0),
      unknownMediaOperations: events.filter(item => item.unknownBytes === true).length,
      suppressedAttempts: suppressedRows.reduce((sum, row) => sum + row.calls, 0),
      errors: rows.reduce((sum, row) => sum + row.errors, 0),
      requestBytes: rows.reduce((sum, row) => sum + row.requestBytes, 0),
      responseBytes: rows.reduce((sum, row) => sum + row.responseBytes, 0),
      queryCount: rows.reduce((sum, row) => sum + row.queryCount, 0),
      casAttempts: rows.reduce((sum, row) => sum + row.casAttempts, 0),
      casConflicts: rows.reduce((sum, row) => sum + row.casConflicts, 0),
      internalWebPushCalls: rows.reduce((sum, row) => sum + row.internalWebPushCalls, 0),
      authorityCalls: rows.reduce((sum, row) => sum + row.authorityCalls, 0),
      diskApiCalls: rows.reduce((sum, row) => sum + row.diskApiCalls, 0),
      diskListCalls: rows.reduce((sum, row) => sum + row.diskListCalls, 0),
      diskDownloadCalls: rows.reduce((sum, row) => sum + row.diskDownloadCalls, 0),
      diskUploadCalls: rows.reduce((sum, row) => sum + row.diskUploadCalls, 0),
      diskDeleteCalls: rows.reduce((sum, row) => sum + row.diskDeleteCalls, 0),
      diskMkdirCalls: rows.reduce((sum, row) => sum + row.diskMkdirCalls, 0),
      redirects: rows.reduce((sum, row) => sum + row.redirects, 0),
      serverDurationMs: rows.reduce((sum, row) => sum + row.serverDurationMs, 0),
      serverUsageCalls: rows.reduce((sum, row) => sum + row.serverUsageCalls, 0),
      ydbConsumedRu: measuredYdbRu,
      ydbCostRub: measuredYdbCost,
      ydbRuMissingQueries: missingYdbQueries,
      ydbRuAttempts: rows.reduce((sum,row)=>sum+number(row.ydbRuAttempts),0),
      ydbRuReportedAttempts: rows.reduce((sum,row)=>sum+number(row.ydbRuReportedAttempts),0),
      observedCostRub: observedCost,
      projected10000Rub: observedCost * 10000,
      unpricedCalls: rows.filter(row => !row.cached && !['cloud_functions', 'object_storage', 'object_storage_media'].includes(row.service)).reduce((n, row) => n + row.calls, 0)
    },
    diagnostics: buildDiagnostics(events),
    unknown: [
      'Неполученные YDB RU неизвестны; queryCount не переводится в RU',
      'Серверные таймеры не видны браузеру; ydb_cost и game_invite_sweep анализируются отдельно',
      'durationMs — wall time функции, а не официальный execution billing',
      'cold starts и округление Cloud Functions',
      'Cloud Logging bytes',
      'официальная стоимость Disk API: счётчики Backup Proxy показывают операции, но не заменяют биллинг',
      'Resource Timing не доказывает отсутствие оплаты; нулевые размеры при CORS — неизвестность, не бесплатный трафик',
      'Проекция 10 000 повторяет это же окно поведения, не прогноз за сутки или месяц',
      'Общие расходы аккаунта не равны сумме наблюдений устройств; фоновые worker/P2P запросы могут быть невидимы'
    ]
  };
};
export const getCloudTrafficSummary = () => {
  pruneState();
  const rows = state.events.filter(item => !item.suppressed && !item.cached);
  const sum = filter => rows.filter(filter).reduce((total, item) => total + number(item.responseBytes || item.transferSize || item.encodedBodySize), 0);
  const wifi = sum(item => item.context?.networkType !== 'cellular');
  const cellular = sum(item => item.context?.networkType === 'cellular');
  return {
    type: window.NetPolicy?.getPlatform?.()?.supportsNetControl ? 'split' : 'general',
    periodLabel: '24 часа',
    wifi: { total: wifi, period: wifi },
    cellular: { total: cellular, period: cellular },
    general: { total: wifi + cellular, period: wifi + cellular }
  };
};
const getServiceWorkerVersion = () => new Promise(resolve => {
  const controller = navigator.serviceWorker?.controller;
  if (!controller) return resolve('');
  const channel = new MessageChannel();
  const timer = setTimeout(() => resolve('timeout'), 800);
  channel.port1.onmessage = event => {
    clearTimeout(timer);
    resolve(safe(event.data?.version));
  };
  controller.postMessage({ type: 'GET_SW_VERSION' }, [channel.port2]);
});

const jsonArrayLength = key => {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(value) ? value.length : 0;
  } catch {
    return -1;
  }
};

export const buildCloudUsageReport = async () => {
  const snapshot = getCloudUsageSnapshot();
  const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  const storage = await navigator.storage?.estimate?.().catch(() => null);
  const backoff = window.SocialSessionDiagnostics?.getBackoffState?.() || null;
  const activity = window.AppActivity?.getState?.() || {};
  const backupScheduler = window.BackupSyncEngine?.getSchedulerState?.() || null;
  return {
    schema: 'vi3-cloud-usage-report-v4',
    summary: snapshot.measurement,
    deviceLabel: reportDeviceLabel(),
    pushDecisions: await readPushJournal(),
    rpcEfficiency: {
      measurement: 'YDB query calls; not consumed RU or billing',
      rows: snapshot.rows.map(row => ({
        action: row.action,
        calls: row.calls,
        queryCount: row.queryCount,
        queriesPerCall: row.calls > 0 ? Math.round(100 * row.queryCount / row.calls) / 100 : 0
      })).sort((a, b) => b.queryCount - a.queryCount)
    },
    privacy: {
      requestBodiesIncluded: false,
      responseBodiesIncluded: false,
      headersIncluded: false,
      oauthTokensIncluded: false,
      socialSessionsIncluded: false,
      userIdentifiersIncluded: false,
      trackIdentifiersIncluded: false
    },
    generatedAt: Date.now(),
    generatedAtIso: new Date().toISOString(),
    app: {
      version: safe(window.APP_CONFIG?.APP_VERSION || window.VERSION),
      buildDate: safe(window.APP_CONFIG?.BUILD_DATE || window.BUILD_DATE),
      serviceWorkerVersion: await getServiceWorkerVersion()
    },
    environment: {
      userAgent: safe(navigator.userAgent).slice(0, 400),
      language: safe(navigator.language),
      timezone: safe(Intl.DateTimeFormat().resolvedOptions().timeZone),
      platform: window.Utils?.getPlatform?.() || {},
      screen: { width: number(screen.width), height: number(screen.height), pixelRatio: number(devicePixelRatio) },
      hardwareConcurrency: number(navigator.hardwareConcurrency),
      deviceMemoryGb: number(navigator.deviceMemory),
      online: navigator.onLine !== false,
      connection: {
        type: safe(connection?.type),
        effectiveType: safe(connection?.effectiveType),
        downlinkMbps: number(connection?.downlink),
        rttMs: number(connection?.rtt),
        saveData: connection?.saveData === true
      }
    },
    runtime: {
      visibility: document.visibilityState,
      activity,
      playback: {
        playing: window.playerCore?.isPlaying?.() === true,
        provider: safe(window.playerCore?.currentProvider),
        quality: safe(window.playerCore?.qMode)
      },
      socialServerBackoff: backoff,
      pageAgeMs: Math.floor(performance.now()),
      storage: storage ? { usageBytes: number(storage.usage), quotaBytes: number(storage.quota) } : null
    },
    queues: {
      favoriteMirrorOutbox: jsonArrayLength('favoriteMirror:outbox:v1'),
      listeningCompletionOutbox: window.ListeningReceipts?.getCompletionOutboxSnapshot?.().length ?? jsonArrayLength('listeningReceipts:completionOutbox:v1'),
      backupDirty: (backupScheduler?.dirtyDomains || []).length > 0,
      backupDirtyDomains: [...(backupScheduler?.dirtyDomains || [])],
      backupNextSyncAt: number(backupScheduler?.nextSyncAt),
      backupContinuationAt: number(backupScheduler?.continuationAt),
      backupLastFullSyncAt: number(backupScheduler?.lastFullSyncAt),
      backupBlockReason: safe(backupScheduler?.blockReason),
      backupBlockUntil: number(backupScheduler?.blockUntil)
    },
    friendsDiagnostics: getFriendsDiagnostics(),
    gameDiagnostics: getGameDiagnostics(),
    cloudUsage: snapshot
  };
};

const reportDeviceLabel = () => {
  const platform=window.Utils?.getPlatform?.()||{};const ua=safe(navigator.userAgent);
  if(platform.isIOS||/iPhone|iPad|iPod/i.test(ua)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1))return /iPad/i.test(ua)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1)?'iPad':'IPhone';
  if(platform.isAndroid||/Android/i.test(ua))return 'Android';if(/Windows|Macintosh|Mac OS X|Linux/i.test(ua))return 'Desktop';return 'UnknownDevice';
};
const reportFilename = () => `${reportDeviceLabel()}-vi3-cloud-usage-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`;

export const downloadCloudUsageReport = async () => {
  const report = await buildCloudUsageReport();
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = reportFilename();
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  rememberDiagnosticExport(report.summary);
  setTimeout(() => {
    URL.revokeObjectURL(url);
    link.remove();
  }, 5000);
  return report;
};

export const copyCloudUsageReport = async () => {
  const report = await buildCloudUsageReport();
  await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
  rememberDiagnosticExport(report.summary);
  return report;
};

export const resetCloudUsage = () => {
  clearGameDiagnostics();
  state = empty();
  maxInFlight = inFlight;
  saveState();
  window.dispatchEvent(new CustomEvent('cloud-usage:updated'));
  return getCloudUsageSnapshot();
};

let mediaObserver = null;
const seenMediaEntries = new Set();

const classifyHost = host => {
  const is = domain => host === domain || host.endsWith('.' + domain);
  if (is('functions.yandexcloud.net')) return 'cloud_functions';
  if (is('storage.yandexcloud.net') || is('website.yandexcloud.net')) return 'object_storage';
  if (is('cloud.ru')) return 'cloudru';
  if (is('archive.org')) return 'archive';
  if (is('jsdelivr.net')) return 'jsdelivr';
  if (is('githubusercontent.com') || is('github.io') || is('github.com')) return 'github';
  if (is('yandex.net') || is('disk.yandex.ru') || is('cloud-api.yandex.net')) return 'yandex_disk';
  return '';
};
const observeMediaEntry = async entry => {
  let url;
  try { url = new URL(entry.name, location.href); } catch { return; }
  if (!['http:','https:'].includes(url.protocol)) return;
  const service = classifyHost(url.hostname) || 'unclassified';
  if (service === 'cloud_functions') {
    const start = number(entry.startTime);
    const index = explicitStarts.findIndex(item => item.endpoint === url.origin + url.pathname && start >= item.at - 2 && start <= item.at + 1000);
    if (index >= 0) { explicitStarts.splice(index,1); return; } // explicit wrapper owns this request
  }
  // SW messages are authoritative for cache/network; page RT cannot expose its subrequests.
  if (number(entry.workerStart) > 0) return;
  const media = /\.(mp3|ogg|m4a|aac|flac)(?:$|[?#])/i.test(url.href);
  // Existing explicit wrappers own fetch/XHR storage requests; observe passive media/static only.
  if (service === 'object_storage' && ['fetch', 'xmlhttprequest'].includes(entry.initiatorType)) return;
  const key = `${service}:${number(entry.startTime)}:${number(entry.duration)}:${number(entry.transferSize)}`;
  if (seenMediaEntries.has(key)) return;
  seenMediaEntries.add(key);
  if (seenMediaEntries.size > 1024) seenMediaEntries.delete(Array.from(seenMediaEntries)[0]);
  const transfer = number(entry.transferSize), encoded = number(entry.encodedBodySize);
  const cached = transfer === 0 && encoded > 0;
  recordCloudUsage({
    resourceClass:/\.(mp3|ogg|m4a|aac|flac)$/i.test(url.pathname)?'audio':/\.js$/i.test(url.pathname)?'js':/albums.*\.json$/i.test(url.pathname)?'album_json':/\.json$/i.test(url.pathname)?'json':/\.(jpg|jpeg|png|webp|avif)$/i.test(url.pathname)?'cover':'other', service: service === 'object_storage' && media ? 'object_storage_media' : service,
    operation: cached ? 'CACHE_HIT' : Number(entry.responseStatus) === 206 ? 'RANGE' : 'GET',
    action: media ? 'MEDIA' : 'RESOURCE', host: url.host,
    status: number(entry.responseStatus), cached,
    responseBytes: cached ? 0 : encoded || transfer,
    transferSize: transfer, encodedBodySize: encoded,
    unknownBytes: !transfer && !encoded, rangeRequest: Number(entry.responseStatus) === 206,
    resourceKey: await resourceKey(url.origin + url.pathname),
    initiator: safe(entry.initiatorType || 'other').slice(0,40),
    durationMs: number(entry.duration), estimated: true, source: 'resource_timing'
  });
};

export const initHowlerMediaObserver = () => {
  if (mediaObserver || !('PerformanceObserver' in window)) return false;
  try {
    mediaObserver = new PerformanceObserver(list => {
      list.getEntries().forEach(entry => observeMediaEntry(entry).catch(() => null));
    });
    mediaObserver.observe({ type: 'resource', buffered: true });
    return true;
  } catch {
    mediaObserver = null;
    return false;
  }
};

let networkObserverInitialized = false;
export const initCloudNetworkObserver = () => {
  if (networkObserverInitialized) return;
  networkObserverInitialized = true;

  navigator.serviceWorker?.addEventListener?.('message', event => {
    const data = event.data || {};
    if (!['YANDEX_CACHE_HIT', 'YANDEX_NETWORK_FETCH'].includes(data.type)) return;
    recordCloudUsage({
      service: classifyHost(safe(data.host)) || 'unclassified',
      operation: data.type === 'YANDEX_CACHE_HIT' ? 'CACHE_HIT' : safe(data.method || 'GET').toUpperCase(),
      action: data.type,
      host: safe(data.host),
      correlationKey: safe(data.correlationKey),
      resourceKey: safe(data.resourceKey),
      status: Number(data.status || 0),
      responseBytes: Number(data.responseBytes || 0),
      durationMs: Number(data.durationMs || 0),
      cached: data.type === 'YANDEX_CACHE_HIT',
      estimated: true,
      source: 'service_worker'
    });
  });

  initHowlerMediaObserver();
};

window.CloudUsageMeter = {
  classifyDiagnosticChannel,
  recordGameDiagnostic,
  getGameDiagnostics,
  getSnapshot: getCloudUsageSnapshot,
  getTrafficSummary: getCloudTrafficSummary,
  buildReport: buildCloudUsageReport,
  downloadReport: downloadCloudUsageReport,
  copyReport: copyCloudUsageReport,
  initNetworkObserver: initCloudNetworkObserver,
  reset: resetCloudUsage,
  record: recordCloudUsage,
  recordSuppressed: recordSuppressedCloudAttempt
};

export default window.CloudUsageMeter;
