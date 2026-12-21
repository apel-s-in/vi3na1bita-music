'use strict';
const crypto = require('crypto');
const roomLifecycle = require('./room-lifecycle.js');
const { AsyncLocalStorage } = require('async_hooks');
const ydbMod = require('ydb-sdk');
const { createCostState, snapshotCost, executeMeasured } = require('./ydb-cost-meter.js');
const YDB_METADATA_AUTH_MODULE = '@yandex-cloud/nodejs-sdk/dist/token-service/metadata-token-service';
const ydbMetadataAuthAvailable = (() => {
  try {
    require.resolve(YDB_METADATA_AUTH_MODULE);
    return true;
  } catch {
    return false;
  }
})();
const {
  DEFAULT_LEASE_MS: BACKUP_COORDINATOR_LEASE_MS,
  authorizeCoordinatorLease,
  claimCoordinatorLease,
  completeCoordinatorLease,
  normalizeCoordinatorState,
  publicCoordinatorState,
  releaseCoordinatorLease,
  renewCoordinatorLease
} = require('./backup-coordinator.js');
let driverPromise = null;
const usageStorage = new AsyncLocalStorage();
const currentUsage = () => usageStorage.getStore() || null;
const CFG = {
  endpoint: process.env.YDB_ENDPOINT || '',
  database: process.env.YDB_DATABASE || '',
  prefix: process.env.YDB_TABLE_PREFIX || 'vi3_',
  adminSecret: process.env.ADMIN_SECRET || '',
  corsOrigins: String(process.env.CORS_ORIGINS || 'https://vi3na1bita.website.yandexcloud.net,https://apel-s-in.github.io')
    .split(',')
    .map(x => x.trim())
    .filter(Boolean),
  presenceTtlMs: num(process.env.PRESENCE_TTL_MS, 120000),
  friendInviteTtlMs: num(process.env.FRIEND_INVITE_TTL_MS, 604800000),
  gameInviteTtlMs: num(process.env.GAME_INVITE_TTL_MS, 30000),
  roomTtlMs: num(process.env.ROOM_TTL_MS, 86400000),
  roomJoinTokenTtlMs: Math.max(30000, Math.min(num(process.env.ROOM_JOIN_TOKEN_TTL_MS, 120000), 10 * 60 * 1000)),
  signalTtlMs: num(process.env.SIGNAL_TTL_MS, 600000),
  nearbyTtlMs: num(process.env.NEARBY_TTL_MS, 300000),
  vapidPublicKey: safe(process.env.VAPID_PUBLIC_KEY || ''),
  turnUrls: String(process.env.TURN_URLS || '')
    .split(',')
    .map(x => x.trim())
    .filter(Boolean),
  turnUsername: safe(process.env.TURN_USERNAME || ''),
  turnCredential: safe(process.env.TURN_CREDENTIAL || ''),
  turnDisabled: safe(process.env.TURN_DISABLED || '1') === '1',
  webPushFunctionUrl: safe(process.env.WEBPUSH_FUNCTION_URL || ''),
  webPushSecret: safe(process.env.WEBPUSH_SECRET || ''),
  socialSessionSecret: safe(process.env.SOCIAL_SESSION_SECRET || ''),
  socialSessionTtlMs: Math.max(300000, Math.min(num(process.env.SOCIAL_SESSION_TTL_MS, 1200000), 3600000)),
  chatE2eeV2: safe(process.env.CHAT_E2EE_V2 || '0') === '1',
  chatHeadEnabled: safe(process.env.CHAT_HEAD_ENABLED || '0') === '1',
  listeningReceiptsShadow: safe(process.env.LISTENING_RECEIPTS_SHADOW || '1') === '1',
  listeningContextRewardsShadow: safe(process.env.LISTENING_CONTEXT_REWARDS_SHADOW || '1') === '1',
  favoriteRewardsShadow: safe(process.env.FAVORITE_REWARDS_SHADOW || '1') === '1',
  featureRewardsShadow: safe(process.env.FEATURE_REWARDS_SHADOW || '1') === '1',
  schedulerSecret: safe(process.env.SCHEDULER_SECRET || ''),
  listenHeartbeatMinMs: Math.max(5000, Math.min(num(process.env.LISTEN_HEARTBEAT_MIN_MS, 8000), 30000)),
  listenHeartbeatMaxGapMs: Math.max(30000, Math.min(num(process.env.LISTEN_HEARTBEAT_MAX_GAP_MS, 90000), 180000)),
  listenBackgroundMaxGapMs: Math.max(180000, Math.min(num(process.env.LISTEN_BACKGROUND_MAX_GAP_MS, 900000), 1800000)),
  listenSessionMaxMs: Math.max(10 * 60 * 1000, Math.min(num(process.env.LISTEN_SESSION_MAX_MS, 8 * 60 * 60 * 1000), 24 * 60 * 60 * 1000)),
  turnSharedSecret: safe(process.env.TURN_SHARED_SECRET || ''),
  turnCredentialTtlSec: Math.max(300, Math.min(num(process.env.TURN_CREDENTIAL_TTL_SEC, 3600), 86400))
};
const TABLE = `${CFG.prefix}kv_v2`;
function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
function safe(v) {
  return String(v == null ? '' : v).trim();
}
function now() {
  return Date.now();
}
function rid(prefix = 'id') {
  return `${prefix}_${now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}
function hash(v) {
  return crypto
    .createHash('sha256')
    .update(String(v || ''), 'utf8')
    .digest('hex');
}
function sortObject(value) {
  if (Array.isArray(value)) {
    return value.map(sortObject);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  return Object.keys(value)
    .sort()
    .reduce((out, key) => {
      out[key] = sortObject(value[key]);
      return out;
    }, {});
}
function stableStringify(value) {
  return JSON.stringify(sortObject(value));
}
function base64url(value) {
  return Buffer.from(value).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function base64urlDecode(value) {
  const raw = safe(value).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(raw + '='.repeat((4 - (raw.length % 4)) % 4), 'base64');
}
function hmac(value) {
  if (!CFG.socialSessionSecret) throw new Error('social_session_not_configured');
  return base64url(
    crypto
      .createHmac('sha256', CFG.socialSessionSecret)
      .update(String(value || ''), 'utf8')
      .digest()
  );
}
function timingSafeEqualText(a, b) {
  const aa = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function makeFriendId(yandexId) {
  return `ya_${hash(`friend:${safe(yandexId)}`).slice(0, 24)}`;
}
function issueSocialSession(claims = {}) {
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'VI3S' }));
  const body = base64url(JSON.stringify(claims));
  const unsigned = `${header}.${body}`;
  return `${unsigned}.${hmac(unsigned)}`;
}
function verifySocialSession(token) {
  const parts = safe(token).split('.');
  if (parts.length !== 3) throw new Error('bad_social_session');
  const unsigned = `${parts[0]}.${parts[1]}`;
  if (!timingSafeEqualText(hmac(unsigned), parts[2])) {
    throw new Error('bad_social_session');
  }
  let claims;
  try {
    claims = JSON.parse(base64urlDecode(parts[1]).toString('utf8'));
  } catch {
    throw new Error('bad_social_session');
  }
  if (!claims?.sub || !claims?.yidHash) throw new Error('bad_social_session');
  if (num(claims.exp) <= now()) throw new Error('social_session_expired');
  if (num(claims.iat) > now() + 60000) throw new Error('bad_social_session_clock');
  return claims;
}
function headerValue(event, name) {
  const headers = event?.headers || {};
  const target = String(name || '').toLowerCase();
  const key = Object.keys(headers).find(x => String(x).toLowerCase() === target);
  return key ? safe(headers[key]) : '';
}
async function verifyYandexOAuth(event, body) {
  const token = headerValue(event, 'x-yandex-oauth');
  if (!token) throw new Error('yandex_oauth_required');
  const response = await fetch('https://login.yandex.ru/info?format=json', { method: 'GET', headers: { Authorization: `OAuth ${token}`, Accept: 'application/json' } });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error('bad_yandex_oauth');
    }
    throw new Error('yandex_oauth_unavailable');
  }
  const profile = await response.json().catch(() => null);
  const yandexId = safe(profile?.id);
  if (!yandexId) throw new Error('bad_yandex_profile');
  return { yandexId, friendId: makeFriendId(yandexId), displayName: safe(body.displayName || profile.real_name || profile.display_name || profile.login || 'Слушатель').slice(0, 80), avatarUrl: safe(body.avatarUrl || '').slice(0, 400) };
}
function publicIpHash(event) {
  const h = event.headers || {};
  const raw = safe(h['x-forwarded-for'] || h['X-Forwarded-For'] || h['x-real-ip'] || h['X-Real-Ip'] || '');
  const ip = raw.split(',')[0].trim();
  return ip ? hash(`ip:${ip}`).slice(0, 32) : '';
}
function parseBody(event) {
  if (!event || typeof event !== 'object') return {};
  if (!event.body && (event.action || event.mode || event.adminSecret || event.playerId || event.userId)) {
    return event;
  }
  if (!event.body) return {};
  const text = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : String(event.body);
  try {
    return JSON.parse(text || '{}') || {};
  } catch {
    return {};
  }
}
function corsHeaders(event) {
  const h = event.headers || {};
  const origin = safe(h.origin || h.Origin || '');
  const reqHeaders = safe(h['access-control-request-headers'] || h['Access-Control-Request-Headers'] || '');
  let allow = '*';
  if (origin === 'null') {
    allow = 'null';
  } else if (CFG.corsOrigins.includes('*')) {
    allow = '*';
  } else if (CFG.corsOrigins.includes(origin)) {
    allow = origin;
  } else {
    allow = CFG.corsOrigins[0] || '*';
  }
  return { 'Access-Control-Allow-Origin': allow, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': reqHeaders || 'Content-Type, Accept, X-Requested-With, X-Vi3-Session, X-Yandex-OAuth, X-Vi3-Admin', 'Access-Control-Max-Age': '86400', 'Access-Control-Expose-Headers': 'Retry-After', Vary: 'Origin' };
}
function attachUsage(body) {
  const context = currentUsage();
  if (!context || !body || typeof body !== 'object' || Array.isArray(body)) return body;

  const usage = {
    queryDurationMs: context.queryDurationMs || 0,
    maxQueryDurationMs: context.maxQueryDurationMs || 0,
    failureSource: context.failureSource || '',
    queryCount: context.queryCount,
    serverBuild:safe(process.env.DIAGNOSTICS_BUILD || 'diagnostics-v4'),
    syncBuild:'cost2', headsEnabled:CFG.chatHeadEnabled,
    notModified:body.notModified===true,
    emptyPoll:body.ok===true && [body.items,body.messages,body.invites].some(x=>Array.isArray(x)&&!x.length),
    ...snapshotCost(context.ydbCost),
    casAttempts: context.casAttempts,
    casConflicts: context.casConflicts,
    internalWebPushCalls: context.internalWebPushCalls,
    durationMs: Math.max(0, now() - context.startedAt),
    responseBytes: 0
  };
  const output = { ...body, usage };

  for (let attempt = 0; attempt < 5; attempt++) {
    const measured = Buffer.byteLength(JSON.stringify(output), 'utf8');
    if (usage.responseBytes === measured) break;
    usage.responseBytes = measured;
  }

  return output;
}
function reply(event, statusCode, body) {
  return { statusCode, headers: { ...corsHeaders(event), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(statusCode === 429 ? { 'Retry-After': '15' } : {}) }, body: JSON.stringify(attachUsage(body)) };
}
function sanitizeId(v, max = 96) {
  return safe(v)
    .replace(/[^A-Za-z0-9._:-]/g, '')
    .slice(0, max);
}
function parseListenTrackCatalog(raw) {
  let parsed = raw;
  for (let attempt = 0; attempt < 2 && typeof parsed === 'string'; attempt++) {
    try {
      parsed = JSON.parse(parsed || '{}');
    } catch {
      parsed = {};
      break;
    }
  }

  if (!parsed || typeof parsed !== 'object') parsed = {};

  const unwrap = value => {
    if (Array.isArray(value)) return value;
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value.tracks)) return value.tracks;

    const wrapped = Object.entries(value)
      .filter(([key, item]) => key.startsWith('LISTEN_TRACK_CATALOG_') && item && typeof item === 'object' && !Array.isArray(item))
      .map(([, item]) => item);

    return wrapped.length ? Object.assign({}, ...wrapped) : value;
  };

  parsed = unwrap(parsed);
  const rows = Array.isArray(parsed)
    ? parsed
    : Object.entries(parsed).map(([uid, value]) => {
        if (Array.isArray(value)) {
          return { uid, duration: value[0], album: value[1], trackVersion: value[2] };
        }
        return { uid, ...(value && typeof value === 'object' ? value : { duration: value }) };
      });

  return new Map(rows.map(item => {
    const uid = sanitizeId(item?.uid, 160);
    const rawDuration = Number(item?.duration);
    const album = sanitizeId(item?.album, 120);
    if (!uid || !album || !Number.isFinite(rawDuration) || rawDuration < 10 || rawDuration > 7200) return null;
    const duration = Math.round(rawDuration * 1000) / 1000;
    const trackVersion = safe(item?.trackVersion).slice(0, 96) || hash(stableStringify({ uid, duration, album })).slice(0, 32);
    return [uid, Object.freeze({ uid, duration, album, trackVersion })];
  }).filter(Boolean));
}

function parseListenTrackCatalogSources(sources = []) {
  const output = new Map();
  (Array.isArray(sources) ? sources : []).forEach(source => {
    parseListenTrackCatalog(source).forEach((track, uid) => output.set(uid, track));
  });
  return output;
}

const LISTEN_TRACK_CATALOG_ENV_KEYS = Object.keys(process.env)
  .filter(key => key.startsWith('LISTEN_TRACK_CATALOG_ALBUM_'))
  .sort();

const LISTEN_TRACK_CATALOG_SOURCE_STATS = [
  ...(safe(process.env.LISTEN_TRACK_CATALOG_JSON)
    ? [{ key: 'LISTEN_TRACK_CATALOG_JSON', tracks: parseListenTrackCatalog(process.env.LISTEN_TRACK_CATALOG_JSON).size, chars: safe(process.env.LISTEN_TRACK_CATALOG_JSON).length }]
    : []),
  ...LISTEN_TRACK_CATALOG_ENV_KEYS.map(key => ({
    key,
    tracks: parseListenTrackCatalog(process.env[key]).size,
    chars: safe(process.env[key]).length
  }))
];

const LISTEN_TRACK_CATALOG = parseListenTrackCatalogSources([
  process.env.LISTEN_TRACK_CATALOG_JSON,
  ...LISTEN_TRACK_CATALOG_ENV_KEYS.map(key => process.env[key])
]);

const LISTEN_ALBUM_TRACKS = new Map();
for (const track of LISTEN_TRACK_CATALOG.values()) {
  if (!LISTEN_ALBUM_TRACKS.has(track.album)) {
    LISTEN_ALBUM_TRACKS.set(track.album, []);
  }
  LISTEN_ALBUM_TRACKS.get(track.album).push(track.uid);
}
const buildScaledRewards = ({ id, metric, targets, xpBase, xpMultiplier, channel = 'listening' }) => targets.map((target, index) => ({ id: `${id}_${index + 1}`, metric, channel, target, amount: Math.floor(xpBase * Math.pow(xpMultiplier, index)), validatorVersion: 1 }));
const buildSequentialRewards = ({ id, metric, targets, amounts, channel = 'listening' }) => {
  let cumulativeTarget = 0;
  return targets.map((target, index) => {
    const progressOffset = cumulativeTarget;
    cumulativeTarget += target;
    return { id: `${id}_${index + 1}`, metric, channel, target: cumulativeTarget, displayTarget: target, progressOffset, progression: 'sequential', amount: Math.max(0, Math.floor(num(amounts[index]))), validatorVersion: 2 };
  });
};
const FULL_REWARD_BASE_TARGETS = Object.freeze([1, 2, 5, 10, 50, 100, 150, 200, 250, 300, 400, 500, 1000, 1500, 2000, 2500]);
const FULL_REWARD_BASE_AMOUNTS = Object.freeze([5, 10, 15, 30, 50, 75, 85, 100, 125, 150, 200, 250, 500, 250, 250, 250]);
const buildFullListenRewards = fullPlays => {
  const completed = Math.max(0, Math.floor(num(fullPlays)));
  const targets = [...FULL_REWARD_BASE_TARGETS];
  if (completed >= 2500) {
    const highestRequired = 2500 + (Math.floor((completed - 2500) / 500) + 1) * 500;
    for (let target = 3000; target <= highestRequired; target += 500) {
      targets.push(target);
    }
  }
  let previousTarget = 0;
  return targets.map((target, index) => {
    const progressOffset = previousTarget;
    const displayTarget = target - previousTarget;
    previousTarget = target;
    return { id: `full_total_${index + 1}`, metric: 'fullPlays', channel: 'listening', target, displayTarget, progressOffset, progression: 'sequential', amount: FULL_REWARD_BASE_AMOUNTS[index] ?? 250, validatorVersion: 4 };
  });
};
const TIME_REWARD_BASE_HOURS = Object.freeze([1, 2, 3, 4, 5, 10, 24, 50, 100, 200, 500, 1000, 2000, 3000]);
const TIME_REWARD_BASE_AMOUNTS = Object.freeze([25, 30, 35, 40, 50, 100, 150, 200, 300, 400, 500, 500, 500, 500]);
const buildTimeRewards = totalSec => {
  const confirmedHours = Math.max(0, num(totalSec) / 3600);
  const highestRequiredHour = Math.max(3000, (Math.floor(confirmedHours / 1000) + 1) * 1000);
  const cumulativeHours = [...TIME_REWARD_BASE_HOURS];
  for (let hour = 4000; hour <= highestRequiredHour; hour += 1000) {
    cumulativeHours.push(hour);
  }
  let previousHour = 0;
  return cumulativeHours.map((hour, index) => {
    const progressOffsetHour = previousHour;
    const displayTargetHour = hour - previousHour;
    previousHour = hour;
    return { id: `time_total_${index + 1}`, metric: 'totalSec', channel: 'listening', target: hour * 3600, displayTarget: displayTargetHour * 3600, progressOffset: progressOffsetHour * 3600, progression: 'sequential', amount: TIME_REWARD_BASE_AMOUNTS[index] ?? 500, validatorVersion: 3 };
  });
};
const BASE_ACHIEVEMENT_REWARD_CATALOG = Object.freeze([
  ...buildSequentialRewards({ id: 'play_total', metric: 'validPlays', targets: [1, 10, 25, 50, 70, 100, 250, 500, 1000, 5000, 10000, 15000, 20000], amounts: [10, 15, 20, 25, 35, 50, 75, 100, 150, 200, 300, 400, 500] }),
  ...buildScaledRewards({ id: 'unique_tracks', metric: 'uniqueTracks', targets: [5, 10, 16, 50, 100], xpBase: 20, xpMultiplier: 1.5 }),
  ...buildScaledRewards({ id: 'one_track_full', metric: 'maxOneTrackFull', targets: [10, 25, 100, 500], xpBase: 50, xpMultiplier: 2 }),
  ...buildScaledRewards({ id: 'fav_total', metric: 'favCount', channel: 'favorite', targets: [3, 5, 8, 15, 50], xpBase: 10, xpMultiplier: 1.4 }),
  { id: 'early_bird', metric: 'earlyFullPlays', channel: 'listening_context', target: 10, amount: 50, validatorVersion: 1 },
  { id: 'night_owl', metric: 'nightFullPlays', channel: 'listening_context', target: 10, amount: 50, validatorVersion: 1 },
  { id: 'weekend_warrior', metric: 'weekendValidPlays', channel: 'listening_context', target: 10, amount: 100, validatorVersion: 1 },
  { id: 'use_shuffle_5', metric: 'shuffleFullPlays', channel: 'listening_context', target: 5, amount: 50, validatorVersion: 1 },
  { id: 'exact_time_11_11', metric: 'exactStart1111', channel: 'listening_context', target: 1, amount: 300, validatorVersion: 1 },
  { id: 'favorites_order_5_full', metric: 'favoriteOrderedFullRun', channel: 'listening_context', target: 5, amount: 200, validatorVersion: 1 },
  { id: 'favorites_shuffle_5_full', metric: 'favoriteShuffleUniqueRun', channel: 'listening_context', target: 5, amount: 200, validatorVersion: 1 },
  { id: 'midnight_triple', metric: 'midnightTriple', channel: 'listening_context', target: 1, amount: 400, validatorVersion: 1 },
  { id: 'speed_runner', metric: 'speedRunnerObservedMs', channel: 'listening', target: 10800000, amount: 300, validatorVersion: 1 },
  { id: 'feature_lyrics', metric: 'lyricsUsed', channel: 'feature', target: 1, amount: 15, validatorVersion: 1 },
  { id: 'pwa_installed', metric: 'pwaInstalled', channel: 'feature', target: 1, amount: 200, validatorVersion: 1 },
  ...buildScaledRewards({ id: 'sleep_timer', metric: 'sleepTimerTriggers', channel: 'feature', targets: [1, 5, 10, 50], xpBase: 20, xpMultiplier: 1.5 }),
  ...[...LISTEN_ALBUM_TRACKS.keys()].map(album => ({ id: `album_complete_${album}`, metric: 'albumComplete', channel: 'listening', album, target: 1, amount: 150, validatorVersion: 1 }))
]);
function achievementRewardCatalog(progress = {}) {
  const normalized = normalizeAchievementProgress(progress, progress?.playerId);
  return [...buildFullListenRewards(normalized.fullPlays), ...buildTimeRewards(normalized.totalSec), ...BASE_ACHIEVEMENT_REWARD_CATALOG];
}
function payload(row) {
  try {
    return row?.payload_json ? JSON.parse(row.payload_json) : {};
  } catch {
    return {};
  }
}
function valueOf(x) {
  if (x == null) return null;
  if (typeof x !== 'object') return x;
  if ('textValue' in x) return x.textValue;
  if ('utf8Value' in x) return x.utf8Value;
  if ('uint64Value' in x) return Number(x.uint64Value);
  if ('int64Value' in x) return Number(x.int64Value);
  if ('boolValue' in x) return !!x.boolValue;
  if ('bytesValue' in x) return Buffer.from(x.bytesValue, 'base64').toString('utf8');
  if ('optionalValue' in x) return valueOf(x.optionalValue);
  if ('value' in x) return valueOf(x.value);
  return null;
}
function rowsOf(res) {
  const sets = Array.isArray(res?.resultSets) ? res.resultSets : res?.resultSet ? [res.resultSet] : [];
  const rs = sets.find(set => Array.isArray(set?.rows) && set.rows.length > 0) || sets.find(set => Array.isArray(set?.columns) && set.columns.length > 0) || null;
  const rows = rs?.rows || [];
  const cols = (rs?.columns || []).map(column => safe(column.name || column));
  return rows.map(row => {
    const items = row.items || row;
    if (!Array.isArray(items)) return row;
    const out = {};
    items.forEach((item, index) => {
      out[cols[index] || `c${index}`] = valueOf(item);
    });
    return out;
  });
}
async function getYdb() {
  if (driverPromise) return driverPromise;
  driverPromise = (async () => {
    if (!ydbMetadataAuthAvailable) throw new Error('ydb_metadata_auth_dependency_missing');
    const { Driver, getCredentialsFromEnv } = ydbMod;
    if (!CFG.endpoint || !CFG.database) throw new Error('ydb_env_missing');
    const driver = new Driver({ endpoint: CFG.endpoint, database: CFG.database, authService: getCredentialsFromEnv() });
    const ready = await driver.ready(10000);
    if (!ready) throw new Error('ydb_not_ready');
    return driver;
  })().catch(err => {
    driverPromise = null;
    throw err;
  });
  return driverPromise;
}
function tvUtf8(v) {
  return ydbMod.TypedValues.utf8(String(v == null ? '' : v));
}
function tvUint64(v) {
  return ydbMod.TypedValues.uint64(num(v, 0));
}
async function query(sql, params = {}) {
  const usage = currentUsage();
  if (usage) usage.queryCount++;
  const driver = await getYdb();
  const started = now();
  try {
    return await driver.tableClient.withSession(async session => executeMeasured({
      session, sdk: ydbMod, sql, params,
      state: usage ? (usage.ydbCost ||= createCostState()) : createCostState(),
      collectStats: process.env.YDB_COST_QUERY_STATS === '1'
    }));
  } catch (error) {
    if (usage) usage.failureSource = /RESOURCE_EXHAUSTED|ResourceExhausted/i.test(safe(error?.message)) ? 'ydb_resource_exhausted' : 'ydb_query_error';
    throw error;
  } finally {
    if (usage) { const elapsed = Math.max(0, now() - started); usage.queryDurationMs = (usage.queryDurationMs || 0) + elapsed; usage.maxQueryDurationMs = Math.max(usage.maxQueryDurationMs || 0, elapsed); }
  }
}
function schemaDdl() {
  return `CREATE TABLE \`${TABLE}\` (
  \`pk\` Utf8 NOT NULL,
  \`type\` Utf8,
  \`owner\` Utf8,
  \`updated_at\` Uint64,
  \`expires_at\` Timestamp,
  \`payload_json\` Utf8,
  PRIMARY KEY (\`pk\`)
)
WITH (
  TTL = Interval("PT0S") ON expires_at
);`;
}
async function initSchema() {
  try {
    await query(`
      SELECT pk
      FROM ${TABLE}
      LIMIT 1;
    `);
    return { ok: true, created: false, table: TABLE, note: 'table_ready' };
  } catch (e) {
    return { ok: false, error: 'table_missing_or_no_access', table: TABLE, ddl: schemaDdl(), details: safe(e.message || e).slice(0, 500) };
  }
}
// Point reads only; no process/global cache. Each action sees fresh YDB rows.
async function kvGetBatch(keys) {
  const unique = [...new Set(keys.map(key => String(key)))];
  if (!unique.length) return new Map();
  const declarations = unique.map((_, index) => `DECLARE $key${index} AS Utf8;`).join('\n');
  const params = Object.fromEntries(unique.map((key, index) => [`$key${index}`, tvUtf8(key)]));
  const result = await query(`
    ${declarations}
    SELECT pk, type, owner, updated_at, DateTime::ToMilliseconds(expires_at) AS expires_at, payload_json
    FROM ${TABLE}
    WHERE pk IN (${unique.map((_, index) => `$key${index}`).join(', ')});
  `, params);
  const at = now();
  return new Map(rowsOf(result)
    .filter(row => !(num(row.expires_at) > 0 && num(row.expires_at) < at))
    .map(row => [safe(row.pk), row]));
}
async function kvGet(pk) {
  const res = await query(
    `
    DECLARE $pk AS Utf8;
    SELECT pk, type, owner, updated_at, DateTime::ToMilliseconds(expires_at) AS expires_at, payload_json
    FROM ${TABLE}
    WHERE pk = $pk;
  `,
    { $pk: tvUtf8(pk) }
  );
  const row = rowsOf(res)[0] || null;
  if (!row) return null;
  if (num(row.expires_at) > 0 && num(row.expires_at) < now()) return null;
  if (row.type === 'room' && roomLifecycle.idleExpired(payload(row), now())) return null;
  return row;
}
async function kvPut({ pk, type = '', owner = '', expiresAt = 0, data = {} }) {
  await query(
    `
    DECLARE $pk AS Utf8;
    DECLARE $type AS Utf8;
    DECLARE $owner AS Utf8;
    DECLARE $updated_at AS Uint64;
    DECLARE $expires_at_ms AS Uint64;
    DECLARE $payload_json AS Utf8;

    UPSERT INTO ${TABLE} (pk, type, owner, updated_at, expires_at, payload_json)
    VALUES (
      $pk,
      $type,
      $owner,
      $updated_at,
      IF($expires_at_ms = 0, NULL, DateTime::FromMilliseconds($expires_at_ms)),
      $payload_json
    );
  `,
    { $pk: tvUtf8(pk), $type: tvUtf8(type), $owner: tvUtf8(owner), $updated_at: tvUint64(now()), $expires_at_ms: tvUint64(expiresAt), $payload_json: tvUtf8(JSON.stringify(data || {})) }
  );
  return true;
}
async function kvInsert({ pk, type = '', owner = '', expiresAt = 0, data = {} }) {
  await query(
    `
    DECLARE $pk AS Utf8;
    DECLARE $type AS Utf8;
    DECLARE $owner AS Utf8;
    DECLARE $updated_at AS Uint64;
    DECLARE $expires_at_ms AS Uint64;
    DECLARE $payload_json AS Utf8;

    INSERT INTO ${TABLE} (
      pk,
      type,
      owner,
      updated_at,
      expires_at,
      payload_json
    )
    VALUES (
      $pk,
      $type,
      $owner,
      $updated_at,
      IF($expires_at_ms = 0, NULL, DateTime::FromMilliseconds($expires_at_ms)),
      $payload_json
    );
  `,
    { $pk: tvUtf8(pk), $type: tvUtf8(type), $owner: tvUtf8(owner), $updated_at: tvUint64(now()), $expires_at_ms: tvUint64(expiresAt), $payload_json: tvUtf8(JSON.stringify(data || {})) }
  );
  return true;
}
async function kvCompareAndPut({ row, type = '', owner = '', expiresAt = 0, data = {} }) {
  const usage = currentUsage();
  if (usage) usage.casAttempts++;
  if (!row?.pk) throw new Error('cas_row_required');

  const expectedPayloadJson = safe(row.payload_json);
  if (!expectedPayloadJson) throw new Error('cas_payload_required');

  const nextUpdatedAt = Math.max(now(), num(row.updated_at) + 1);
  const result = await query(
    `
    DECLARE $pk AS Utf8;
    DECLARE $expected_payload_json AS Utf8;
    DECLARE $type AS Utf8;
    DECLARE $owner AS Utf8;
    DECLARE $next_updated_at AS Uint64;
    DECLARE $expires_at_ms AS Uint64;
    DECLARE $payload_json AS Utf8;

    UPDATE ${TABLE}
    SET
      type = $type,
      owner = $owner,
      updated_at = $next_updated_at,
      expires_at = IF($expires_at_ms = 0, NULL, DateTime::FromMilliseconds($expires_at_ms)),
      payload_json = $payload_json
    WHERE pk = $pk
      AND payload_json = $expected_payload_json
    RETURNING pk;
  `,
    {
      $pk: tvUtf8(row.pk),
      $expected_payload_json: tvUtf8(expectedPayloadJson),
      $type: tvUtf8(type),
      $owner: tvUtf8(owner),
      $next_updated_at: tvUint64(nextUpdatedAt),
      $expires_at_ms: tvUint64(expiresAt),
      $payload_json: tvUtf8(JSON.stringify(data || {}))
    }
  );

  const changed = rowsOf(result).some(item => safe(item.pk) === safe(row.pk));
  if (!changed && usage) usage.casConflicts++;
  return changed;
}
async function kvDelete(pk) {
  await query(
    `
    DECLARE $pk AS Utf8;
    DELETE FROM ${TABLE}
    WHERE pk = $pk;
  `,
    { $pk: tvUtf8(pk) }
  );
  return true;
}
async function kvDeleteIfPayload(pk, expectedPayloadJson) {
  if (!pk || !expectedPayloadJson) return false;
  const result = await query(
    `
    DECLARE $pk AS Utf8;
    DECLARE $expected_payload_json AS Utf8;

    DELETE FROM ${TABLE}
    WHERE pk = $pk
      AND payload_json = $expected_payload_json
    RETURNING pk;
  `,
    {
      $pk: tvUtf8(pk),
      $expected_payload_json: tvUtf8(expectedPayloadJson)
    }
  );
  return rowsOf(result).some(item => safe(item.pk) === safe(pk));
}
async function kvPrefix(prefix, limit = 100, newest = false) {
  const to = `${prefix}\uffff`;
  const at = now();
  const res = await query(
    `
    DECLARE $from AS Utf8;
    DECLARE $to AS Utf8;
    DECLARE $at_ms AS Uint64;
    DECLARE $lim AS Uint64;

    SELECT pk, type, owner, updated_at, DateTime::ToMilliseconds(expires_at) AS expires_at, payload_json
    FROM ${TABLE}
    WHERE pk >= $from
      AND pk < $to
      AND (
        expires_at IS NULL OR
        expires_at >= DateTime::FromMilliseconds($at_ms)
      )
    ${newest ? 'ORDER BY pk DESC' : ''}
    LIMIT $lim;
  `,
    { $from: tvUtf8(prefix), $to: tvUtf8(to), $at_ms: tvUint64(at), $lim: tvUint64(limit) }
  );
  return rowsOf(res);
}
async function kvPrefixOrdered(prefix, limit = 100, after = '', before = '') {
  const to = before || `${prefix}\uffff`;
  const at = now();
  const res = await query(
    `
    DECLARE $from AS Utf8;
    DECLARE $to AS Utf8;
    DECLARE $after AS Utf8;
    DECLARE $at_ms AS Uint64;
    DECLARE $lim AS Uint64;

    SELECT pk, type, owner, updated_at, DateTime::ToMilliseconds(expires_at) AS expires_at, payload_json
    FROM ${TABLE}
    WHERE pk >= $from AND pk > $after
      AND pk < $to
      AND (
        expires_at IS NULL OR
        expires_at >= DateTime::FromMilliseconds($at_ms)
      )
    ORDER BY pk
    LIMIT $lim;
  `,
    { $after: tvUtf8(after), $from: tvUtf8(prefix), $to: tvUtf8(to), $at_ms: tvUint64(at), $lim: tvUint64(limit) }
  );
  return rowsOf(res);
}
async function enforceRateLimit({ scope, actor, limit, windowMs, cost = 1 }) {
  const cleanScope = sanitizeId(scope, 60);
  const cleanActor = safe(actor);
  if (!cleanScope || !cleanActor) throw new Error('rate_limit_identity_required');
  const duration = Math.max(1000, Math.min(num(windowMs), 24 * 60 * 60 * 1000));
  const max = Math.max(1, Math.min(num(limit), 1000));
  const step = Math.max(1, Math.min(max, Math.floor(num(cost, 1))));
  const at = now();
  const bucket = Math.floor(at / duration);
  const resetAt = (bucket + 1) * duration;
  const actorHash = hash(`rate:${cleanActor}`).slice(0, 24);
  const pk = `rateBucket:${cleanScope}:${actorHash}:${bucket}`;
  const expiresAt = resetAt + 60000;

  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await kvGet(pk);
    const current = Math.max(0, Math.floor(num(payload(row)?.count)));
    if (current + step > max) {
      const error = new Error('rate_limit_exceeded');
      error.httpStatus = 429;
      error.retryAfterMs = Math.max(1000, resetAt - at);
      throw error;
    }

    const data = { scope: cleanScope, actorHash, bucket, count: current + step, resetAt, updatedAt: at };
    if (!row) {
      try {
        await kvInsert({ pk, type: 'rateLimitBucket', owner: actorHash, expiresAt, data });
        return { ok: true, remaining: Math.max(0, max - step), resetAt };
      } catch {
        continue;
      }
    }

    if (await kvCompareAndPut({ row, type: 'rateLimitBucket', owner: actorHash, expiresAt, data })) {
      return { ok: true, remaining: Math.max(0, max - data.count), resetAt };
    }
  }

  const error = new Error('rate_limit_conflict');
  error.httpStatus = 429;
  throw error;
}
async function areFriends(a, b) {
  const aa = sanitizeId(a);
  const bb = sanitizeId(b);
  if (!aa || !bb || aa === bb) return false;
  const row = await kvGet(`friend:${aa}:${bb}`);
  const data = payload(row);
  return !!row && (!data.status || data.status === 'active');
}
async function requireFriendship(playerId, targetId) {
  const target = sanitizeId(targetId);
  if (!target) throw new Error('friend_required');
  if (!(await areFriends(playerId, target))) throw new Error('friendship_required');
  return target;
}
async function requireFriendContext(event, body, { friendFields = ['friendId', 'withFriendId'], poll = false, allowSelf = false } = {}) {
  const friendId = sanitizeId(friendFields.map(field => body?.[field]).find(value => safe(value)));
  const auth = await requirePlayer(event, body, player => {
    const room = chatRoomId(player,friendId);
    return [`friend:${player}:${friendId}`, ...(poll ? [`chatMsgHead:${room}`,`chatReceiptHead:${room}`,`chatPrefHead:${room}:${player}`] : [])];
  });
  if (!friendId) throw new Error('friend_required');
  if (friendId === auth.playerId) {
    if (!allowSelf) throw new Error('self_friend_forbidden');
  } else {
    const row = auth.related.get(`friend:${auth.playerId}:${friendId}`);
    const status = payload(row).status;
    if (!row || (status && status !== 'active')) throw new Error('friendship_required');
  }
  return { ...auth, friendId, room: chatRoomId(auth.playerId, friendId) };
}
async function getActiveFriendIdSet(playerId, limit = 300) {
  const rows = await kvPrefix(`friend:${sanitizeId(playerId)}:`, limit);
  return new Set(
    rows
      .map(payload)
      .filter(data => data && (!data.status || data.status === 'active'))
      .map(data => sanitizeId(data.friendPlayerId || data.friendId))
      .filter(Boolean)
  );
}
function isRoomParticipant(room, playerId) {
  return [room?.hostPlayerId, room?.guestPlayerId].filter(Boolean).includes(playerId);
}
function expectedPeerForPlayer(room, playerId) {
  if (room?.hostPlayerId === playerId) return safe(room.hostPeerId);
  if (room?.guestPlayerId === playerId) return safe(room.guestPeerId);
  return '';
}
function isRoomViewer(room, playerId) {
  return isRoomParticipant(room, playerId) || safe(room?.invitedPlayerId) === safe(playerId);
}
const TIMEZONE_POLICY_VERSION = 1;
const ACCOUNT_DEVICE_VERSION = 1;
const PLAYBACK_STATE_VERSION = 1;
const ACCOUNT_DEVICE_ARCHIVE_MS = 90 * 24 * 60 * 60 * 1000;
const ACCOUNT_DEVICE_ACTIVE_MS = 30 * 60 * 1000;
const WEB_PUSH_LEASE_MS = 30 * 24 * 60 * 60 * 1000;
function timezonePolicyKey(playerId) {
  return `timezonePolicy:${sanitizeId(playerId, 96)}`;
}
function timezonePolicyRevisionKey(playerId, revision) {
  return `timezonePolicyRevision:${sanitizeId(playerId, 96)}:${String(Math.max(0, Math.floor(num(revision)))).padStart(8, '0')}`;
}
function accountDeviceKey(playerId, deviceId) {
  return `accountDevice:${sanitizeId(playerId, 96)}:${sanitizeId(deviceId, 120)}`;
}
function playbackStateKey(playerId) {
  return `playbackState:${sanitizeId(playerId, 96)}`;
}
function isValidIanaTimezone(zone) {
  const value = safe(zone);
  if (!value || value.length > 80) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
}
function timezoneOffsetAt(zone, timestamp = now()) {
  if (!isValidIanaTimezone(zone)) throw new Error('timezone_invalid');
  const at = Math.max(0, num(timestamp)) || now();
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at));
  const values = Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
  const localAsUtc = Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute, values.second);
  return Math.round((at - localAsUtc) / 60000);
}
function normalizeTimezonePolicy(raw = {}, playerId = '') {
  const zone = isValidIanaTimezone(raw.zone) ? safe(raw.zone) : '';
  return {
    version: TIMEZONE_POLICY_VERSION,
    playerId: sanitizeId(playerId || raw.playerId, 96),
    zone,
    revision: Math.max(0, Math.floor(num(raw.revision))),
    source: sanitizeId(raw.source || 'browser_confirmed', 40),
    offsetAtBindingMin: Math.max(-840, Math.min(840, Math.round(num(raw.offsetAtBindingMin)))),
    boundAt: Math.max(0, Math.floor(num(raw.boundAt))),
    effectiveFrom: Math.max(0, Math.floor(num(raw.effectiveFrom))),
    updatedAt: Math.max(0, Math.floor(num(raw.updatedAt)))
  };
}
function publicTimezonePolicy(raw = {}) {
  const policy = normalizeTimezonePolicy(raw, raw.playerId);
  return { available: !!policy.zone, version: policy.version, zone: policy.zone, revision: policy.revision, source: policy.source, boundAt: policy.boundAt, effectiveFrom: policy.effectiveFrom, updatedAt: policy.updatedAt };
}
async function getTimezonePolicy(playerId) {
  return normalizeTimezonePolicy(payload(await kvGet(timezonePolicyKey(playerId))), playerId);
}
function normalizeAccountDevice(raw = {}, playerId = '') {
  return {
    version: ACCOUNT_DEVICE_VERSION,
    playerId: sanitizeId(playerId || raw.playerId, 96),
    deviceId: sanitizeId(raw.deviceId, 120),
    label: safe(raw.label || 'Устройство').slice(0, 80),
    deviceClass: safe(raw.deviceClass || 'Desktop').slice(0, 40),
    platform: sanitizeId(raw.platform || 'web', 30),
    pwa: raw.pwa === true,
    timezone: isValidIanaTimezone(raw.timezone) ? safe(raw.timezone) : '',
    timezoneOffsetMin: Math.max(-840, Math.min(840, Math.round(num(raw.timezoneOffsetMin)))),
    takeoverEnabled: raw.takeoverEnabled !== false,
    remotePauseEnabled: raw.remotePauseEnabled !== false,
    alwaysConfirm: raw.alwaysConfirm !== false,
    initializationPending: raw.initializationPending === true,
    initializationMode: ['new', 'inherit', 'legacy'].includes(safe(raw.initializationMode)) ? safe(raw.initializationMode) : '',
    initializedAt: Math.max(0, num(raw.initializedAt)),
    inheritedFromDeviceId: sanitizeId(raw.inheritedFromDeviceId, 120),
    revokedAt: Math.max(0, num(raw.revokedAt)),
    firstSeenAt: Math.max(0, num(raw.firstSeenAt)),
    lastSeenAt: Math.max(0, num(raw.lastSeenAt)),
    updatedAt: Math.max(0, num(raw.updatedAt))
  };
}
function publicAccountDevice(raw = {}) {
  const device = normalizeAccountDevice(raw, raw.playerId);
  return {
    version: device.version,
    deviceId: device.deviceId,
    label: device.label,
    deviceClass: device.deviceClass,
    platform: device.platform,
    pwa: device.pwa,
    timezone: device.timezone,
    takeoverEnabled: device.takeoverEnabled,
    remotePauseEnabled: device.remotePauseEnabled,
    alwaysConfirm: device.alwaysConfirm,
    initializationPending: device.initializationPending,
    initializationMode: device.initializationMode,
    initializedAt: device.initializedAt,
    inheritedFromDeviceId: device.inheritedFromDeviceId,
    revokedAt: device.revokedAt,
    archived: device.lastSeenAt > 0 && device.lastSeenAt < now() - ACCOUNT_DEVICE_ARCHIVE_MS,
    firstSeenAt: device.firstSeenAt,
    lastSeenAt: device.lastSeenAt,
    updatedAt: device.updatedAt
  };
}
async function getActiveAccountPeerDevices(playerId, currentDeviceId = '', activeWindowMs = ACCOUNT_DEVICE_ACTIVE_MS) {
  const current = sanitizeId(currentDeviceId, 120);
  const cutoff = now() - Math.max(60000, num(activeWindowMs, ACCOUNT_DEVICE_ACTIVE_MS));
  const rows = await kvPrefix(`accountDevice:${sanitizeId(playerId, 96)}:`, 100);
  return rows
    .map(payload)
    .map(item => normalizeAccountDevice(item, playerId))
    .filter(item =>
      item.deviceId &&
      item.deviceId !== current &&
      item.revokedAt <= 0 &&
      item.initializationPending !== true &&
      item.lastSeenAt >= cutoff
    )
    .sort((left, right) => right.lastSeenAt - left.lastSeenAt);
}
async function upsertAccountDevice(playerId, body = {}) {
  const deviceId = sanitizeId(body.deviceId || 'web', 120) || 'web';
  const key = accountDeviceKey(playerId, deviceId);
  const oldRow = await kvGet(key);
  const oldRaw = payload(oldRow);
  const old = normalizeAccountDevice(oldRaw, playerId);
  const at = now();
  const legacyKnown = !!oldRow && !hasOwn(oldRaw, 'initializationPending');
  const initializationPending = oldRow ? (legacyKnown ? false : old.initializationPending) : true;
  const initializedAt = oldRow ? (legacyKnown ? old.initializedAt || old.firstSeenAt || at : old.initializedAt) : 0;
  const initializationMode = oldRow ? (legacyKnown ? old.initializationMode || 'legacy' : old.initializationMode) : '';
  const previousLastSeenAt = old.lastSeenAt;
  const device = normalizeAccountDevice(
    {
      ...old,
      playerId,
      deviceId,
      label: body.deviceLabel || old.label || 'Устройство',
      deviceClass: body.deviceClass || old.deviceClass || 'Desktop',
      platform: body.platform || old.platform || 'web',
      pwa: body.pwa === true,
      timezone: body.timezone || old.timezone,
      timezoneOffsetMin: body.timezoneOffsetMin,
      initializationPending,
      initializationMode,
      initializedAt,
      inheritedFromDeviceId: old.inheritedFromDeviceId,
      revokedAt: old.revokedAt,
      firstSeenAt: old.firstSeenAt || at,
      lastSeenAt: at,
      updatedAt: at
    },
    playerId
  );
  await kvPut({ pk: key, type: 'accountDevice', owner: playerId, data: device });
  return {
    device,
    wasKnown: !!oldRow && initializationPending === false,
    createdAt: device.firstSeenAt,
    previousLastSeenAt,
    initializationPending: device.initializationPending
  };
}
function normalizePlaybackState(raw = {}, playerId = '') {
  return {
    version: PLAYBACK_STATE_VERSION,
    playerId: sanitizeId(playerId || raw.playerId, 96),
    logicalSessionId: sanitizeId(raw.logicalSessionId, 120),
    trackUid: sanitizeId(raw.trackUid, 160),
    trackVersion: safe(raw.trackVersion).slice(0, 96),
    status: sanitizeId(raw.status || 'idle', 30),
    ownerDeviceId: sanitizeId(raw.ownerDeviceId, 120),
    ownerLabel: safe(raw.ownerLabel).slice(0, 80),
    ownerSessionId: sanitizeId(raw.ownerSessionId, 120),
    ownerEpoch: Math.max(0, Math.floor(num(raw.ownerEpoch))),
    fencingTokenHash: safe(raw.fencingTokenHash).slice(0, 64),
    confirmedPosition: Math.max(0, num(raw.confirmedPosition)),
    confirmedAt: Math.max(0, num(raw.confirmedAt)),
    leaseExpiresAt: Math.max(0, num(raw.leaseExpiresAt)),
    transferCount: Math.max(0, Math.floor(num(raw.transferCount))),
    revision: Math.max(0, Math.floor(num(raw.revision))),
    updatedAt: Math.max(0, num(raw.updatedAt))
  };
}
function publicPlaybackState(raw = {}, currentDeviceId = '') {
  const state = normalizePlaybackState(raw, raw.playerId);
  const active = !!state.logicalSessionId && state.status === 'playing' && state.leaseExpiresAt > now();
  return {
    available: !!state.logicalSessionId,
    active,
    version: state.version,
    logicalSessionId: state.logicalSessionId,
    trackUid: state.trackUid,
    trackVersion: state.trackVersion,
    status: active ? state.status : state.logicalSessionId ? 'stale' : 'idle',
    ownerDeviceId: state.ownerDeviceId,
    ownerLabel: state.ownerLabel,
    isCurrentDeviceOwner: !!currentDeviceId && state.ownerDeviceId === sanitizeId(currentDeviceId, 120),
    ownerEpoch: state.ownerEpoch,
    confirmedPosition: state.confirmedPosition,
    confirmedAt: state.confirmedAt,
    leaseExpiresAt: state.leaseExpiresAt,
    transferCount: state.transferCount,
    revision: state.revision,
    updatedAt: state.updatedAt
  };
}
async function actionTimezonePolicyGet(event, body) {
  const { playerId } = await requirePlayer(event, body);
  return { ok: true, timezonePolicy: publicTimezonePolicy(await getTimezonePolicy(playerId)) };
}
async function actionTimezonePolicySet(event, body) {
  const { playerId } = await requirePlayer(event, body);
  await enforceRateLimit({ scope: 'timezone_policy', actor: playerId, limit: 12, windowMs: 24 * 60 * 60 * 1000 });
  const zone = safe(body.timezone);
  if (!isValidIanaTimezone(zone)) throw new Error('timezone_invalid');
  const suppliedOffset = Number(body.timezoneOffsetMin);
  const expectedOffset = timezoneOffsetAt(zone);
  if (!Number.isFinite(suppliedOffset) || Math.abs(expectedOffset - suppliedOffset) > 2) {
    const error = new Error('timezone_offset_mismatch');
    error.httpStatus = 409;
    throw error;
  }
  const old = await getTimezonePolicy(playerId);
  const at = now();
  const next = normalizeTimezonePolicy({ playerId, zone, revision: old.revision + 1, source: 'browser_confirmed', offsetAtBindingMin: expectedOffset, boundAt: at, effectiveFrom: at, updatedAt: at }, playerId);
  await Promise.all([
    kvPut({ pk: timezonePolicyKey(playerId), type: 'timezonePolicy', owner: playerId, data: next }),
    kvPut({ pk: timezonePolicyRevisionKey(playerId, next.revision), type: 'timezonePolicyRevision', owner: playerId, data: next })
  ]);
  return { ok: true, timezonePolicy: publicTimezonePolicy(next) };
}
async function actionAccountDeviceList(event, body) {
  const auth = await requirePlayer(event, body);
  const rows = await kvPrefix(`accountDevice:${auth.playerId}:`, 100);
  const all = rows
    .map(payload)
    .map(item => normalizeAccountDevice(item, auth.playerId))
    .filter(item => item.deviceId)
    .sort((left, right) => right.lastSeenAt - left.lastSeenAt);
  const archived = all.filter(item => item.deviceId !== auth.deviceId && item.lastSeenAt > 0 && item.lastSeenAt < now() - ACCOUNT_DEVICE_ARCHIVE_MS);
  const visible = body.includeArchived === true ? all : all.filter(item => !archived.includes(item));
  return {
    ok: true,
    items: visible.map(publicAccountDevice),
    archivedCount: archived.length,
    archiveAfterMs: ACCOUNT_DEVICE_ARCHIVE_MS
  };
}
function accountDeviceCompatibilityKey(raw = {}) {
  const device = normalizeAccountDevice(raw, raw?.playerId);
  const platform = safe(device.platform).toLowerCase();
  const deviceClass = safe(device.deviceClass).toLowerCase();

  if (platform === 'ios') {
    return deviceClass.includes('ipad') || deviceClass.includes('tablet') ? 'ios-tablet' : 'ios-phone';
  }
  if (platform === 'android') {
    return deviceClass.includes('tablet') ? 'android-tablet' : 'android-mobile';
  }
  return 'desktop';
}

function accountDevicesAreCompatible(left, right) {
  return accountDeviceCompatibilityKey(left) === accountDeviceCompatibilityKey(right);
}
async function actionAccountDeviceUpdate(event, body) {
  const auth = await requirePlayer(event, body);
  const { playerId } = auth;
  const deviceId = sanitizeId(body.deviceId, 120);
  if (!deviceId) throw new Error('account_device_required');
  if (body.revoked === true && auth.deviceId === deviceId) throw new Error('account_device_current_revoke_forbidden');
  const key = accountDeviceKey(playerId, deviceId);
  const row = await kvGet(key);
  if (!row) throw new Error('account_device_not_found');
  const old = normalizeAccountDevice(payload(row), playerId);
  const next = normalizeAccountDevice(
    {
      ...old,
      label: hasOwn(body, 'label') ? safe(body.label).slice(0, 80) || old.label : old.label,
      takeoverEnabled: hasOwn(body, 'takeoverEnabled') ? body.takeoverEnabled === true : old.takeoverEnabled,
      remotePauseEnabled: hasOwn(body, 'remotePauseEnabled') ? body.remotePauseEnabled === true : old.remotePauseEnabled,
      alwaysConfirm: true,
      revokedAt: hasOwn(body, 'revoked') && body.revoked === true ? now() : old.revokedAt,
      updatedAt: now()
    },
    playerId
  );
  await kvPut({ pk: key, type: 'accountDevice', owner: playerId, data: next });
  const revokedResources = body.revoked === true
    ? {
        webPushSubscriptions: await removeDeviceWebPushSubscriptions(playerId, deviceId),
        presence: await kvDelete(`presence:${playerId}:${deviceId}`).then(() => 1).catch(() => 0),
        listenActive: await kvDelete(`listenActive:${playerId}:${deviceId}`).then(() => 1).catch(() => 0),
        sleepTimerActive: await kvDelete(`sleepTimerActive:${playerId}:${deviceId}`).then(() => 1).catch(() => 0)
      }
    : null;
  return { ok: true, device: publicAccountDevice(next), revokedResources };
}

async function actionAccountDeviceInitialize(event, body) {
  const auth = await requirePlayer(event, body);
  const mode = sanitizeId(body.mode, 20);
  const sourceDeviceId = sanitizeId(body.sourceDeviceId, 120);

  if (!auth.deviceId) throw new Error('account_device_session_required');
  if (!['new', 'inherit'].includes(mode)) throw new Error('account_device_initialization_mode_invalid');
  if (mode === 'inherit' && (!sourceDeviceId || sourceDeviceId === auth.deviceId)) {
    throw new Error('account_device_initialization_source_required');
  }

  await enforceRateLimit({
    scope: 'account_device_initialize',
    actor: `${auth.playerId}:${auth.deviceId}`,
    limit: 20,
    windowMs: 24 * 60 * 60 * 1000
  });

  const key = accountDeviceKey(auth.playerId, auth.deviceId);

  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await kvGet(key);
    if (!row) throw new Error('account_device_not_found');

    const current = normalizeAccountDevice(payload(row), auth.playerId);
    if (current.revokedAt > 0) throw new Error('account_device_revoked');

    let source = null;
    if (mode === 'inherit') {
      const sourceRow = await kvGet(accountDeviceKey(auth.playerId, sourceDeviceId));
      source = normalizeAccountDevice(payload(sourceRow), auth.playerId);

      if (!sourceRow || !source.deviceId) throw new Error('account_device_initialization_source_not_found');
      if (source.revokedAt > 0) throw new Error('account_device_initialization_source_revoked');
      if (source.initializationPending) throw new Error('account_device_initialization_source_pending');
      if (!accountDevicesAreCompatible(current, source)) {
        const error = new Error('account_device_initialization_class_mismatch');
        error.httpStatus = 409;
        throw error;
      }
    }

    if (
      current.initializationPending === false &&
      current.initializationMode === mode &&
      safe(current.inheritedFromDeviceId) === (mode === 'inherit' ? sourceDeviceId : '')
    ) {
      return {
        ok: true,
        duplicate: true,
        device: publicAccountDevice(current),
        settingsSourceDeviceId: current.inheritedFromDeviceId || ''
      };
    }

    const at = now();
    const next = normalizeAccountDevice(
      {
        ...current,
        initializationPending: false,
        initializationMode: mode,
        initializedAt: current.initializedAt || at,
        inheritedFromDeviceId: mode === 'inherit' ? sourceDeviceId : '',
        updatedAt: at
      },
      auth.playerId
    );

    if (!(await kvCompareAndPut({ row, type: 'accountDevice', owner: auth.playerId, data: next }))) {
      continue;
    }

    return {
      ok: true,
      duplicate: false,
      device: publicAccountDevice(next),
      settingsSourceDeviceId: next.inheritedFromDeviceId || '',
      sourceDevice: source ? publicAccountDevice(source) : null
    };
  }

  throw new Error('account_device_initialization_conflict');
}
const BACKUP_COORDINATOR_DISK_BLOCK_MS = 24 * 60 * 60 * 1000;
const BACKUP_COORDINATOR_CAS_ATTEMPTS = 10;

function backupCoordinatorKey(playerId) {
  return `backupCoordinator:${sanitizeId(playerId, 96)}`;
}

function backupCoordinatorError(message, status = 409) {
  const error = new Error(message);
  error.httpStatus = status;
  return error;
}

async function requireBackupCoordinatorDevice(event, body) {
  const auth = await requirePlayer(event, body);
  const requestedDeviceId = sanitizeId(body.deviceId, 120);
  if (!auth.deviceId) throw backupCoordinatorError('backup_device_session_required', 401);
  if (requestedDeviceId && requestedDeviceId !== auth.deviceId) {
    throw backupCoordinatorError('backup_device_identity_mismatch', 403);
  }
  const row = await kvGet(accountDeviceKey(auth.playerId, auth.deviceId));
  const device = normalizeAccountDevice(payload(row), auth.playerId);
  if (!row || !device.deviceId) throw backupCoordinatorError('backup_device_not_registered', 403);
  if (device.revokedAt > 0) throw backupCoordinatorError('backup_device_revoked', 403);
  if (device.initializationPending) throw backupCoordinatorError('backup_device_initialization_required', 409);
  return { ...auth, device };
}

async function mutateBackupCoordinator(playerId, transition) {
  const key = backupCoordinatorKey(playerId);
  for (let attempt = 0; attempt < BACKUP_COORDINATOR_CAS_ATTEMPTS; attempt++) {
    const row = await kvGet(key);
    const current = normalizeCoordinatorState(payload(row));
    const step = transition(current);
    if (!step?.state || !step?.result) throw new Error('backup_coordinator_transition_invalid');
    if (step.changed !== true) return step.result;

    let changed = false;
    if (!row) {
      try {
        await kvInsert({ pk: key, type: 'backupCoordinator', owner: playerId, data: step.state });
        changed = true;
      } catch {}
    } else {
      changed = await kvCompareAndPut({ row, type: 'backupCoordinator', owner: playerId, data: step.state });
    }
    if (changed) return step.result;
  }
  throw backupCoordinatorError('backup_coordinator_conflict', 409);
}

function backupLeaseInput(body, auth) {
  const leaseToken = safe(body.leaseToken);
  return {
    deviceId: auth.deviceId,
    leaseId: sanitizeId(body.leaseId, 120),
    tokenHash: leaseToken ? hash(leaseToken) : ''
  };
}
function backupAuthorizationError(message, status = 403) {
  const error = new Error(message);
  error.httpStatus = status;
  return error;
}
async function actionBackupDeviceAuthorize(event, body) {
  const auth = await requirePlayer(event, body);
  const requestedDeviceId = sanitizeId(body.deviceId, 120);

  if (!auth.deviceId) {
    throw backupAuthorizationError('backup_device_session_required', 401);
  }
  if (requestedDeviceId && requestedDeviceId !== auth.deviceId) {
    throw backupAuthorizationError('backup_device_identity_mismatch');
  }
  if (!/^[a-f0-9]{64}$/.test(auth.yandexIdHash)) {
    throw backupAuthorizationError('backup_owner_hash_invalid', 401);
  }

  const [deviceRow, playerRow] = await Promise.all([
    kvGet(accountDeviceKey(auth.playerId, auth.deviceId)),
    kvGet(`player:${auth.playerId}`)
  ]);
  const device = normalizeAccountDevice(payload(deviceRow), auth.playerId);
  const player = payload(playerRow);

  if (!deviceRow || !device.deviceId || device.deviceId !== auth.deviceId) {
    throw backupAuthorizationError('backup_device_not_registered');
  }
  if (device.revokedAt > 0) {
    throw backupAuthorizationError('backup_device_revoked');
  }
  if (!playerRow || safe(player.yandexIdHash) !== auth.yandexIdHash) {
    throw backupAuthorizationError('backup_owner_identity_mismatch');
  }

  return {
    ok: true,
    authorization: {
      version: 1,
      playerId: auth.playerId,
      ownerYandexIdHash: auth.yandexIdHash,
      deviceId: auth.deviceId,
      sessionExpiresAt: auth.expiresAt,
      authorizedAt: now(),
      initializationRequired: device.initializationPending === true,
      initializationMode: device.initializationMode,
      settingsSourceDeviceId: device.inheritedFromDeviceId,
      device: publicAccountDevice(device)
    }
  };
}
async function actionBackupSyncClaim(event, body) {
  const auth = await requireBackupCoordinatorDevice(event, body);
  await enforceRateLimit({
    scope: 'backup_sync_claim',
    actor: `${auth.playerId}:${auth.deviceId}`,
    limit: 120,
    windowMs: 60 * 60 * 1000
  });

  const activePeers = await getActiveAccountPeerDevices(auth.playerId, auth.deviceId);
  const leaseId = rid('backup_lease');
  const leaseToken = base64url(crypto.randomBytes(32));
  const suppliedLeaseToken = safe(body.leaseToken);
  const ticketId = sanitizeId(body.ticketId, 120) || rid('backup_ticket');
  const result = await mutateBackupCoordinator(auth.playerId, state => claimCoordinatorLease(state, {
    ticketId,
    leaseId,
    tokenHash: hash(leaseToken),
    existingTokenHash: suppliedLeaseToken ? hash(suppliedLeaseToken) : '',
    deviceId: auth.deviceId,
    deviceLabel: auth.device.label,
    phase: sanitizeId(body.phase || 'full', 30),
    reason: sanitizeId(body.reason || 'daily', 60),
    manual: body.manual === true,
    dirtyDomains: body.dirtyDomains,
    pendingRanges: body.pendingRanges
  }, { at: now() }));

  return {
    ok: true,
    granted: result.granted === true,
    queued: result.queued === true,
    busy: result.busy === true,
    sameDevice: result.sameDevice === true,
    blocked: result.blocked === true,
    position: num(result.position),
    queueLength: num(result.queueLength),
    retryAt: num(result.retryAt),
    coordinationRequired: activePeers.length > 0,
    crossDeviceQueueEnabled: activePeers.length > 0 || result.queued === true,
    activePeerCount: activePeers.length,
    activePeerDeviceIds: activePeers.map(item => item.deviceId).slice(0, 10),
    activeWindowMs: ACCOUNT_DEVICE_ACTIVE_MS,
    block: result.block || null,
    activeLease: result.activeLease || null,
    ...(result.granted === true && result.existing !== true ? {
      leaseId,
      leaseToken,
      leaseExpiresAt: num(result.lease?.expiresAt),
      lease: { ...result.lease, tokenHash: undefined }
    } : {}),
    ...(result.granted === true && result.existing === true ? {
      existing: true,
      leaseId: result.lease?.leaseId || '',
      leaseExpiresAt: num(result.lease?.expiresAt)
    } : {})
  };
}

async function actionBackupSyncAuthorize(event, body) {
  const auth = await requireBackupCoordinatorDevice(event, body);
  const result = await mutateBackupCoordinator(auth.playerId, state => authorizeCoordinatorLease(state, backupLeaseInput(body, auth), { at: now() }));
  if (!result.authorized) throw backupCoordinatorError(result.reason || 'backup_lease_forbidden', 409);

  return {
    ok: true,
    authorized: true,
    lease: result.lease,
    authorization: {
      version: 2,
      playerId: auth.playerId,
      ownerYandexIdHash: auth.yandexIdHash,
      deviceId: auth.deviceId,
      sessionExpiresAt: auth.expiresAt,
      authorizedAt: now(),
      initializationRequired: false,
      initializationMode: auth.device.initializationMode,
      settingsSourceDeviceId: auth.device.inheritedFromDeviceId,
      device: publicAccountDevice(auth.device)
    }
  };
}

async function actionBackupSyncRenew(event, body) {
  const auth = await requireBackupCoordinatorDevice(event, body);
  const result = await mutateBackupCoordinator(auth.playerId, state => renewCoordinatorLease(state, backupLeaseInput(body, auth), {
    at: now(),
    leaseMs: BACKUP_COORDINATOR_LEASE_MS
  }));
  if (!result.renewed) throw backupCoordinatorError(result.reason || 'backup_lease_renew_forbidden', 409);
  return { ok: true, renewed: true, lease: result.lease, leaseExpiresAt: num(result.lease?.expiresAt) };
}

async function actionBackupSyncComplete(event, body) {
  const auth = await requireBackupCoordinatorDevice(event, body);
  const result = await mutateBackupCoordinator(auth.playerId, state => completeCoordinatorLease(state, {
    ...backupLeaseInput(body, auth),
    phase: sanitizeId(body.phase || 'full', 30),
    pushCompleted: body.pushCompleted === true,
    pullCompleted: body.pullCompleted === true
  }, { at: now() }));
  if (!result.completed) throw backupCoordinatorError(result.reason || 'backup_lease_complete_forbidden', 409);
  return { ok: true, completed: true, nextDeviceId: result.nextDeviceId || '', coordinator: result.coordinator };
}

async function actionBackupSyncRelease(event, body) {
  const auth = await requireBackupCoordinatorDevice(event, body);
  const blockReason = sanitizeId(body.blockReason, 60);
  const result = await mutateBackupCoordinator(auth.playerId, state => releaseCoordinatorLease(state, {
    ...backupLeaseInput(body, auth),
    reason: sanitizeId(body.reason || 'sync_failed', 80),
    error: safe(body.error).slice(0, 160),
    blockReason: blockReason === 'disk_space_exhausted' ? blockReason : '',
    blockUntil: blockReason === 'disk_space_exhausted' ? now() + BACKUP_COORDINATOR_DISK_BLOCK_MS : 0
  }, { at: now() }));
  if (!result.released) throw backupCoordinatorError(result.reason || 'backup_lease_release_forbidden', 409);
  return { ok: true, released: true, blocked: result.blocked === true, block: result.block || null, nextDeviceId: result.nextDeviceId || '' };
}

async function actionBackupSyncStatus(event, body) {
  const auth = await requireBackupCoordinatorDevice(event, body);
  const row = await kvGet(backupCoordinatorKey(auth.playerId));
  return { ok: true, coordinator: publicCoordinatorState(payload(row), auth.deviceId, now()) };
}
const PLAYBACK_LEASE_MS = 20 * 60 * 1000;
const PLAYBACK_TRANSFER_TTL_MS = 2 * 60 * 1000;
function playbackTransferKey(playerId, transferId) {
  return `playbackTransfer:${sanitizeId(playerId, 96)}:${sanitizeId(transferId, 120)}`;
}
function playbackIsActive(state, at = now()) {
  return !!state.logicalSessionId && state.status === 'playing' && state.leaseExpiresAt > at;
}
function playbackGrant(state, fencingToken) {
  return { logicalSessionId: state.logicalSessionId, ownerEpoch: state.ownerEpoch, fencingToken, trackUid: state.trackUid, trackVersion: state.trackVersion, position: state.confirmedPosition, leaseExpiresAt: state.leaseExpiresAt, revision: state.revision };
}
async function readPlaybackAuthRows(event, body, { includePlayback = false, includeListenActive = false } = {}) {
  const token = headerValue(event, 'x-vi3-session');
  if (!token) throw new Error('social_session_required');
  const claims = verifySocialSession(token);
  const requestedId = sanitizeId(body.playerId || body.userId || '');
  if (requestedId && requestedId !== claims.sub) throw new Error('player_identity_mismatch');
  const requestedDeviceId = sanitizeId(body.deviceId, 120);
  const claimDeviceId = sanitizeId(claims.did, 120);
  const deviceId = claimDeviceId || requestedDeviceId;
  const deviceMatches = !requestedDeviceId || requestedDeviceId === deviceId;
  const playerKey = `player:${claims.sub}`;
  const deviceKey = deviceId && deviceMatches ? accountDeviceKey(claims.sub, deviceId) : '';
  const playbackKey = includePlayback && deviceKey ? playbackStateKey(claims.sub) : '';
  // Prefetch only this request's active listening row. It is used for the first
  // session CAS only; retries must read a fresh row. Keep the body device key
  // because resolveListenSessionRow validates it independently of token claims.
  const listenActiveRowKey = includeListenActive && deviceKey && requestedDeviceId
    ? listenActiveKey(claims.sub, requestedDeviceId) : '';
  const rows = await kvGetBatch([playerKey, deviceKey, playbackKey, listenActiveRowKey].filter(Boolean));
  // Preserve validation order, including legacy sessions without a device claim.
  if (!rows.get(playerKey)) throw new Error('player_not_registered');
  if (!deviceId) throw new Error('playback_device_session_required');
  if (!deviceMatches) throw new Error('playback_device_identity_mismatch');
  const row = rows.get(deviceKey);
  const device = normalizeAccountDevice(payload(row), claims.sub);
  if (!row || !device.deviceId) throw new Error('account_device_not_found');
  if (device.revokedAt > 0) throw new Error('account_device_revoked');
  if (device.initializationPending) {
    const error = new Error('account_device_initialization_required');
    error.httpStatus = 409;
    throw error;
  }
  const auth = {
    playerId: claims.sub,
    sessionId: safe(claims.jti),
    deviceId,
    yandexIdHash: safe(claims.yidHash),
    expiresAt: num(claims.exp),
    authVersion: Math.max(2, Math.floor(num(claims.v, 2))),
    device
  };
  return {
    auth,
    playbackRow: playbackKey ? rows.get(playbackKey) || null : null,
    listenActiveRows: listenActiveRowKey ? new Map([[listenActiveRowKey, rows.get(listenActiveRowKey) || null]]) : null
  };
}
async function requirePlaybackDevice(event, body) {
  return (await readPlaybackAuthRows(event, body)).auth;
}
function playbackFenceFields(body = {}) {
  return { logicalSessionId: sanitizeId(body.logicalSessionId, 120), ownerEpoch: Math.max(0, Math.floor(num(body.ownerEpoch))), fencingToken: safe(body.fencingToken), trackVersion: safe(body.trackVersion).slice(0, 96) };
}
function assertPlaybackFenceState(stateRaw, auth, body = {}, { requireTrack = false, trackUid = '', trackVersion = '' } = {}) {
  const state = normalizePlaybackState(stateRaw, auth.playerId);
  const fence = playbackFenceFields(body);
  if (!playbackIsActive(state)) throw new Error('playback_owner_not_active');
  if (state.ownerDeviceId !== auth.deviceId) throw new Error('playback_owner_changed');
  if (!fence.ownerEpoch || state.ownerEpoch !== fence.ownerEpoch) throw new Error('playback_fence_epoch_mismatch');
  if (!fence.fencingToken || state.fencingTokenHash !== hash(fence.fencingToken)) throw new Error('playback_fence_token_mismatch');
  if (requireTrack) {
    const uid = sanitizeId(trackUid, 160);
    const version = safe(trackVersion).slice(0, 96);
    if (state.trackUid !== uid || state.trackVersion !== version) throw new Error('playback_fence_track_mismatch');
  }
  return { state, fence };
}
async function requirePlaybackFence(event, body, options = {}) {
  const { auth, playbackRow: row, listenActiveRows } = await readPlaybackAuthRows(event, body, {
    includePlayback: true, includeListenActive: options.includeListenActive === true
  });
  if (!row) throw new Error('playback_grant_required');
  return { ...assertPlaybackFenceState(payload(row), auth, body, options), auth, row,
    ...(options.includeListenActive === true ? { listenActiveRows } : {}) };
}
async function renewPlaybackFence(auth, body, position, initialRow = null) {
  const key = playbackStateKey(auth.playerId);
  for (let attempt = 0; attempt < 10; attempt++) {
    // Reuse only this request's checked row for the first CAS. On conflict,
    // read again and revalidate ownership; never cache across requests.
    const row = attempt === 0 && initialRow?.pk === key ? initialRow : await kvGet(key);
    if (!row) throw new Error('playback_grant_required');
    const checked = assertPlaybackFenceState(payload(row), auth, body);
    const at = now();
    const track = LISTEN_TRACK_CATALOG.get(checked.state.trackUid);
    const next = normalizePlaybackState({ ...checked.state, confirmedPosition: Math.max(0, Math.min(track?.duration || 7200, num(position))), confirmedAt: at, leaseExpiresAt: at + PLAYBACK_LEASE_MS, revision: checked.state.revision + 1, updatedAt: at }, auth.playerId);
    if (!(await kvCompareAndPut({ row, type: 'playbackState', owner: auth.playerId, expiresAt: next.leaseExpiresAt + PLAYBACK_LEASE_MS, data: next }))) continue;
    return next;
  }
  throw new Error('playback_lease_conflict');
}
async function closeActiveListenSegment(playerId, deviceId, position, reason = 'ownership_transfer') {
  const completionReason = sanitizeId(reason, 40);
  const key = listenActiveKey(playerId, deviceId);
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await kvGet(key);
    const current = normalizeListenSession(payload(row));
    if (!row || current.status !== 'active') return null;
    const at = now();
    const completed = normalizeListenSession({
      ...current,
      status: 'completed',
      completedAt: at,
      completionReason,
      lastPosition: Math.max(current.lastPosition, Math.min(current.duration, num(position))),
      receiptId: `lr_${hash([playerId, current.sessionId, completionReason].join(':')).slice(0, 28)}`,
      updatedAt: at
    });
    if (!(await kvCompareAndPut({ row, type: 'listenActive', owner: playerId, expiresAt: at + LISTEN_ACTIVE_RETENTION_MS, data: completed }))) continue;
    await persistListenSession(completed);
    const finalized = await finalizeListenSession(completed);
    await kvDelete(key).catch(() => null);
    return finalized;
  }
  throw new Error('playback_listen_close_conflict');
}
async function getPlaybackCoordinationState(playerId, currentDeviceId = '') {
  const deviceId = sanitizeId(currentDeviceId, 120);
  const [peers, playbackRow] = await Promise.all([
    getActiveAccountPeerDevices(playerId, deviceId),
    kvGet(playbackStateKey(playerId))
  ]);
  const playback = normalizePlaybackState(payload(playbackRow), playerId);
  const remoteOwnerActive = playbackIsActive(playback) && !!playback.ownerDeviceId && playback.ownerDeviceId !== deviceId;
  return {
    known: true,
    required: remoteOwnerActive || peers.length > 0,
    reason: remoteOwnerActive ? 'remote_playback_owner' : peers.length ? 'recent_peer_activity' : 'single_device',
    activePeerCount: peers.length,
    activePeerDeviceIds: peers.map(item => item.deviceId).slice(0, 10),
    remoteOwnerActive,
    checkedAt: now(),
    activeWindowMs: ACCOUNT_DEVICE_ACTIVE_MS
  };
}

async function actionPlaybackStateGet(event, body) {
  const auth = await requirePlayer(event, body);
  const state = normalizePlaybackState(payload(await kvGet(playbackStateKey(auth.playerId))), auth.playerId);
  return {
    ok: true,
    playback: publicPlaybackState(state, auth.deviceId || body.deviceId),
    coordination: await getPlaybackCoordinationState(auth.playerId, auth.deviceId || body.deviceId)
  };
}
async function actionPlaybackRelease(event, body) {
  const auth = await requirePlaybackDevice(event, body);
  const reason = sanitizeId(body.reason, 20);
  if (!['pause', 'stop'].includes(reason)) throw new Error('playback_release_reason_invalid');
  const key = playbackStateKey(auth.playerId);
  for (let attempt = 0; attempt < 10; attempt++) {
    const row = await kvGet(key);
    if (!row) return { ok: true, released: false, reason: 'playback_not_found' };
    const checked = assertPlaybackFenceState(payload(row), auth, body);
    const track = LISTEN_TRACK_CATALOG.get(checked.state.trackUid);
    const at = now();
    const position = Math.max(0, Math.min(track?.duration || 7200, num(body.position, checked.state.confirmedPosition)));
    const next = normalizePlaybackState({ ...checked.state, status: 'paused', confirmedPosition: position, confirmedAt: at, leaseExpiresAt: 0, revision: checked.state.revision + 1, updatedAt: at }, auth.playerId);
    if (!(await kvCompareAndPut({ row, type: 'playbackState', owner: auth.playerId, expiresAt: at + PLAYBACK_LEASE_MS, data: next }))) continue;
    const closedListenSegment = await closeActiveListenSegment(auth.playerId, auth.deviceId, position, reason).catch(error => ({ error: safe(error?.message) }));
    return { ok: true, released: true, reason, playback: publicPlaybackState(next, auth.deviceId), logical: closedListenSegment?.logical || null, segmentReceipt: closedListenSegment?.segmentReceipt || null };
  }
  throw new Error('playback_release_conflict');
}
async function actionPlaybackClaim(event, body) {
  const auth = await requirePlaybackDevice(event, body);
  await enforceRateLimit({ scope: 'playback_claim', actor: `${auth.playerId}:${auth.deviceId}`, limit: 120, windowMs: 60 * 60 * 1000 });
  // UID приходит от клиента, а trackVersion всегда определяет серверный каталог.
  // Устаревший клиентский каталог не должен блокировать Next/Prev или Play.
  const track = playbackTrackFromCatalog(body.trackUid);
  const key = playbackStateKey(auth.playerId);
  for (let attempt = 0; attempt < 10; attempt++) {
    const row = await kvGet(key);
    const current = normalizePlaybackState(payload(row), auth.playerId);
    const at = now();
    if (playbackIsActive(current, at) && current.ownerDeviceId !== auth.deviceId) {
      return { ok: true, claimed: false, requiresConfirmation: true, playback: publicPlaybackState(current, auth.deviceId) };
    }
    const suppliedFencingToken = safe(body.fencingToken);
    const sameOwnerGrant = playbackIsActive(current, at) && current.ownerDeviceId === auth.deviceId && suppliedFencingToken && current.fencingTokenHash === hash(suppliedFencingToken);
    const fencingToken = sameOwnerGrant ? suppliedFencingToken : base64url(crypto.randomBytes(32));
    const sameLogicalTrack = playbackIsActive(current, at) && current.logicalSessionId && current.trackUid === track.uid && current.trackVersion === track.trackVersion;
    const next = normalizePlaybackState(
      {
        ...current,
        playerId: auth.playerId,
        logicalSessionId: sameLogicalTrack ? current.logicalSessionId : rid('playback'),
        trackUid: track.uid,
        trackVersion: track.trackVersion,
        status: 'playing',
        ownerDeviceId: auth.deviceId,
        ownerLabel: auth.device.label,
        ownerSessionId: auth.sessionId,
        ownerEpoch: sameOwnerGrant ? current.ownerEpoch : current.ownerEpoch + 1,
        fencingTokenHash: hash(fencingToken),
        confirmedPosition: sameLogicalTrack ? Math.min(track.duration, Math.max(current.confirmedPosition, num(body.position))) : Math.min(track.duration, Math.max(0, num(body.position))),
        confirmedAt: at,
        leaseExpiresAt: at + PLAYBACK_LEASE_MS,
        revision: current.revision + 1,
        updatedAt: at
      },
      auth.playerId
    );
    let changed = false;
    if (!row) {
      try {
        await kvInsert({ pk: key, type: 'playbackState', owner: auth.playerId, expiresAt: next.leaseExpiresAt + PLAYBACK_LEASE_MS, data: next });
        changed = true;
      } catch {}
    } else {
      changed = await kvCompareAndPut({ row, type: 'playbackState', owner: auth.playerId, expiresAt: next.leaseExpiresAt + PLAYBACK_LEASE_MS, data: next });
    }
    if (!changed) continue;
    return { ok: true, claimed: true, requiresConfirmation: false, playback: publicPlaybackState(next, auth.deviceId), grant: playbackGrant(next, fencingToken) };
  }
  throw new Error('playback_claim_conflict');
}
async function actionPlaybackTransferPrepare(event, body) {
  const auth = await requirePlaybackDevice(event, body);
  await enforceRateLimit({ scope: 'playback_transfer', actor: auth.playerId, limit: 30, windowMs: 60 * 60 * 1000 });
  if (auth.device.takeoverEnabled === false) throw new Error('playback_takeover_disabled');
  const stateRow = await kvGet(playbackStateKey(auth.playerId));
  const state = normalizePlaybackState(payload(stateRow), auth.playerId);
  if (!stateRow || !playbackIsActive(state)) throw new Error('playback_transfer_source_not_active');
  if (state.ownerDeviceId === auth.deviceId) {
    return { ok: true, alreadyOwner: true, playback: publicPlaybackState(state, auth.deviceId) };
  }
  const sourceRow = await kvGet(accountDeviceKey(auth.playerId, state.ownerDeviceId));
  const sourceDevice = normalizeAccountDevice(payload(sourceRow), auth.playerId);
  if (sourceDevice.revokedAt > 0) throw new Error('playback_source_device_revoked');
  if (sourceDevice.remotePauseEnabled === false) throw new Error('playback_remote_pause_disabled');
  const targetTrack = playbackTrackFromCatalog(body.trackUid || state.trackUid);
  const transferId = rid('transfer');
  const transferToken = base64url(crypto.randomBytes(32));
  const createdAt = now();
  const transfer = {
    version: 1,
    transferId,
    playerId: auth.playerId,
    fromDeviceId: state.ownerDeviceId,
    toDeviceId: auth.deviceId,
    expectedOwnerEpoch: state.ownerEpoch,
    expectedLogicalSessionId: state.logicalSessionId,
    targetTrackUid: targetTrack.uid,
    targetTrackVersion: targetTrack.trackVersion,
    requestedPosition: Math.max(0, Math.min(targetTrack.duration, num(body.position))),
    tokenHash: hash(transferToken),
    createdAt,
    expiresAt: createdAt + PLAYBACK_TRANSFER_TTL_MS
  };
  await kvPut({ pk: playbackTransferKey(auth.playerId, transferId), type: 'playbackTransfer', owner: auth.playerId, expiresAt: transfer.expiresAt, data: transfer });
  return { ok: true, alreadyOwner: false, transferId, transferToken, expiresAt: transfer.expiresAt, playback: publicPlaybackState(state, auth.deviceId) };
}
async function actionPlaybackTransferCommit(event, body) {
  const auth = await requirePlaybackDevice(event, body);
  const transferId = sanitizeId(body.transferId, 120);
  const transferToken = safe(body.transferToken);
  if (!transferId || !transferToken) throw new Error('playback_transfer_confirmation_required');
  const transferKey = playbackTransferKey(auth.playerId, transferId);
  const transferRow = await kvGet(transferKey);
  const transfer = payload(transferRow);
  if (!transferRow || transfer.playerId !== auth.playerId || transfer.toDeviceId !== auth.deviceId || transfer.tokenHash !== hash(transferToken)) {
    throw new Error('playback_transfer_not_found');
  }
  if (num(transfer.expiresAt) <= now()) {
    await kvDelete(transferKey).catch(() => null);
    const error = new Error('playback_transfer_expired');
    error.httpStatus = 410;
    throw error;
  }
  const key = playbackStateKey(auth.playerId);
  for (let attempt = 0; attempt < 10; attempt++) {
    const row = await kvGet(key);
    const current = normalizePlaybackState(payload(row), auth.playerId);
    if (!row || current.ownerDeviceId !== transfer.fromDeviceId || current.ownerEpoch !== num(transfer.expectedOwnerEpoch) || current.logicalSessionId !== transfer.expectedLogicalSessionId) {
      const error = new Error('playback_transfer_state_changed');
      error.httpStatus = 409;
      throw error;
    }
    const track = playbackTrackFromCatalog(transfer.targetTrackUid);
    if (track.trackVersion !== transfer.targetTrackVersion) {
      const error = new Error('playback_track_version_mismatch');
      error.httpStatus = 409;
      throw error;
    }
    const sameTrack = current.trackUid === track.uid && current.trackVersion === track.trackVersion;
    const fencingToken = base64url(crypto.randomBytes(32));
    const at = now();
    const next = normalizePlaybackState(
      {
        ...current,
        logicalSessionId: sameTrack ? current.logicalSessionId : rid('playback'),
        trackUid: track.uid,
        trackVersion: track.trackVersion,
        status: 'playing',
        ownerDeviceId: auth.deviceId,
        ownerLabel: auth.device.label,
        ownerSessionId: auth.sessionId,
        ownerEpoch: current.ownerEpoch + 1,
        fencingTokenHash: hash(fencingToken),
        confirmedPosition: sameTrack ? Math.min(track.duration, current.confirmedPosition) : Math.min(track.duration, Math.max(0, num(transfer.requestedPosition))),
        confirmedAt: at,
        leaseExpiresAt: at + PLAYBACK_LEASE_MS,
        transferCount: current.transferCount + 1,
        revision: current.revision + 1,
        updatedAt: at
      },
      auth.playerId
    );
    if (!(await kvCompareAndPut({ row, type: 'playbackState', owner: auth.playerId, expiresAt: next.leaseExpiresAt + PLAYBACK_LEASE_MS, data: next }))) continue;
    await kvDelete(transferKey).catch(() => null);
    const closedListenSegment = await closeActiveListenSegment(auth.playerId, transfer.fromDeviceId, current.confirmedPosition, 'ownership_transfer').catch(error => ({ error: safe(error?.message) }));
    const webPush = await sendSystemWebPush({
      toPlayerId: auth.playerId,
      targetDeviceId: transfer.fromDeviceId,
      title: 'Воспроизведение передано',
      body: `Музыка продолжена на «${next.ownerLabel || 'другом устройстве'}».`,
      url: './',
      tag: `playback-${next.logicalSessionId}`,
      requireInteraction: false,
      kind: 'PLAYBACK_TRANSFERRED',
      logicalSessionId: next.logicalSessionId,
      ownerDeviceId: next.ownerDeviceId,
      ownerLabel: next.ownerLabel,
      ownerEpoch: next.ownerEpoch
    }).catch(error => ({ ok: false, error: safe(error?.message) }));
    return {
      ok: true,
      transferred: true,
      fromDeviceId: transfer.fromDeviceId,
      playback: publicPlaybackState(next, auth.deviceId),
      grant: playbackGrant(next, fencingToken),
      closedListenSegment: closedListenSegment?.segmentReceipt ? { receiptId: closedListenSegment.segmentReceipt.receiptId, observedSec: closedListenSegment.segmentReceipt.observedSec } : null,
      logical: closedListenSegment?.logical || null,
      webPush
    };
  }
  throw new Error('playback_transfer_conflict');
}
async function actionSocialSessionIssue(event, body) {
  if (!CFG.socialSessionSecret) throw new Error('social_session_not_configured');
  const identity = await verifyYandexOAuth(event, body);
  const issuedAt = now();
  const expiresAt = issuedAt + CFG.socialSessionTtlMs;
  const oldPlayer = payload(await kvGet(`player:${identity.friendId}`));
  const oldProfile = payload(await kvGet(`profile:${identity.friendId}`));
  const yandexIdHash = hash(`ya:${identity.yandexId}`);
  const playerChanged = oldPlayer.playerId !== identity.friendId || num(oldPlayer.authVersion) < 2 || oldPlayer.yandexIdHash !== yandexIdHash || safe(oldPlayer.displayName) !== identity.displayName || safe(oldPlayer.avatarUrl) !== identity.avatarUrl;
  if (playerChanged) {
    await kvPut({ pk: `player:${identity.friendId}`, type: 'player', owner: identity.friendId, data: { ...oldPlayer, playerId: identity.friendId, authVersion: 2, yandexIdHash, displayName: identity.displayName, avatarUrl: identity.avatarUrl, createdAt: oldPlayer.createdAt || issuedAt, updatedAt: issuedAt } });
  }
  const profileDisplayName = identity.displayName || oldProfile.displayName || 'Слушатель';
  const profileAvatar = identity.avatarUrl || oldProfile.avatarUrl || '';
  const profileChanged = oldProfile.friendId !== identity.friendId || safe(oldProfile.displayName) !== profileDisplayName || safe(oldProfile.avatarUrl) !== profileAvatar;
  if (profileChanged) {
    await kvPut({ pk: `profile:${identity.friendId}`, type: 'profile', owner: identity.friendId, data: { ...oldProfile, friendId: identity.friendId, displayName: profileDisplayName, avatarUrl: profileAvatar, updatedAt: issuedAt } });
  }
  const [registrationGrant, accountDeviceRegistration, timezonePolicy] = await Promise.all([
    ensureRegistrationShardGrant(identity.friendId).catch(error => ({ ok: false, duplicate: false, amount: 0, operationId: '', error: safe(error?.message) })),
    upsertAccountDevice(identity.friendId, body).catch(() => null),
    getTimezonePolicy(identity.friendId).catch(() => normalizeTimezonePolicy({}, identity.friendId))
  ]);
  const accountDevice = accountDeviceRegistration?.device || null;
  const playbackCoordination = await getPlaybackCoordinationState(identity.friendId, accountDevice?.deviceId || body.deviceId).catch(() => ({
    known: false,
    required: false,
    reason: 'coordination_check_unavailable',
    activePeerCount: 0,
    activePeerDeviceIds: [],
    remoteOwnerActive: false,
    checkedAt: now(),
    activeWindowMs: ACCOUNT_DEVICE_ACTIVE_MS
  }));
  const sessionJti = rid('ss');
  const sessionDeviceId = sanitizeId(body.deviceId || 'web', 120) || 'web';
  const session = issueSocialSession({ sub: identity.friendId, yidHash: hash(`ya:${identity.yandexId}`), did: sessionDeviceId, iat: issuedAt, exp: expiresAt, jti: sessionJti, v: 3 });
  const loyalty = await applyLoyaltyActivity(identity.friendId, { activityId: `loyalty:auth:${sessionJti}`, kind: 'authorization', deviceId: body.deviceId }).catch(error => ({ loyalty: null, loyaltyRewards: [], wallet: null, error: safe(error?.message) }));
  return {
    ok: true,
    friendId: identity.friendId,
    ownerYandexIdHash: yandexIdHash,
    socialSession: session,
    expiresAt,
    registrationGrant: { ok: registrationGrant.ok === true, amount: num(registrationGrant.amount), duplicate: registrationGrant.duplicate === true, operationId: safe(registrationGrant.operationId), error: safe(registrationGrant.error) },
    loyalty: loyalty.loyalty || null,
    loyaltyRewards: loyalty.loyaltyRewards || [],
    loyaltyError: safe(loyalty.error),
    wallet: loyalty.wallet ? publicShardWallet(loyalty.wallet) : registrationGrant.wallet ? publicShardWallet(registrationGrant.wallet) : null,
    timezonePolicy: publicTimezonePolicy(timezonePolicy),
    needsTimezoneConfirmation: !timezonePolicy.zone,
    accountDeviceWasKnown: accountDeviceRegistration?.wasKnown === true,
    accountDeviceCreatedAt: num(accountDeviceRegistration?.createdAt),
    accountDevicePreviousLastSeenAt: num(accountDeviceRegistration?.previousLastSeenAt),
    accountDeviceInitializationRequired: accountDevice?.initializationPending === true,
    accountDevice: accountDevice ? publicAccountDevice(accountDevice) : null,
    playbackCoordination,
    profile: { friendId: identity.friendId, displayName: identity.displayName, avatarUrl: identity.avatarUrl }
  };
}
async function requirePlayer(event, body, extraKeys = null) {
  const token = headerValue(event, 'x-vi3-session');
  if (!token) throw new Error('social_session_required');
  const claims = verifySocialSession(token);
  const requestedId = sanitizeId(body.playerId || body.userId || '');
  if (requestedId && requestedId !== claims.sub) {
    throw new Error('player_identity_mismatch');
  }
  const key = `player:${claims.sub}`;
  const related = extraKeys ? await kvGetBatch([key, ...extraKeys(claims.sub)]) : null;
  const row = related ? related.get(key) : await kvGet(key);
  if (!row) throw new Error('player_not_registered');
  return {
    ...(related ? {related} : {}),
    playerId: claims.sub,
    sessionId: safe(claims.jti),
    deviceId: sanitizeId(claims.did, 120),
    yandexIdHash: safe(claims.yidHash),
    expiresAt: num(claims.exp),
    authVersion: Math.max(2, Math.floor(num(claims.v, 2)))
  };
}
async function actionPlayerRegister(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const old = payload(await kvGet(`player:${playerId}`));
  await kvPut({
    pk: `player:${playerId}`,
    type: 'player',
    owner: playerId,
    data: { ...old, playerId, authVersion: Math.max(2, num(old.authVersion)), displayName: safe(body.displayName || old.displayName || 'Игрок').slice(0, 80), avatarUrl: safe(body.avatarUrl || old.avatarUrl || '').slice(0, 400), updatedAt: now(), createdAt: old.createdAt || now() }
  });
  return { ok: true, playerId };
}
async function actionHeartbeat(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const deviceId = sanitizeId(body.deviceId || 'web', 80) || 'web';
  const currentGameId = sanitizeId(body.gameId || body.currentGameId || '', 80);
  const currentRoomId = sanitizeId(body.roomId || body.currentRoomId || '', 96);
  if (currentRoomId && body.roomSecret) {
    await assertAccountGame(playerId,currentRoomId,body.instanceId);
    const row = await kvGet(`room:${currentRoomId}`);
    if (row && payload(row).roomSecretHash === hash(safe(body.roomSecret))) await touchRoomLease(currentRoomId, row, playerId);
  }
  const until = now() + CFG.presenceTtlMs;
  // Флаг «на переднем плане» присылает только основной клиент (foreground-presence.js).
  // Heartbeat из игры или фоновых задач его не передаёт — сохраняем прошлое значение, а не сбрасываем в false.
  const previousPresence = payload(await kvGet(`presence:${playerId}:${deviceId}`));
  const foreground = typeof body.foreground === 'boolean' ? body.foreground : previousPresence?.foreground === true;
  await kvPut({ pk: `presence:${playerId}:${deviceId}`, type: 'presence', owner: playerId, expiresAt: until, data: { playerId, deviceId, currentGameId, currentRoomId, onlineUntil: until, foreground, publicIpHash: publicIpHash(event), updatedAt: now() } });
  return { ok: true, onlineUntil: until };
}
async function actionFriendStatus(event, body) {
  const { friendId: targetId } = await requireFriendContext(event, body, { friendFields: ['targetId', 'friendId'] });
  const rows = await kvPrefix(`presence:${targetId}:`, 20);
  const best = rows.map(payload).sort((a, b) => num(b.onlineUntil) - num(a.onlineUntil))[0] || null;
  return { ok: true, online: !!best && num(best.onlineUntil) > now(), lastSeenAt: num(best?.updatedAt), currentGameId: safe(best?.currentGameId || ''), currentRoomId: safe(best?.currentRoomId || '') };
}
async function actionFriendInviteCreate(event, body) {
  const { playerId } = await requirePlayer(event, body);
  await enforceRateLimit({ scope: 'friend_invite', actor: playerId, limit: 10, windowMs: 60 * 60 * 1000 });
  const inviteId = rid('fi');
  const secret = crypto.randomBytes(16).toString('hex');
  const expiresAt = now() + CFG.friendInviteTtlMs;
  await kvPut({
    pk: `friendInvite:${inviteId}`,
    type: 'friendInvite',
    owner: playerId,
    expiresAt,
    data: { inviteId, secretHash: hash(secret), fromPlayerId: playerId, fromProfile: { displayName: safe(body.displayName || 'Игрок').slice(0, 80), avatarUrl: safe(body.avatarUrl || '') }, status: 'pending', createdAt: now(), expiresAt }
  });
  return { ok: true, inviteId, secret, expiresAt };
}
async function actionFriendInviteGet(event, body) {
  const inviteId = sanitizeId(body.inviteId);
  const secret = safe(body.secret || body.key || '');
  const row = inviteId ? await kvGet(`friendInvite:${inviteId}`) : null;
  const inv = payload(row);
  if (!row || inv.secretHash !== hash(secret)) return { ok: false, reason: 'invite_not_found' };
  return { ok: true, invite: { inviteId, fromPlayerId: inv.fromPlayerId, fromProfile: inv.fromProfile, status: inv.status, expiresAt: inv.expiresAt } };
}
async function actionFriendInviteAccept(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const inviteId = sanitizeId(body.inviteId);
  const secret = safe(body.secret || body.key || '');
  const row = inviteId ? await kvGet(`friendInvite:${inviteId}`) : null;
  const inv = payload(row);
  if (!row || inv.secretHash !== hash(secret)) return { ok: false, reason: 'invite_not_found' };
  if (inv.fromPlayerId === playerId) return { ok: false, reason: 'self_friend_forbidden' };
  const at = now();
  const myProfile = { friendId: playerId, displayName: safe(body.displayName || 'Слушатель').slice(0, 80), avatarUrl: safe(body.avatarUrl || '').slice(0, 400), updatedAt: at };
  await kvPut({ pk: `friend:${playerId}:${inv.fromPlayerId}`, type: 'friend', owner: playerId, data: { ownerPlayerId: playerId, friendPlayerId: inv.fromPlayerId, createdAt: at, status: 'active', profile: inv.fromProfile || {} } });
  await kvPut({ pk: `friend:${inv.fromPlayerId}:${playerId}`, type: 'friend', owner: inv.fromPlayerId, data: { ownerPlayerId: inv.fromPlayerId, friendPlayerId: playerId, createdAt: at, status: 'active', profile: { displayName: myProfile.displayName, avatarUrl: myProfile.avatarUrl } } });
  await kvPut({ pk: `friendInvite:${inviteId}`, type: 'friendInvite', owner: inv.fromPlayerId, expiresAt: inv.expiresAt, data: { ...inv, status: 'accepted', acceptedByPlayerId: playerId, acceptedAt: at } });
  // сохраняем публичный профиль обоих, чтобы friend_list всегда показывал имя/аватар
  await kvPut({ pk: `profile:${playerId}`, type: 'profile', owner: playerId, data: myProfile }).catch(() => null);
  if (inv.fromProfile) {
    await kvPut({ pk: `profile:${inv.fromPlayerId}`, type: 'profile', owner: inv.fromPlayerId, data: { friendId: inv.fromPlayerId, displayName: safe(inv.fromProfile.displayName || 'Друг').slice(0, 80), avatarUrl: safe(inv.fromProfile.avatarUrl || '').slice(0, 400), updatedAt: at } }).catch(() => null);
  }

  const webPush = await sendSystemWebPush({
    toPlayerId: inv.fromPlayerId,
    title: '👥 Новый друг',
    body: `${myProfile.displayName || 'Пользователь'} принял приглашение`,
    url: './?openFriends=1',
    tag: `friends-${playerId}`,
    requireInteraction: false,
    kind: 'FRIENDS_CHANGED',
    fromFriendId: playerId
  }).catch(error => ({ ok: false, error: safe(error?.message) }));

  return { ok: true, friendPlayerId: inv.fromPlayerId, webPush };
}
function roomJoinTokenKey(token) {
  const value = safe(token);
  return value ? `roomJoinToken:${hash(value)}` : '';
}
async function getRoomJoinToken(token) {
  const pk = roomJoinTokenKey(token);
  if (!pk) return { row: null, data: {} };
  const row = await kvGet(pk);
  return { row, data: payload(row) };
}
// One account-wide game slot. No TTL on slot: only compare-and-swap may replace it.
async function claimAccountGame(playerId, roomId, instanceId) {
  if (!safe(instanceId)) throw rankedRpsError('game_instance_required');
  const pk = `activeGame:${playerId}`;
  for (let attempt = 0; attempt < 6; attempt++) {
    const row = await kvGet(pk);
    const old = payload(row);
    if (old.roomId) {
      const roomRow = await kvGet(`room:${old.roomId}`);
      const room = payload(roomRow);
      let live = roomRow && room.status !== 'closed';
      if(!roomRow && old.draft?.ranked?.matchId) {
        const match=payload(await kvGet(rankedMatchKey(old.draft.ranked.matchId)));
        if(match.matchId && (!['settled','forfeited','disputed','aborted','refunded'].includes(match.status) || !['paid','refunded','not_required'].includes(match.economy?.status))) throw rankedRpsError('account_game_already_active');
      }

      if(live && !room.guestPlayerId && !room.rankedMatchId && room.inviteExpiresAt && now()>=num(room.inviteExpiresAt)) {
        await endWaitingInvite(old.roomId,'expired'); live=false;
      }

      if (live && !room.rankedMatchId && !room.solo && !room.invitedPlayerId && roomLifecycle.preparationExpired(room,now())) {
        const checked=await checkRoomPreparation(old.roomId,roomRow); live=checked?.status!=='closed';
      }
      if (live && room.rankedMatchId) {
        const match = payload(await kvGet(rankedMatchKey(room.rankedMatchId)));
        // A funded match must retain its slot until the server finalizes money.
        live = !(['settled','forfeited','disputed','aborted','refunded'].includes(match.status) && ['paid','refunded','not_required'].includes(match.economy?.status));
      }
      if (live || (!roomRow && now() - num(old.claimedAt) < 30000)) {
        if (old.roomId === roomId && old.instanceId === instanceId) return;
        throw rankedRpsError('account_game_already_active');
      }
    }
    const data = { roomId, instanceId, claimedAt: now() };
    if (!row) {
      try { await kvInsert({pk,type:'activeGame',owner:playerId,data}); return; }
      catch (error) { if (attempt === 5) throw error; }
    } else if (await kvCompareAndPut({row,type:'activeGame',owner:playerId,data})) return;
  }
  throw rankedRpsError('account_game_claim_conflict');
}
async function releaseAccountGame(playerId, roomId) {
  if (!playerId) return;
  const row = await kvGet(`activeGame:${playerId}`);
  if (row && payload(row).roomId === roomId) await kvDeleteIfPayload(row.pk, row.payload_json);
}
async function assertAccountGame(playerId, roomId, instanceId, cached) {
  const row = cached === undefined ? await kvGet(`activeGame:${playerId}`) : cached;
  if (!row) throw rankedRpsError('account_game_slot_required');
  const active = payload(row);
  if (active.roomId !== roomId || active.instanceId !== safe(instanceId)) throw rankedRpsError('account_game_owned_elsewhere');
}
async function notifyGameEnded(room, reason) {
  const text = {declined:'Соперник отклонил приглашение',expired:'Время принятия приглашения (2 минуты) истекло',cancelled:'Отправитель отменил приглашение'}[reason] || 'Приглашение закрыто';
  for (const toPlayerId of [...new Set([room.hostPlayerId, room.invitedPlayerId].filter(Boolean))]) {
    const pushId = `gameend_${room.roomId}`;
    const pk = `push:${toPlayerId}:${String(room.createdAt).padStart(13,'0')}_${pushId}`;
    const data = {pushId,kind:'GAME_INVITE_ENDED',roomId:room.roomId,reason,text,createdAt:now(),expiresAt:now()+86400000};
    await kvPut({pk,type:'push',owner:toPlayerId,expiresAt:data.expiresAt,data});
    if(CFG.chatHeadEnabled) await bumpInboxHead(toPlayerId);
    await sendSystemWebPush({toPlayerId,title:'Игра не состоится',body:text,url:'./?openFriends=1',tag:`game-${room.roomId}`,kind:data.kind});
  }
}
async function endWaitingInvite(roomId, reason, actor = '') {
  for (let attempt=0; attempt<4; attempt++) {
    const row = await kvGet(`room:${roomId}`); const room = payload(row);
    if (!row || room.status === 'closed') return {ok:true,closed:true};
    if (room.guestPlayerId || room.rankedMatchId) return {ok:false,reason:'invitation_already_accepted'};
    if (actor && ![room.hostPlayerId,room.invitedPlayerId].includes(actor)) throw new Error('room_forbidden');
    const closed = {...room,status:'closed',closedAt:now(),closeReason:reason,updatedAt:now()};
    if (!await kvCompareAndPut({row,type:'room',owner:room.hostPlayerId,expiresAt:now()+86400000,data:closed})) continue;
    await releaseAccountGame(room.hostPlayerId,roomId);
    if (room.privateInviteId && room.invitedPlayerId) await releaseAccountGame(room.invitedPlayerId,roomId);
    if (room.invitedPlayerId) await notifyGameEnded(closed,reason);
    await kvDelete(`gameInviteDue:${roomId}`);
    return {ok:true,closed:true,dueDeleted:true};
  }
  throw rankedRpsError('room_close_conflict');
}
async function actionGameInviteDecline(event, body) {
  const {playerId} = await requirePlayer(event,body);
  const {data} = await getRoomJoinToken(safe(body.joinToken));
  if (!data.roomId || data.invitedPlayerId !== playerId) throw new Error('room_invite_forbidden');
  return endWaitingInvite(data.roomId, now() >= num(data.expiresAt) ? 'expired' : 'declined', playerId);
}
async function actionGameLegacyPurge(event, body) {
  const secret=safe(process.env.GAME_MAINTENANCE_SECRET);
  if(!secret || hash(headerValue(event,'x-game-maintenance-secret'))!==hash(secret)) throw new Error('maintenance_forbidden');
  // Explicit bounded cleanup. Never delete funded/settlement data.
  let closed=0, protectedMatches=0, indexed=0;
  const rows=await kvPrefix('room:',200);
  for(const row of rows){
    const room=payload(row);
    if(!room.roomId || room.status==='closed')continue;
    const slot=payload(await kvGet(`activeGame:${room.hostPlayerId}`));
    if(slot.roomId===room.roomId){indexed++;continue;}
    if(room.rankedMatchId){protectedMatches++;continue;}
    if(body.confirm===true){
      if(await kvCompareAndPut({row,type:'room',owner:room.hostPlayerId,expiresAt:now()+86400000,data:{...room,status:'closed',closedAt:now(),closeReason:'legacy_removed'}}))closed++;
    } else closed++;
  }
  return {ok:true,dryRun:body.confirm!==true,eligibleOrClosed:closed,protectedMatches,indexed,scanned:rows.length,mayHaveMore:rows.length===200};
}
async function actionGameInviteSweep(event, body) {
  const secret = safe(process.env.GAME_MAINTENANCE_SECRET);
  if (!secret || hash(headerValue(event,'x-game-maintenance-secret')) !== hash(secret)) throw new Error('maintenance_forbidden');
  let closed=0;
  for (const row of await kvPrefix('gameInviteDue:',200)) {
    const due=payload(row);
    if (num(due.expiresAt)>now()) continue;
    const result=await endWaitingInvite(due.roomId,'expired');
    if(result.closed) { closed++; if(!result.dueDeleted) await kvDelete(row.pk); }
    else if(result.reason==='invitation_already_accepted') await kvDelete(row.pk);
  }
  return {ok:true,closed};
}
async function actionGameResetWaiting(event, body) {
  const {playerId} = await requirePlayer(event, body);
  if (body.confirm !== true) throw rankedRpsError('game_reset_confirmation_required');
  const slot = await kvGet(`activeGame:${playerId}`), active = payload(slot);
  if (!slot) return {ok:true,cleared:false};
  const row = await kvGet(`room:${active.roomId}`), room = payload(row);
  if(body.roomId&&body.roomId!==active.roomId)throw rankedRpsError('game_reset_room_mismatch');
  const matchId=room.rankedMatchId||active.draft?.ranked?.matchId;
  if(matchId){
    let match=payload(await kvGet(rankedMatchKey(matchId)));
    if(match.matchId&&!match.participants?.includes(playerId))throw new Error('ranked_match_forbidden');
    if (match.matchId && ['pending','forfeit_pending'].includes(match.status) && !roomLifecycle.started(match)) {
      match = await expireRankedPreparation(matchId, {cancel:true,actorId:playerId});
    } else if (match.matchId && (isRankedTerminal(match.status) || match.status === 'settling') && !['paid','refunded','not_required'].includes(match.economy?.status)) {
      match = await reconcileRankedMatch(matchId);
    }
    if(!match.matchId||!isRankedTerminal(match.status)||!['paid','refunded','not_required'].includes(match.economy?.status))throw rankedRpsError('ranked_settlement_pending');
  }
  if (row && !isRoomViewer(room,playerId)) throw new Error('room_forbidden');
  if (row && room.status !== 'closed') {
    if (!await kvCompareAndPut({row,type:'room',owner:room.hostPlayerId,expiresAt:now()+86400000,
      data:{...room,status:'closed',closedAt:now(),updatedAt:now(),closeReason:'user_reset_waiting'}})) throw rankedRpsError('room_close_conflict');
  }
  await Promise.all([...new Set([playerId,room.hostPlayerId,room.guestPlayerId,room.invitedPlayerId].filter(Boolean))].map(p=>releaseAccountGame(p,active.roomId)));
  await retirePrivateRoom({...room,roomId:active.roomId});
  return {ok:true,cleared:true};
}
async function actionGameDraft(event, body) {
  const {playerId,related}=await requirePlayer(event,body,p=>[`activeGame:${p}`]);
  const slot=related.get(`activeGame:${playerId}`), active=payload(slot);
  if (!slot) return {ok:true,draft:null};
  if (body.write !== true) {
    if(body.recoveryInfo!==true)return {ok:true,draft:active.draft || null,roomId:active.roomId};
    const roomRow=active.roomId?await kvGet(`room:${active.roomId}`):null,room=payload(roomRow);
    if(roomRow&&!isRoomViewer(room,playerId))throw new Error('room_forbidden');
    const matchId=room.rankedMatchId||active.draft?.ranked?.matchId||'';
    let match=matchId?payload(await kvGet(rankedMatchKey(matchId))):{};
    if(match.matchId&&!match.participants?.includes(playerId))throw new Error('ranked_match_forbidden');
    if (match.matchId && ((!roomLifecycle.started(match) && ['pending','forfeit_pending'].includes(match.status) && (!roomRow || roomLifecycle.idleExpired(room,now()))) || ((isRankedTerminal(match.status) || match.status === 'settling') && !['paid','refunded','not_required'].includes(match.economy?.status)))) match = await reconcileRankedMatch(matchId);
    const finalMatch=['settled','forfeited','disputed','aborted','refunded'].includes(match.status);
    const finalEconomy=['paid','refunded','not_required'].includes(match.economy?.status);
    const canClear=!matchId||(!!match.matchId&&finalMatch&&finalEconomy);
    const counterpart=room.hostPlayerId===playerId?(room.guestPlayerId||room.invitedPlayerId):room.hostPlayerId;
    const recovery={gameId:room.gameId||active.draft?.gameId||'war_hearts',roomStatus:room.status||(roomRow?'unknown':'missing'),
      matchId,matchStatus:match.status||(matchId?'unknown':'not_started'),economyStatus:match.economy?.status||'unknown',
      result:match.settlement?.winnerId===playerId?'win':match.settlement?.loserId===playerId?'loss':'unknown',
      ratingDelta:finalMatch&&finalEconomy?(match.settlement?.winnerId===playerId?(Number.isFinite(match.settlement.winnerDelta)?match.settlement.winnerDelta:null):match.settlement?.loserId===playerId?(Number.isFinite(match.settlement.loserDelta)?match.settlement.loserDelta:null):null):null,
      createdAt:Number(room.createdAt||active.claimedAt)||0,canClear,canCancelPreparation:!!match.matchId&&['pending','forfeit_pending'].includes(match.status)&&!roomLifecycle.started(match),canResume:!!roomRow&&room.status!=='closed'&&!finalMatch,
      hasDraft:!!active.draft,counterpartId:counterpart||'',privateInviteId:room.privateInviteId||'',
      settlementConfirmed:!!match.matchId&&finalMatch&&finalEconomy};
    return {ok:true,draft:active.draft||null,roomId:active.roomId,recovery};
  }
  if(body.roomId !== active.roomId) throw new Error('game_draft_room_mismatch');
  if (!safe(body.instanceId) || active.instanceId !== safe(body.instanceId)) throw rankedRpsError('account_game_owned_elsewhere');
  const text=JSON.stringify(body.draft ?? null);
  if(text.length>260000) throw new Error('game_draft_too_large');
  const draft=JSON.parse(text);
  if(draft && draft.gameId !== body.gameId) throw new Error('game_draft_game_mismatch');
  if (draft?.transport?.roomId && draft.transport.roomId !== active.roomId) throw rankedRpsError('game_draft_room_mismatch');
  if (JSON.stringify(active.draft)===text) return {ok:true,unchanged:true};
  if(!await kvCompareAndPut({row:slot,type:'activeGame',owner:playerId,data:{...active,draft}})) throw rankedRpsError('game_draft_conflict');
  return {ok:true};
}
async function actionGameResume(event, body) {
  const {playerId}=await requirePlayer(event,body);
  const slot=await kvGet(`activeGame:${playerId}`); const active=payload(slot);
  const row=active.roomId ? await kvGet(`room:${active.roomId}`):null; const room=payload(row);
  if(!row || room.status==='closed') throw new Error('room_closed');
  if (safe(body.roomId) !== active.roomId) throw new Error('game_resume_room_mismatch');
  if (room.gameId!==body.gameId || !isRoomParticipant(room,playerId)) throw new Error('room_forbidden');
  // Deliberate resume transfers ownership; all previous instances are fenced.
  if(!safe(body.instanceId)) throw new Error('game_instance_required');
  if(!await kvCompareAndPut({row:slot,type:'activeGame',owner:playerId,data:{...active,instanceId:safe(body.instanceId)}})) throw rankedRpsError('game_resume_conflict');
  return {ok:true,draft:active.draft || null};
}
async function actionRoomCreate(event, body, privateReservation = null) {
  const { playerId } = await requirePlayer(event, body);
  const gameId = sanitizeId(body.gameId || 'game', 80);
  const roomId = privateReservation?.roomId || rid('room');
  await claimAccountGame(playerId, roomId, safe(body.instanceId));
  const roomSecret = privateReservation?.roomSecret || crypto.randomBytes(16).toString('hex');
  if (privateReservation) {
    const existing = payload(await kvGet(`room:${roomId}`));
    if (existing.roomId) {
      if (existing.hostPlayerId !== playerId || existing.roomSecretHash !== hash(roomSecret) || existing.status === 'closed') throw new Error('private_invite_room_conflict');
      return {ok:true,roomId,roomSecret,hostPeerId:existing.hostPeerId,guestPeerId:existing.guestPeerId,room:existing};
    }
  }
  const hostPeerId = sanitizeId(body.peerId || `${playerId}:host:${rid('p')}`, 120);
  const guestPeerId = `${roomId}:guest`;
  const expiresAt = now() + roomLifecycle.PREPARATION_MS;
  const ranked = gameId === 'war_hearts';
  const room = { roomId, gameId, status: body.solo === true ? 'solo' : 'waiting', solo: body.solo === true, hostPlayerId: playerId, guestPlayerId: '', hostPeerId, guestPeerId, roomSecretHash: hash(roomSecret), ranked, matchMode: ranked ? 'ranked' : 'casual', localOnly: false, idleDeadlineAt: expiresAt, lastRoomActivityAt: now(), preparationDeadlineAt: ranked ? expiresAt : 0, createdAt: now(), updatedAt: now(), reconnectUntil: expiresAt };
  await kvPut({ pk: `room:${roomId}`, type: 'room', owner: playerId, expiresAt, data: room });
  return { ok: true, roomId, roomSecret, hostPeerId, guestPeerId, room };
}
async function actionRoomJoinTokenCreate(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const roomId = sanitizeId(body.roomId);
  const roomSecret = safe(body.roomSecret || body.secret || body.key || '');
  const roomRow = roomId ? await kvGet(`room:${roomId}`) : null;
  const room = payload(roomRow);
  if (!roomRow || room.roomSecretHash !== hash(roomSecret)) {
    return { ok: false, reason: 'room_not_found' };
  }
  if (room.gameId === RANKED_GAME_ID && roomLifecycle.preparationExpired(room, now())) {
    const checked = await checkRoomPreparation(roomId, roomRow);
    if (checked?.status === 'closed') return { ok: false, reason: 'room_closed' };
  }
  if (room.hostPlayerId !== playerId) {
    return { ok: false, reason: 'room_host_required' };
  }
  if (room.status === 'closed' || num(room.closedAt) > 0) {
    return { ok: false, reason: 'room_closed' };
  }
  await enforceRateLimit({ scope: 'room_join_token', actor: playerId, limit: 30, windowMs: 10 * 60 * 1000 });
  const token = base64url(crypto.randomBytes(24));
  const createdAt = now();
  const expiresAt = Math.min(num(room.reconnectUntil) || createdAt + CFG.roomTtlMs, createdAt + CFG.roomJoinTokenTtlMs);
  const invitedPlayerId = sanitizeId(body.invitedPlayerId || body.toFriendId || '');
  const data = { roomId, roomSecret, gameId: sanitizeId(room.gameId || 'game', 80), createdByPlayerId: playerId, invitedPlayerId, createdAt, expiresAt, redeemedAt: 0, redeemedByPlayerId: '' };
  await kvPut({ pk: roomJoinTokenKey(token), type: 'roomJoinToken', owner: playerId, expiresAt, data });
  return { ok: true, token, gameId: data.gameId, expiresAt };
}
async function actionRoomJoin(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const roomId = sanitizeId(body.roomId);
  const roomSecret = safe(body.roomSecret || body.secret || body.key || '');
  const row = roomId ? await kvGet(`room:${roomId}`) : null;
  const room = payload(row);
  if (!row || room.roomSecretHash !== hash(roomSecret)) {
    return { ok: false, reason: 'room_not_found' };
  }
  if (room.gameId === RANKED_GAME_ID && roomLifecycle.preparationExpired(room, now())) {
    const checked = await checkRoomPreparation(roomId, row);
    if (checked?.status === 'closed') return { ok: false, reason: 'room_closed' };
  }
  if (room.status === 'closed' || num(room.closedAt) > 0) {
    return { ok: false, reason: 'room_closed' };
  }
  if (num(room.reconnectUntil) > 0 && num(room.reconnectUntil) < now()) {
    return { ok: false, reason: 'room_expired' };
  }
  const requestedPeerId = sanitizeId(body.peerId || '', 120);
  if (room.hostPlayerId === playerId) {
    return { ok: false, reason: 'room_self_join_forbidden' };
  }
  if (room.invitedPlayerId && room.invitedPlayerId !== playerId) {
    return { ok: false, reason: 'room_invite_forbidden' };
  }
  if (room.guestPlayerId && room.guestPlayerId !== playerId) {
    return { ok: false, reason: 'room_already_has_guest' };
  }
  if (room.guestPlayerId === playerId && room.guestPeerId && requestedPeerId && room.guestPeerId !== requestedPeerId) {
    return { ok: false, reason: 'room_busy' };
  }
  if (room.inviteExpiresAt && now() >= num(room.inviteExpiresAt) && !room.guestPlayerId) {
    await endWaitingInvite(roomId,'expired'); return {ok:false,reason:'room_invite_expired'};
  }
  if (room.solo) return {ok:false,reason:'room_solo'};
  await claimAccountGame(playerId, roomId, safe(body.instanceId));
  room.idleDeadlineAt = now() + roomLifecycle.PREPARATION_MS;
  room.lastRoomActivityAt = now();
  room.preparationDeadlineAt = room.idleDeadlineAt;
  room.reconnectUntil = room.idleDeadlineAt;
  room.guestPlayerId = playerId;
  room.guestPeerId = requestedPeerId || sanitizeId(room.guestPeerId || `${roomId}:guest`, 120) || `${roomId}:guest`;
  room.status = room.status === 'waiting' ? 'accepted' : room.status;
  room.updatedAt = now();
  if (!await kvCompareAndPut({ row, type: 'room', owner: room.hostPlayerId, expiresAt: num(row.expires_at), data: room })) throw rankedRpsError('room_join_conflict');
  await kvDelete(`gameInviteDue:${roomId}`);
  return { ok: true, roomId, roomSecret, hostPeerId: room.hostPeerId, guestPeerId: room.guestPeerId, ranked: !!room.ranked, localOnly: !!room.localOnly, matchMode: safe(room.matchMode || (room.ranked ? 'ranked' : 'casual')), room };
}
async function actionRoomJoinTokenRedeem(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const token = safe(body.joinToken || body.token || '');
  if (!token || token.length > 180) {
    throw new Error('room_join_token_required');
  }
  const { row, data } = await getRoomJoinToken(token);
  if (!row || !data.roomId || !data.roomSecret) {
    return { ok: false, reason: 'room_join_token_not_found' };
  }
  if (num(data.expiresAt) > 0 && num(data.expiresAt) < now()) {
    return { ok: false, reason: 'room_join_token_expired' };
  }
  if (data.invitedPlayerId && data.invitedPlayerId !== playerId) {
    return { ok: false, reason: 'room_join_token_forbidden' };
  }
  if (num(data.redeemedAt) > 0 || data.redeemedByPlayerId) {
    return { ok: false, reason: 'room_join_token_used' };
  }
  const roomRow = await kvGet(`room:${sanitizeId(data.roomId)}`);
  if (!roomRow || payload(roomRow).status === 'closed') return { ok: false, reason: 'room_closed' };
  const updated = { ...data, redeemedAt: now(), redeemedByPlayerId: playerId };
  const changed = await kvCompareAndPut({ row, type: 'roomJoinToken', owner: data.createdByPlayerId || '', expiresAt: num(data.expiresAt), data: updated });
  if (!changed) {
    return { ok: false, reason: 'room_join_token_used' };
  }
  return { ok: true, roomId: data.roomId, roomSecret: data.roomSecret, gameId: data.gameId, expiresAt: num(data.expiresAt) };
}
async function actionRoomGet(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const roomId = sanitizeId(body.roomId);
  const roomSecret = safe(body.roomSecret || body.secret || body.key || '');
  const row = roomId ? await kvGet(`room:${roomId}`) : null;
  const room = payload(row);
  if (!row || room.roomSecretHash !== hash(roomSecret)) {
    return { ok: false, reason: 'room_not_found' };
  }
  if (!isRoomViewer(room, playerId)) {
    return { ok: false, reason: 'room_forbidden' };
  }
  return { ok: true, room };
}
async function retirePrivateRoom(room) {
  if(!room.privateInviteId)return;
  const pk=`pi:${sanitizeId(room.privateInviteId,100)}`,row=await kvGet(pk),v=payload(row);
  if(row&&v.roomId===room.roomId){
    if(!['completed','cancelled','declined','expired'].includes(v.status)) {
      if(!await kvCompareAndPut({row,type:'privateInvite',owner:v.from,expiresAt:now()+86400000,data:{...v,status:'completed',revision:(Number(v.revision)||0)+1,updatedAt:now()}}))throw rankedRpsError('private_invite_conflict');
    }
    for(const p of [v.from,v.to]) {
      const index=await kvGet(`piIndex:${p}:${v.id}`);if(index)await kvDeleteIfPayload(index.pk,index.payload_json);
      const slot=await kvGet(`piSlot:${p}`);if(slot&&payload(slot).inviteId===v.id)await kvDeleteIfPayload(slot.pk,slot.payload_json);
    }
  }
}
async function actionRoomClose(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const roomId = sanitizeId(body.roomId);
  const roomSecret = safe(body.roomSecret || body.secret || body.key || '');
  const row = roomId ? await kvGet(`room:${roomId}`) : null;
  const room = payload(row);
  if (!row) return { ok: true, closed: false };
  if (room.roomSecretHash !== hash(roomSecret)) {
    return { ok: false, reason: 'room_not_found' };
  }
  if (!isRoomParticipant(room, playerId)) {
    return { ok: false, reason: 'room_forbidden' };
  }
  if(room.status==='closed') { await retirePrivateRoom(room); return {ok:true,closed:true,duplicate:true}; }
  await assertAccountGame(playerId,roomId,body.instanceId);
  if (!room.guestPlayerId && !room.rankedMatchId && room.invitedPlayerId) {
    return endWaitingInvite(roomId, now() >= num(room.inviteExpiresAt) ? 'expired' : 'cancelled', playerId);
  }
  if (room.rankedMatchId) {
    const match = payload(await kvGet(rankedMatchKey(room.rankedMatchId)));
    if (!['settled','forfeited','disputed','aborted','refunded'].includes(match.status) || !['paid','refunded','not_required'].includes(match.economy?.status)) return {ok:false,reason:'ranked_settlement_pending'};
  }
  room.status = 'closed';
  room.closedAt = now();
  room.closedByPlayerId = playerId;
  room.updatedAt = now();
  if (!await kvCompareAndPut({ row, type: 'room', owner: room.hostPlayerId || '', expiresAt: now() + 600000, data: room })) throw rankedRpsError('room_close_conflict');
  await Promise.all([releaseAccountGame(room.hostPlayerId,roomId),releaseAccountGame(room.guestPlayerId,roomId)]);
  await retirePrivateRoom(room);
  return { ok: true, closed: true };
}
async function actionRoomSetMode(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const roomId = sanitizeId(body.roomId);
  const roomSecret = safe(body.roomSecret || body.secret || body.key || '');
  const row = roomId ? await kvGet(`room:${roomId}`) : null;
  const room = payload(row);
  if (!row || room.roomSecretHash !== hash(roomSecret)) return { ok: false, reason: 'room_not_found' };
  if (room.hostPlayerId !== playerId) {
    return { ok: false, reason: 'room_host_required' };
  }
  if (room.status === 'closed') return { ok: false, reason: 'room_closed' };
  const isWarHearts = room.gameId === 'war_hearts';
  if (isWarHearts && body.ranked !== true) {
    return { ok: false, reason: 'war_hearts_ranked_required' };
  }
  const ranked = isWarHearts || body.ranked === true;
  room.ranked = ranked;
  room.matchMode = ranked ? 'ranked' : 'casual';
  room.localOnly = body.localOnly === true;
  room.modeChangedByPlayerId = playerId;
  room.modeChangedAt = now();
  room.updatedAt = now();
  if (!await kvCompareAndPut({ row, type: 'room', owner: room.hostPlayerId || playerId, expiresAt: num(row.expires_at), data: room })) throw rankedRpsError('room_mode_conflict');
  return { ok: true, roomId, ranked: !!room.ranked, localOnly: !!room.localOnly, matchMode: room.matchMode };
}
const SIGNAL_TYPES = new Set(['offer', 'answer', 'ice']);
const SIGNAL_MAX_BYTES = 64 * 1024;
function normalizeSignalPayload(type, raw) {
  if (!SIGNAL_TYPES.has(type)) {
    throw new Error('signal_type_forbidden');
  }
  let text;
  try {
    text = JSON.stringify(raw ?? null);
  } catch {
    throw new Error('bad_signal_payload');
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (!bytes || bytes > SIGNAL_MAX_BYTES) {
    const error = new Error('signal_payload_too_large');
    error.httpStatus = 413;
    throw error;
  }
  const value = JSON.parse(text);
  if ((type === 'offer' || type === 'answer') && !safe(value?.sdp?.sdp || value?.sdp)) {
    throw new Error('signal_sdp_required');
  }
  if (type === 'ice' && !safe(value?.candidate)) {
    throw new Error('signal_ice_required');
  }
  return value;
}
async function actionSignalSend(event, body) {
  const {playerId,roomId,roomRow,slot}=await readSignalRoom(event,body,true);
  const roomSecret = safe(body.roomSecret || body.secret || body.key || '');
  const fromPeerId = sanitizeId(body.fromPeerId || body.peerId, 140);
  const toPeerId = sanitizeId(body.toPeerId || body.targetPeerId, 140);
  const type = sanitizeId(body.type || body.signalType || body.payload?.type, 40);
  const rawPayload = body.payload?.data !== undefined ? body.payload.data : body.payload;
  const payloadData = normalizeSignalPayload(type, rawPayload);

  const room = payload(roomRow);
  await assertAccountGame(playerId, roomId, body.instanceId, slot);
  if (!roomRow || room.roomSecretHash !== hash(roomSecret)) {
    return { ok: false, reason: 'room_not_found' };
  }
  if (room.gameId === RANKED_GAME_ID && roomLifecycle.preparationExpired(room, now())) {
    const checked = await checkRoomPreparation(roomId, roomRow);
    if (checked?.status === 'closed') return { ok: false, reason: 'room_closed' };
  }
  if (room.status === 'closed' || num(room.closedAt) > 0) {
    return { ok: false, reason: 'room_closed' };
  }
  if (!isRoomParticipant(room, playerId)) {
    return { ok: false, reason: 'room_forbidden' };
  }
  if (!toPeerId || !fromPeerId || !type) {
    throw new Error('bad_signal');
  }
  const expectedFromPeerId = expectedPeerForPlayer(room, playerId);
  const allowedPeers = new Set([room.hostPeerId, room.guestPeerId].filter(Boolean));
  if (!expectedFromPeerId || fromPeerId !== expectedFromPeerId) {
    return { ok: false, reason: 'peer_identity_mismatch' };
  }
  if (!allowedPeers.has(toPeerId) || toPeerId === fromPeerId) {
    return { ok: false, reason: 'peer_target_forbidden' };
  }
  const seq = `${now().toString().padStart(13, '0')}_${crypto.randomBytes(4).toString('hex')}`;
  const expiresAt = now() + CFG.signalTtlMs;
  await kvPut({ pk: `signal:${roomId}:${toPeerId}:${seq}`, type: 'signal', owner: toPeerId, expiresAt, data: { seq, status: 'pending', deliveredAt: 0, deliveryAttempts: 0, roomId, fromPlayerId: playerId, fromPeerId, toPeerId, type, data: payloadData, createdAt: now(), expiresAt } });
  return { ok: true, seq };
}
async function readSignalRoom(event,body,withSlot=false){
  const roomId=sanitizeId(body.roomId);
  const {playerId,related}=await requirePlayer(event,body,p=>[...(roomId?[`room:${roomId}`]:[]),...(withSlot?[`activeGame:${p}`]:[])]);
  const row=related.get(`room:${roomId}`);
  return {playerId,roomId,roomRow:row&&!roomLifecycle.idleExpired(payload(row),now())?row:null,slot:related.get(`activeGame:${playerId}`)||null};
}
async function actionSignalPoll(event, body) {
  const { playerId, roomId, roomRow, slot } = await readSignalRoom(event, body, true);
  const roomSecret = safe(body.roomSecret || body.secret || body.key || '');
  const peerId = sanitizeId(body.peerId, 140);
  const room = payload(roomRow);
  if (!roomRow || room.roomSecretHash !== hash(roomSecret)) {
    return { ok: false, reason: 'room_not_found' };
  }
  if (room.gameId === RANKED_GAME_ID && roomLifecycle.preparationExpired(room, now())) {
    const checked = await checkRoomPreparation(roomId, roomRow);
    if (checked?.status === 'closed') return { ok: false, reason: 'room_closed' };
  }
  if (room.inviteExpiresAt && now()>=num(room.inviteExpiresAt) && !room.guestPlayerId && room.status!=='closed') {
    await endWaitingInvite(roomId,'expired'); return {ok:false,reason:'room_closed'};
  }
  if (room.status === 'closed' || num(room.closedAt) > 0) {
    return { ok: false, reason: 'room_closed' };
  }
  if (!isRoomParticipant(room, playerId)) {
    return { ok: false, reason: 'room_forbidden' };
  }
  if (!peerId) {
    throw new Error('peer_id_required');
  }
  if (expectedPeerForPlayer(room, playerId) !== peerId) {
    return { ok: false, reason: 'peer_identity_mismatch' };
  }
  await assertAccountGame(playerId,roomId,body.instanceId,slot);
  const rows = await kvPrefix(`signal:${roomId}:${peerId}:`, 64);
  const messages = rows
    .map(payload)
    .filter(message => message && message.seq && message.roomId === roomId && message.toPeerId === peerId)
    .sort((left, right) => num(left.createdAt) - num(right.createdAt));
  return { ok: true, messages };
}
async function actionSignalAck(event, body) {
  const { playerId, roomId, roomRow } = await readSignalRoom(event, body);
  const roomSecret = safe(body.roomSecret || body.secret || body.key || '');
  const peerId = sanitizeId(body.peerId, 140);
  const seqs = [
    ...new Set(
      (Array.isArray(body.seqs) ? body.seqs : [body.seq])
        .map(x => sanitizeId(x, 140))
        .filter(Boolean)
        .slice(0, 200)
    )
  ];
  const room = payload(roomRow);
  if (!roomRow || room.roomSecretHash !== hash(roomSecret)) {
    return { ok: false, reason: 'room_not_found' };
  }
  if (!isRoomParticipant(room, playerId)) {
    return { ok: false, reason: 'room_forbidden' };
  }
  if (expectedPeerForPlayer(room, playerId) !== peerId) {
    return { ok: false, reason: 'peer_identity_mismatch' };
  }
  let acked = 0;
  for (const seq of seqs) {
    try {
      await kvDelete(`signal:${roomId}:${peerId}:${seq}`);
      acked++;
    } catch {}
  }
  return { ok: true, acked };
}
// ===== FRIENDS / E2EE V2 =====
async function actionProfileSet(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const old = payload(await kvGet(`profile:${playerId}`));
  const profile = { ...old, friendId: playerId, displayName: safe(body.displayName || old.displayName || 'Слушатель').slice(0, 80), avatarUrl: safe(body.avatarUrl || old.avatarUrl || '').slice(0, 400), updatedAt: now() };
  await kvPut({ pk: `profile:${playerId}`, type: 'profile', owner: playerId, data: profile });
  return { ok: true, profile };
}
async function actionProfileGet(event, body) {
  const { friendId: targetId } = await requireFriendContext(event, body, { friendFields: ['targetId', 'friendId'] });
  const row = await kvGet(`profile:${targetId}`);
  const data = payload(row);
  return { ok: true, profile: data && data.friendId ? data : null };
}
async function readFriendItems(playerId) {
  const rows = await kvPrefix(`friend:${sanitizeId(playerId)}:`, 300);
  const items = [];

  for (const row of rows) {
    const data = payload(row);
    if (!data || (data.status && data.status !== 'active')) continue;

    const friendId = sanitizeId(data.friendPlayerId || data.friendId);
    if (!friendId) continue;

    let profile = data.profile || null;
    if (!profile?.displayName) {
      const stored = payload(await kvGet(`profile:${friendId}`));
      if (stored?.friendId) profile = stored;
    }

    items.push({
      friendId,
      profile: profile || { friendId, displayName: 'Друг', avatarUrl: '' },
      createdAt: num(data.createdAt)
    });
  }

  return items.sort((left, right) => num(right.createdAt) - num(left.createdAt));
}

async function actionFriendList(event, body) {
  const { playerId } = await requirePlayer(event, body);
  return { ok: true, items: await readFriendItems(playerId) };
}
async function actionFriendRemove(event, body) {
  const { playerId, friendId: targetId } = await requireFriendContext(event, body, { friendFields: ['targetId', 'friendId'] });
  await Promise.all([
    kvDelete(`friend:${playerId}:${targetId}`).catch(() => null),
    kvDelete(`friend:${targetId}:${playerId}`).catch(() => null)
  ]);

  const webPush = await sendSystemWebPush({
    toPlayerId: targetId,
    title: '👥 Список друзей изменён',
    body: 'Обновите раздел «Друзья»',
    url: './?openFriends=1',
    tag: `friends-${playerId}`,
    requireInteraction: false,
    kind: 'FRIENDS_CHANGED',
    fromFriendId: playerId
  }).catch(error => ({ ok: false, error: safe(error?.message) }));

  return { ok: true, removed: true, webPush };
}
async function readPresenceForFriendIds(friendIds = []) {
  const ids = [...new Set((Array.isArray(friendIds) ? friendIds : []).map(id => sanitizeId(id)).filter(Boolean))].slice(0, 50);
  const presence = {};
  const at = now();

  for (const id of ids) {
    const rows = await kvPrefix(`presence:${id}:`, 10);
    const best = rows.map(payload).sort((left, right) => num(right.onlineUntil) - num(left.onlineUntil))[0] || null;
    presence[id] = {
      online: !!best && num(best.onlineUntil) > at,
      lastSeenAt: Math.max(0, num(best?.updatedAt)),
      currentGameId: sanitizeId(best?.currentGameId, 80),
      currentRoomId: sanitizeId(best?.currentRoomId, 96)
    };
  }

  return presence;
}

async function actionPresenceBatch(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const requested = [...new Set((Array.isArray(body.friendIds) ? body.friendIds : []).map(id => sanitizeId(id)).filter(id => id && id !== playerId))].slice(0, 50);
  const allowed = await getActiveFriendIdSet(playerId);
  const ids = requested.filter(id => allowed.has(id));
  return { ok: true, presence: await readPresenceForFriendIds(ids) };
}

async function actionFriendsSnapshot(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const items = await readFriendItems(playerId);
  const presence = await readPresenceForFriendIds(items.map(item => item.friendId));
  const generatedAt = now();
  const revision = hash(stableStringify({
    items: items.map(item => ({
      friendId: item.friendId,
      profile: item.profile,
      createdAt: item.createdAt
    })),
    presence
  })).slice(0, 32);

  return {
    ok: true,
    snapshot: {
      version: 1,
      revision,
      items,
      presence,
      generatedAt
    }
  };
}
const FOREGROUND_SUPPRESSED_PUSH_KINDS = new Set(['CHAT_MESSAGE', 'GAME_INVITE', 'GAME_INVITE_V2']);
async function isPlayerForeground(playerId) {
  try {
    const rows = await kvPrefix(`presence:${sanitizeId(playerId)}:`, 10);
    const at = now();
    return rows.map(payload).some(p => p && p.foreground === true && num(p.onlineUntil) > at);
  } catch { return false; }
}
async function sendSystemWebPush({ toPlayerId, targetDeviceId = '', title, body, url = './', tag = 'vi3-notification', requireInteraction = false, kind = '', fromFriendId = '', gameId = '', msgId = '', callId = '', logicalSessionId = '', ownerDeviceId = '', ownerLabel = '', ownerEpoch = 0 } = {}) {
  if (!CFG.webPushFunctionUrl || !CFG.webPushSecret || !toPlayerId) return { ok: false, skipped: true };
  // Приложение получателя открыто на переднем плане — пуш не нужен (iOS не отдаёт service worker список вкладок).
  if (!callId && FOREGROUND_SUPPRESSED_PUSH_KINDS.has(kind) && await isPlayerForeground(toPlayerId)) {
    return { ok: true, skipped: true, reason: 'recipient_foreground' };
  }
  const usage = currentUsage();
  if (usage) usage.internalWebPushCalls++;
  try {
    const res = await fetch(CFG.webPushFunctionUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Vi3-Admin': CFG.webPushSecret },
      body: JSON.stringify({ action: 'send_to_player', playerId: toPlayerId, targetDeviceId, title, body, url, tag, requireInteraction, kind, fromFriendId, gameId, msgId, callId, logicalSessionId, ownerDeviceId, ownerLabel, ownerEpoch })
    });
    const json = await res.json().catch(() => ({}));
    return json;
  } catch (err) {
    return { ok: false, error: safe(err.message || err) };
  }
}
async function actionPushSend(event, body) {
  const { playerId } = await requirePlayer(event, body);
  await enforceRateLimit({ scope: 'push_send', actor: playerId, limit: 20, windowMs: 60 * 1000 });
  const toFriendId = await requireFriendship(playerId, body.toFriendId || body.toPlayerId);
  const pushId = rid('push');
  const kind = safe(body.kind || 'GENERIC').slice(0, 40);
  let gameId = sanitizeId(body.gameId || '');
  const joinToken = safe(body.joinToken || '').slice(0, 180);
  const text = safe(body.text || '').slice(0, 300);
  let gameRoomId = '';
  let gameInviteExpiresAt = 0;
  if (kind === 'GAME_INVITE') {
    const join = await getRoomJoinToken(joinToken);
    const tokenGameId = sanitizeId(join.data.gameId || '');
    if (!join.row || join.data.createdByPlayerId !== playerId || num(join.data.redeemedAt) > 0 || join.data.redeemedByPlayerId || !tokenGameId || (gameId && gameId !== tokenGameId) || (join.data.invitedPlayerId && join.data.invitedPlayerId !== toFriendId)) {
      throw new Error('game_join_token_invalid');
    }
    if (!join.data.invitedPlayerId) {
      const changed = await kvCompareAndPut({ row: join.row, type: 'roomJoinToken', owner: playerId, expiresAt: num(join.row.expires_at), data: { ...join.data, invitedPlayerId: toFriendId } });
      if (!changed) throw rankedRpsError('game_join_token_conflict');
    }
    gameId = tokenGameId;
    gameInviteExpiresAt = num(join.data.expiresAt);
    gameRoomId = sanitizeId(join.data.roomId);
    const roomRow = await kvGet(`room:${gameRoomId}`); const room = payload(roomRow);
    if (!roomRow || room.status === 'closed' || room.guestPlayerId || room.rankedMatchId) throw new Error('room_invite_unavailable');
    if (room.invitedPlayerId) throw new Error('room_invite_already_sent');
    gameInviteExpiresAt = Math.min(gameInviteExpiresAt, now()+120000);
    if (!await kvCompareAndPut({row:roomRow,type:'room',owner:playerId,expiresAt:Math.max(num(roomRow.expires_at),now()+86400000),data:{...room,invitedPlayerId:toFriendId,inviteExpiresAt:gameInviteExpiresAt,updatedAt:now()}})) throw rankedRpsError('room_invite_conflict');
    await kvPut({pk:`gameInviteDue:${gameRoomId}`,type:'gameInviteDue',owner:playerId,data:{roomId:gameRoomId,expiresAt:gameInviteExpiresAt}});

  }
  const createdAt = now();
  const expiresAt = kind === 'GAME_INVITE' ? Math.min(gameInviteExpiresAt || createdAt + 300000, createdAt + 300000) : createdAt + 7 * 24 * 60 * 60 * 1000;
  const profile = shared?.profile || payload(await kvGet(`profile:${playerId}`));
  const fromName = safe(profile.displayName || body.displayName || 'Друг').slice(0, 80);
  await kvPut({ pk: `push:${toFriendId}:${createdAt.toString().padStart(13, '0')}_${pushId}`, type: 'push', owner: toFriendId, expiresAt, data: { pushId, fromName, fromFriendId: playerId, kind, gameId, roomId:gameRoomId, joinToken, text, createdAt, expiresAt } });
  if (CFG.chatHeadEnabled) await bumpInboxHead(toFriendId);
  const isGameInvite = kind === 'GAME_INVITE';
  const webPush = await sendSystemWebPush({
    toPlayerId: toFriendId,
    title: `${isGameInvite ? '🎮' : '🔔'} ${fromName}`,
    body: isGameInvite ? 'Приглашает в рейтинговую «Войну Сердец», ставка 100 ♦. У вас 2 минуты, чтобы принять.' : 'Ждёт вас в приложении',
    url: isGameInvite ? `./?openFriends=1&gameInvite=${encodeURIComponent(pushId)}` : './?openFriends=1',
    tag: isGameInvite ? `game-${gameRoomId || pushId}` : `push-${pushId}`,
    requireInteraction: true,
    kind,
    fromFriendId: playerId,
    gameId
  });
  return { ok: true, pushId, expiresAt, webPush };
}
async function actionPushPoll(event, body) {
  const {playerId,related}=await requirePlayer(event,body,p=>[`inboxHead:${p}`]);
  const deviceId = sanitizeId(body.deviceId, 120);
  if (!deviceId) {
    throw new Error('push_device_required');
  }
  const requestedPushId = sanitizeId(body.pushId, 120);
  let inboxRev='';
  if(CFG.chatHeadEnabled&&!requestedPushId){
    inboxRev=safe(payload(related.get(`inboxHead:${playerId}`)).rev);
    if(!inboxRev)inboxRev=await bumpInboxHead(playerId);
    if(safe(body.knownRev)===inboxRev)return {ok:true,deviceId,notModified:true,rev:inboxRev,items:[]};
  }
  const rows = await kvPrefix(`push:${playerId}:`, 100,true);
  const batch=await kvGetBatch(rows.flatMap(row=>{
    const m=payload(row);
    return [...(requestedPushId?[]:[`pushAck:${playerId}:${deviceId}:${sanitizeId(m.pushId,120)}`]),...(m.kind==='GAME_INVITE'&&m.roomId?[`room:${m.roomId}`]:[])];
  }));
  const t = now();
  const items = [];
  for (const row of rows) {
    const item = payload(row);
    if (requestedPushId && item.pushId !== requestedPushId) continue;
    if (item.kind === 'GAME_INVITE' && item.roomId) {
      const room = payload(batch.get(`room:${item.roomId}`));
      if (!CFG.chatHeadEnabled && room.inviteExpiresAt && now() >= num(room.inviteExpiresAt) && !room.guestPlayerId && room.status !== 'closed') await endWaitingInvite(item.roomId,'expired');
      if (!room.roomId || room.status === 'closed' || room.guestPlayerId || now() >= num(item.expiresAt)) continue;
    }

    const exp = num(item.expiresAt);
    const age = t - num(item.createdAt);
    const stale = (exp && exp < t) || (item.kind === 'GAME_INVITE' && age > 300000) || (item.kind === 'VOICE_CALL' && age > 120000);
    if (stale) {
      if (!CFG.chatHeadEnabled) await kvDelete(row.pk).catch(() => null);
      continue;
    }
    const pushId = sanitizeId(item.pushId, 120);
    if (!pushId) continue;
    const ack = requestedPushId ? null : batch.get(`pushAck:${playerId}:${deviceId}:${pushId}`);
    if (ack) continue;
    items.push(item);
  }
  items.sort((a, b) => num(a.createdAt) - num(b.createdAt));
  return { ok: true, deviceId, items, ...(CFG.chatHeadEnabled?{rev:inboxRev,notModified:false}:{}) };
}
async function actionPushAck(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const deviceId = sanitizeId(body.deviceId, 120);
  if (!deviceId) {
    throw new Error('push_device_required');
  }
  const ids = [...new Set((Array.isArray(body.pushIds) ? body.pushIds : [body.pushId]).map(value => sanitizeId(value, 120)).filter(Boolean))].slice(0, 100);
  if (!ids.length) {
    return { ok: true, acked: 0 };
  }
  const at = now();
  const expiresAt = at + 7 * 24 * 60 * 60 * 1000;
  await Promise.all(ids.map(pushId => kvPut({ pk: `pushAck:${playerId}:${deviceId}:${pushId}`, type: 'pushAck', owner: playerId, expiresAt, data: { playerId, deviceId, pushId, ackedAt: at } })));
  // pushAck is device-scoped; it must not invalidate the shared invite/push revision.
  return { ok: true, deviceId, acked: ids.length };
}
function chatRoomId(a, b) {
  return [sanitizeId(a), sanitizeId(b)].sort().join(':');
}
const CHAT_RETENTION_DAYS = new Set([1, 7, 30]);
async function bumpRevisionHead(pk,type,owner,expiresAt=0,extra=null){
  const rev=rid('rev');
  await kvPut({pk,type,owner,expiresAt:expiresAt||now()+45*24*60*60*1000,data:{rev,updatedAt:now(),...(extra||{})}});
  return rev;
}
const bumpChatMessageHead=room=>bumpRevisionHead(`chatMsgHead:${room}`,'chatMsgHead',room);
const bumpChatReceiptHead=room=>bumpRevisionHead(`chatReceiptHead:${room}`,'chatReceiptHead',room);
const bumpChatPreferenceHead=async(room,playerId)=>{
  // Состояние снимка (срок хранения, очистка, purge) дублируем в ревизию настроек: опрос «ничего нового»
  // читает только её и не трогает chatPref и chatRoom.
  let extra=null;
  try{
    const [prefRow,roomRow]=await Promise.all([kvGet(`chatPref:${room}:${playerId}`),kvGet(`chatRoom:${room}`)]);
    const pref=payload(prefRow),roomState=payload(roomRow);
    extra={retentionDays:normalizeRetentionDays(pref.retentionDays),clearedBefore:num(pref.clearedBefore),purgeBefore:num(roomState.purgeBefore)};
  }catch{}
  return bumpRevisionHead(`chatPrefHead:${room}:${playerId}`,'chatPrefHead',playerId,0,extra);
};
const bumpInboxHead=playerId=>bumpRevisionHead(`inboxHead:${playerId}`,'inboxHead',playerId,now()+8*24*60*60*1000);

function normalizeRetentionDays(value) {
  const days = Math.floor(num(value, 30));
  return CHAT_RETENTION_DAYS.has(days) ? days : 30;
}
async function getChatPreference(room, playerId) {
  const row = await kvGet(`chatPref:${room}:${playerId}`);
  const data = payload(row);
  return { retentionDays: normalizeRetentionDays(data.retentionDays), clearedBefore: num(data.clearedBefore), updatedAt: num(data.updatedAt) };
}
async function getChatRoomState(room) {
  const row = await kvGet(`chatRoom:${room}`);
  const data = payload(row);
  return { purgeBefore: num(data.purgeBefore), purgeId: safe(data.purgeId), purgedBy: sanitizeId(data.purgedBy), updatedAt: num(data.updatedAt) };
}
// ---- chat_sync: change log + cursor (1:1 personal dialogs only) ----
const CHAT_CHANGE_TTL_MS = 31 * 24 * 60 * 60 * 1000;
const chatChangePk = (room, at, tag) => `chatChange:${room}:${String(at).padStart(13, '0')}_${tag}`;
const chatChangePrefix = room => `chatChange:${room}:`;
const chatHeadRow = (pk, type, owner, expiresAt, seq) => ({ pk, type, owner, expiresAt: expiresAt || now() + 45 * 24 * 60 * 60 * 1000, data: { rev: rid('rev'), updatedAt: now(), seq: seq || '' } });
const isTxConflictError = error => /Transaction locks invalidated|Transaction not found|Aborted \(|Conflict|RESOURCE_EXHAUSTED|Overloaded/i.test(String(error?.message || ''));
async function kvWriteTx(ops) {
  const list = (Array.isArray(ops) ? ops : []).filter(op => op && op.pk);
  if (!list.length) return;
  const driver = await getYdb();
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await driver.tableClient.withSession(async session => {
        const usage = currentUsage();
        const state = usage ? (usage.ydbCost ||= createCostState()) : createCostState();
        const decls = [];
        const tuples = [];
        const params = {};
        list.forEach((op, i) => {
          decls.push(`DECLARE $pk${i} AS Utf8; DECLARE $ty${i} AS Utf8; DECLARE $ow${i} AS Utf8; DECLARE $up${i} AS Uint64; DECLARE $ex${i} AS Uint64; DECLARE $pl${i} AS Utf8;`);
          tuples.push(`($pk${i}, $ty${i}, $ow${i}, $up${i}, IF($ex${i} = 0, NULL, DateTime::FromMilliseconds($ex${i})), $pl${i})`);
          params[`$pk${i}`] = tvUtf8(op.pk);
          params[`$ty${i}`] = tvUtf8(op.type || '');
          params[`$ow${i}`] = tvUtf8(op.owner || '');
          params[`$up${i}`] = tvUint64(now());
          params[`$ex${i}`] = tvUint64(num(op.expiresAt));
          params[`$pl${i}`] = tvUtf8(JSON.stringify(op.data || {}));
        });
        const sql = `${decls.join('\n')}\nUPSERT INTO ${TABLE} (pk, type, owner, updated_at, expires_at, payload_json) VALUES ${tuples.join(',\n')};`;
        const started = now();
        const meta = await session.beginTransaction({ serializableReadWrite: {} });
        const txId = meta?.id || meta?.txId;
        if (!txId) throw new Error('tx_begin_failed');
        try {
          await executeMeasured({ session, sdk: ydbMod, sql, params, state, txControl: { txId, commitTx: true } });
        } catch (error) {
          try { await session.rollbackTransaction({ txId }); } catch {}
          throw error;
        } finally {
          if (usage) { usage.queryCount++; usage.queryDurationMs = (usage.queryDurationMs || 0) + Math.max(0, now() - started); }
        }
      });
      return;
    } catch (error) {
      lastError = error;
      if (!isTxConflictError(error) || attempt === 3) throw error;
      await new Promise(resolve => setTimeout(resolve, 30 + Math.floor(Math.random() * 70)));
    }
  }
  throw lastError;
}
async function chatDelta(room, cursor, limit = 200) {
  const res = await query(
    `DECLARE $from AS Utf8;
     DECLARE $to AS Utf8;
     DECLARE $lim AS Uint64;
     SELECT pk, payload_json FROM ${TABLE}
     WHERE pk > $from AND pk < $to
     ORDER BY pk
     LIMIT $lim;`,
    { $from: tvUtf8(cursor), $to: tvUtf8(`${chatChangePrefix(room)}\uffff`), $lim: tvUint64(limit) }
  );
  const changes = rowsOf(res).map(row => ({ pk: safe(row.pk), ...payload(row) })).filter(item => item.room === room);
  const cursorOut = changes.length ? changes[changes.length - 1].pk : cursor;
  const more = changes.length >= limit;
  const msgPks = [...new Set(changes.filter(c => c.kind === 'message' && c.chatPk).map(c => c.chatPk))];
  const msgBatch = msgPks.length ? await kvGetBatch(msgPks) : new Map();
  const messages = new Map();
  for (const pk of msgPks) {
    const m = payload(msgBatch.get(pk));
    if (m?.msgId && num(m.cryptoVersion) === 2) messages.set(m.msgId, m);
  }
  const receiptIds = [...new Set([...messages.keys(), ...changes.filter(c => c.kind === 'receipt').flatMap(c => Array.isArray(c.msgIds) ? c.msgIds : [c.msgId]).filter(Boolean)])];
  const receiptKeys = receiptIds.map(id => `chatReceipt:${room}:${id}`);
  const receiptBatch = receiptKeys.length ? await kvGetBatch(receiptKeys) : new Map();
  const receiptOf = id => payload(receiptBatch.get(`chatReceipt:${room}:${id}`));
  const items = [...messages.values()].sort((a, b) => num(a.createdAt) - num(b.createdAt)).map(m => publicChatMessage(m, receiptOf(m.msgId)));
  const receipts = receiptIds.filter(id => !messages.has(id)).map(id => {
    const r = receiptOf(id);
    return r?.msgId === id ? { msgId: id, deliveredAt: num(r.deliveredAt), readAt: num(r.readAt), updatedAt: num(r.updatedAt) } : null;
  }).filter(Boolean);
  return { cursor: cursorOut, more, items, receipts };
}
async function chatSnapshotState(room, prefData, roomData) {
  const rows = await kvPrefix(`chat:${room}:`, 80, true);
  const receipts = await kvGetBatch(rows.map(row => `chatReceipt:${room}:${payload(row).msgId}`));
  const receipt = m => payload(receipts.get(`chatReceipt:${room}:${m.msgId}`));
  const retentionDays = normalizeRetentionDays(prefData.retentionDays);
  const cutoff = Math.max(num(prefData.clearedBefore), num(roomData.purgeBefore), now() - retentionDays * 24 * 60 * 60 * 1000);
  const items = rows.map(payload)
    .filter(m => num(m.cryptoVersion) === 2 && num(m.createdAt) >= cutoff)
    .sort((a, b) => num(a.createdAt) - num(b.createdAt))
    .slice(-80)
    .map(m => publicChatMessage(m, receipt(m)));
  const latest = await kvPrefix(chatChangePrefix(room), 1, true);
  // The prefix itself is a valid "from the beginning of the log" cursor: a chat whose history predates
  // the change log has no rows yet, and an empty cursor would force a full snapshot on every poll.
  const cursor = latest.length ? safe(latest[0].pk) : chatChangePrefix(room);
  return { items, receipts: [], retentionDays, cutoff, cursor };
}
async function actionChatSync(event, body) {
  const { playerId, room, related: rows } = await requireFriendContext(event, body, { poll: true });
  const msgHead = payload(rows.get(`chatMsgHead:${room}`));
  const rcptHead = payload(rows.get(`chatReceiptHead:${room}`));
  const prefHead = payload(rows.get(`chatPrefHead:${room}:${playerId}`));
  const headState = prefHead && (prefHead.retentionDays !== undefined || prefHead.clearedBefore !== undefined);
  let prefData, roomData, prefRev = safe(prefHead.rev);
  if (headState) {
    prefData = { retentionDays: prefHead.retentionDays, clearedBefore: prefHead.clearedBefore };
    roomData = { purgeBefore: prefHead.purgeBefore };
  } else {
    prefData = payload(await kvGet(`chatPref:${room}:${playerId}`));
    roomData = payload(await kvGet(`chatRoom:${room}`));
    // Первый опрос старой комнаты: сохраняем состояние снимка в ревизию настроек, чтобы больше не читать chatPref/chatRoom.
    try {
      const state = { retentionDays: normalizeRetentionDays(prefData.retentionDays), clearedBefore: num(prefData.clearedBefore), purgeBefore: num(roomData.purgeBefore) };
      prefRev = prefRev || rid('rev');
      await kvPut({ pk: `chatPrefHead:${room}:${playerId}`, type: 'chatPrefHead', owner: playerId, expiresAt: now() + 45 * 24 * 60 * 60 * 1000, data: { ...prefHead, ...state, rev: prefRev, updatedAt: num(prefHead.updatedAt) || now() } });
    } catch {}
  }
  const heads = { msgRev: safe(msgHead.rev), rcptRev: safe(rcptHead.rev), prefRev };
  const retentionDays = normalizeRetentionDays(prefData.retentionDays);
  const cutoff = Math.max(num(prefData.clearedBefore), num(roomData.purgeBefore), now() - retentionDays * 24 * 60 * 60 * 1000);
  const base = { ok: true, ...heads, retentionDays, cutoff, serverNow: now() };
  const cursorIn = safe(body.cursor).slice(0, 240);
  const cursorValid = cursorIn.startsWith(chatChangePrefix(room));
  const sameHeads = heads.msgRev === safe(body.knownMsgRev) && heads.rcptRev === safe(body.knownRcptRev) && heads.prefRev === safe(body.knownPrefRev);
  if (body.forceFull !== true && body.snapshot !== true && cursorValid && sameHeads) {
    return { ...base, notModified: true, snapshot: false, items: [], receipts: [] };
  }
  if (body.forceFull === true || body.snapshot === true || !cursorValid) {
    const snap = await chatSnapshotState(room, prefData, roomData);
    return { ...base, ...snap, snapshot: true, notModified: false };
  }
  const delta = await chatDelta(room, cursorIn);
  if (!delta.items.length && !delta.receipts.length && !delta.more) {
    // Heads changed but the change log has nothing new after the cursor: never skip silently.
    const prefChanged = safe(body.knownPrefRev) !== heads.prefRev;
    const lastSeq = [safe(msgHead.seq), safe(rcptHead.seq)].filter(Boolean).sort().pop() || '';
    if (prefChanged || (lastSeq && lastSeq !== cursorIn)) {
      const snap = await chatSnapshotState(room, prefData, roomData);
      return { ...base, ...snap, snapshot: true, notModified: false };
    }
    return { ...base, notModified: true, snapshot: false, items: [], receipts: [] };
  }
  return { ...base, notModified: false, snapshot: false, cursor: delta.cursor, more: delta.more, items: delta.items, receipts: delta.receipts };
}
async function setChatPurgeBarrier(room, playerId) {
  const at = now();
  const state = { purgeBefore: at, purgeId: rid('purge'), purgedBy: playerId, updatedAt: at };
  await kvPut({ pk: `chatRoom:${room}`, type: 'chatRoom', owner: room, data: state });
  return state;
}
async function deleteChatRowsThrough(room, cutoff, batchSize = 300, maxBatches = 20) {
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const rows = await kvPrefix(`chat:${room}:`, batchSize);
    const targets = rows.filter(row => num(payload(row).createdAt) <= num(cutoff));
    if (!targets.length) break;
    await Promise.all(
      targets.flatMap(row => {
        const message = payload(row);
        return [
          kvDelete(row.pk).catch(() => null),
          message.msgId ? kvDelete(`chatById:${room}:${message.msgId}`).catch(() => null) : Promise.resolve(),
          message.clientMsgId && message.fromFriendId ? kvDelete(`chatClient:${room}:${message.fromFriendId}:${message.clientMsgId}`).catch(() => null) : Promise.resolve(),
          message.msgId ? kvDelete(`chatReceipt:${room}:${message.msgId}`).catch(() => null) : Promise.resolve()
        ];
      })
    );
    deleted += targets.length;
    if (targets.length < batchSize) break;
  }
  return deleted;
}
function normalizePublicJwk(raw) {
  const jwk = raw && typeof raw === 'object' ? raw : {};
  const out = { kty: safe(jwk.kty), crv: safe(jwk.crv), x: safe(jwk.x), y: safe(jwk.y), ext: true };
  if (out.kty !== 'EC' || out.crv !== 'P-256' || !/^[A-Za-z0-9_-]{40,60}$/.test(out.x) || !/^[A-Za-z0-9_-]{40,60}$/.test(out.y)) {
    throw new Error('bad_crypto_public_key');
  }
  return out;
}
function publicKeyFingerprint(jwk) {
  return base64url(crypto.createHash('sha256').update(`${jwk.crv}:${jwk.x}:${jwk.y}`, 'utf8').digest());
}
async function getCryptoDevices(playerId, { activeOnly = true } = {}) {
  const rows = await kvPrefix(`cryptoDevice:${sanitizeId(playerId)}:`, 30);
  return rows
    .map(payload)
    .filter(item => item?.deviceId)
    .filter(item => !activeOnly || !item.revokedAt)
    .sort((a, b) => num(a.createdAt) - num(b.createdAt));
}
function normalizeCryptoPack(raw) {
  const pack = raw && typeof raw === 'object' ? raw : {};
  const envelopes = (Array.isArray(pack.envelopes) ? pack.envelopes : []).slice(0, 30).map(item => ({ ownerId: sanitizeId(item?.ownerId), deviceId: sanitizeId(item?.deviceId, 120), wrapIv: safe(item?.wrapIv), wrappedKey: safe(item?.wrappedKey) }));
  if (num(pack.version) !== 2 || safe(pack.algorithm) !== 'ECDH-P256+HKDF-SHA256+AES-256-GCM' || !sanitizeId(pack.senderDeviceId, 120) || !safe(pack.aad) || !safe(pack.iv) || !safe(pack.kdfSalt) || !safe(pack.ciphertext) || !envelopes.length) {
    throw new Error('bad_crypto_payload');
  }
  if (safe(pack.ciphertext).length > 24000 || safe(pack.aad).length > 1600 || safe(pack.kdfSalt).length > 100 || safe(pack.iv).length > 100 || envelopes.some(item => !item.ownerId || !item.deviceId || item.wrapIv.length > 100 || item.wrappedKey.length > 300)) {
    throw new Error('bad_crypto_payload_size');
  }
  return {
    version: 2,
    algorithm: 'ECDH-P256+HKDF-SHA256+AES-256-GCM',
    senderDeviceId: sanitizeId(pack.senderDeviceId, 120),
    senderPublicJwk: normalizePublicJwk(pack.senderPublicJwk),
    senderFingerprint: safe(pack.senderFingerprint).slice(0, 100),
    clientMsgId: sanitizeId(pack.clientMsgId, 120),
    aad: safe(pack.aad),
    iv: safe(pack.iv),
    kdfSalt: safe(pack.kdfSalt),
    ciphertext: safe(pack.ciphertext),
    envelopes
  };
}
function decodeCryptoAad(encoded) {
  let data;
  try {
    data = JSON.parse(base64urlDecode(encoded).toString('utf8'));
  } catch {
    throw new Error('bad_crypto_aad');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('bad_crypto_aad');
  }
  return {
    v: num(data.v),
    kind: sanitizeId(data.kind, 40),
    room: safe(data.room),
    fromFriendId: sanitizeId(data.fromFriendId),
    toFriendId: sanitizeId(data.toFriendId),
    clientMsgId: sanitizeId(data.clientMsgId, 120),
    subjectMsgId: sanitizeId(data.subjectMsgId, 96),
    senderDeviceId: sanitizeId(data.senderDeviceId, 120)
  };
}
function validateCryptoAad({ pack, room, playerId, friendId, kind, clientMsgId = '', subjectMsgId = '' }) {
  const aad = decodeCryptoAad(pack.aad);
  if (aad.v !== 2) throw new Error('bad_crypto_aad_version');
  if (aad.kind !== sanitizeId(kind, 40)) {
    throw new Error('bad_crypto_aad_kind');
  }
  if (aad.room !== room) {
    throw new Error('bad_crypto_aad_room');
  }
  if (aad.fromFriendId !== playerId) {
    throw new Error('bad_crypto_aad_sender');
  }
  if (aad.toFriendId !== friendId) {
    throw new Error('bad_crypto_aad_recipient');
  }
  if (aad.senderDeviceId !== pack.senderDeviceId) {
    throw new Error('bad_crypto_aad_device');
  }
  if (aad.clientMsgId !== sanitizeId(clientMsgId || pack.clientMsgId, 120)) {
    throw new Error('bad_crypto_aad_client_message');
  }
  if (aad.subjectMsgId !== sanitizeId(subjectMsgId, 96)) {
    throw new Error('bad_crypto_aad_subject');
  }
  return aad;
}
async function validateCryptoPack({ pack, playerId, friendId, room, kind, clientMsgId = '', subjectMsgId = '', devices = null }) {
  const normalized = normalizeCryptoPack(pack);
  const senderDevices = devices?.mine || await getCryptoDevices(playerId);
  const senderDevice = senderDevices.find(item => item.deviceId === normalized.senderDeviceId);
  if (!senderDevice) throw new Error('crypto_sender_device_required');
  const actualFingerprint = publicKeyFingerprint(normalized.senderPublicJwk);
  if (actualFingerprint !== senderDevice.fingerprint || normalized.senderFingerprint !== senderDevice.fingerprint) {
    throw new Error('crypto_sender_key_mismatch');
  }
  const myDevices = devices?.mine || senderDevices;
  const friendDevices = devices?.friend || await getCryptoDevices(friendId);
  if (!myDevices.length || !friendDevices.length) {
    throw new Error('crypto_devices_missing');
  }
  const expected = new Set([...myDevices, ...friendDevices].map(item => `${item.ownerId}:${item.deviceId}`));
  const received = new Set(normalized.envelopes.map(item => `${item.ownerId}:${item.deviceId}`));
  if (expected.size !== received.size || [...expected].some(key => !received.has(key))) {
    throw new Error('crypto_envelope_coverage_mismatch');
  }
  const envelopeKeys = normalized.envelopes.map(item => `${item.ownerId}:${item.deviceId}`);
  if (new Set(envelopeKeys).size !== envelopeKeys.length) {
    throw new Error('crypto_duplicate_envelope');
  }
  if (normalized.envelopes.some(item => item.ownerId !== playerId && item.ownerId !== friendId)) {
    throw new Error('crypto_foreign_envelope');
  }
  validateCryptoAad({ pack: normalized, room, playerId, friendId, kind, clientMsgId, subjectMsgId });
  return normalized;
}
async function actionCryptoDeviceRegister(event, body) {
  const { playerId } = await requirePlayer(event, body);
  if (!CFG.chatE2eeV2) throw new Error('chat_e2ee_disabled');

  const deviceId = sanitizeId(body.deviceId, 120);
  if (!deviceId) throw new Error('crypto_device_required');

  const publicJwk = normalizePublicJwk(body.publicJwk);
  const fingerprint = publicKeyFingerprint(publicJwk);
  const suppliedFingerprint = safe(body.fingerprint);
  if (suppliedFingerprint && suppliedFingerprint !== fingerprint) {
    throw new Error('crypto_fingerprint_mismatch');
  }

  const pk = `cryptoDevice:${playerId}:${deviceId}`;
  const oldRow = await kvGet(pk);
  const old = payload(oldRow);

  if (oldRow && old.fingerprint === fingerprint && !old.revokedAt) {
    return {
      ok: true,
      duplicate: true,
      unchanged: true,
      device: old
    };
  }

  await enforceRateLimit({
    scope: 'crypto_register',
    actor: playerId,
    limit: 8,
    windowMs: 10 * 60 * 1000
  });

  if (old?.fingerprint && old.fingerprint !== fingerprint && !old.revokedAt) {
    throw new Error('crypto_device_key_conflict');
  }

  const deviceStableId = sanitizeId(body.deviceStableId || '', 120);
  const registeredAt = now();
  if (deviceStableId) {
    const rows = await kvPrefix(`cryptoDevice:${playerId}:`, 100);
    await Promise.all(
      rows.map(async row => {
        const item = payload(row);
        if (!item.deviceId || item.deviceId === deviceId || item.revokedAt || item.deviceStableId !== deviceStableId) return;
        item.revokedAt = registeredAt;
        item.updatedAt = registeredAt;
        await kvPut({ pk: row.pk, type: 'cryptoDevice', owner: playerId, expiresAt: registeredAt + 30 * 24 * 60 * 60 * 1000, data: item });
      })
    );
  }
  const active = await getCryptoDevices(playerId);
  if (!active.some(item => item.deviceId === deviceId) && active.length >= 12) {
    const error = new Error('crypto_device_limit');
    error.httpStatus = 409;
    throw error;
  }
  const data = { ownerId: playerId, deviceId, publicJwk, fingerprint, label: safe(body.label || 'Устройство').slice(0, 80), deviceStableId, createdAt: old.createdAt || registeredAt, updatedAt: registeredAt, revokedAt: 0 };
  await kvPut({ pk, type: 'cryptoDevice', owner: playerId, data });
  return { ok: true, device: data };
}
async function actionCryptoDeviceList(event, body) {
  const { playerId, friendId } = await requireFriendContext(event, body);
  const [mine, peer] = await Promise.all([getCryptoDevices(playerId), getCryptoDevices(friendId)]);
  return { ok: true, items: [...mine, ...peer].map(item => ({ ownerId: item.ownerId, deviceId: item.deviceId, publicJwk: item.publicJwk, fingerprint: item.fingerprint, label: item.label, createdAt: item.createdAt })) };
}
async function actionCryptoDeviceRevoke(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const deviceId = sanitizeId(body.deviceId, 120);
  if (!deviceId) throw new Error('crypto_device_required');
  const pk = `cryptoDevice:${playerId}:${deviceId}`;
  const row = await kvGet(pk);
  const data = payload(row);
  if (!row || data.ownerId !== playerId) {
    throw new Error('crypto_device_not_found');
  }
  data.revokedAt = now();
  data.updatedAt = data.revokedAt;
  await kvPut({ pk, type: 'cryptoDevice', owner: playerId, expiresAt: data.revokedAt + 30 * 24 * 60 * 60 * 1000, data });
  return { ok: true, revoked: true, deviceId };
}
async function actionCryptoDeviceSelfList(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const items = await getCryptoDevices(playerId, { activeOnly: false });
  return { ok: true, items: items.map(item => ({ ownerId: item.ownerId, deviceId: item.deviceId, deviceStableId: item.deviceStableId || '', publicJwk: item.publicJwk, fingerprint: item.fingerprint, label: item.label, createdAt: item.createdAt, updatedAt: item.updatedAt, revokedAt: item.revokedAt || 0 })) };
}
async function actionCryptoDeviceReset(event, body) {
  const { playerId } = await requirePlayer(event, body);
  await enforceRateLimit({ scope: 'crypto_reset', actor: playerId, limit: 3, windowMs: 24 * 60 * 60 * 1000 });
  const rows = await kvPrefix(`cryptoDevice:${playerId}:`, 100);
  const at = now();
  let revoked = 0;
  for (const row of rows) {
    const data = payload(row);
    if (!data.deviceId || data.revokedAt) continue;
    data.revokedAt = at;
    data.updatedAt = at;
    await kvPut({ pk: row.pk, type: 'cryptoDevice', owner: playerId, expiresAt: at + 30 * 24 * 60 * 60 * 1000, data });
    revoked++;
  }
  return { ok: true, revoked, resetAt: at, historyReadable: false };
}
async function findChatRow(room, msgId) {
  const indexRow = await kvGet(`chatById:${room}:${msgId}`);
  const index = payload(indexRow);
  if (!index?.chatPk) return null;
  const row = await kvGet(index.chatPk);
  return row && payload(row)?.msgId === msgId ? row : null;
}
async function requireChatMessageContext(event, body, { cryptoVersion = 0 } = {}) {
  const context = await requireFriendContext(event, body);
  const msgId = sanitizeId(body.msgId, 96);
  if (!msgId) throw new Error('msg_required');
  const row = await findChatRow(context.room, msgId);
  if (!row) throw new Error('chat_message_not_found');
  const message = payload(row);
  const participants = new Set([safe(message.fromFriendId), safe(message.toFriendId)]);
  if (!participants.has(context.playerId) || !participants.has(context.friendId)) {
    throw new Error('chat_message_forbidden');
  }
  if (cryptoVersion > 0 && num(message.cryptoVersion) !== cryptoVersion) {
    throw new Error('chat_crypto_version_mismatch');
  }
  return { ...context, row, message, msgId };
}
function publicChatMessage(message, receipt = null) {
  const { deliveredAt: legacyDeliveredAt, readAt: legacyReadAt, ...data } = message || {};
  return { ...data, deliveredAt: Math.max(num(receipt?.deliveredAt), num(legacyDeliveredAt)), readAt: Math.max(num(receipt?.readAt), num(legacyReadAt)) };
}
async function actionChatPeerRegister(event,body){const {playerId,friendId,room}=await requireFriendContext(event,body);const peerId=sanitizeId(body.peerId,140);if(!peerId||!peerId.startsWith(`${playerId}:chat:`))throw new Error('chat_peer_identity_invalid');const pk=`chatPeer:${room}:${playerId}`;await kvPut({pk,type:'chatPeer',owner:playerId,expiresAt:now()+45000,data:{room,playerId,friendId,peerId,updatedAt:now(),expiresAt:now()+45000}});return {ok:true,peerId,expiresAt:now()+45000};}
async function actionChatPeerSignalSend(event,body){const {playerId,friendId,room}=await requireFriendContext(event,body);const fromPeerId=sanitizeId(body.fromPeerId,140),type=sanitizeId(body.type,20);if(!fromPeerId||!fromPeerId.startsWith(`${playerId}:chat:`)||!['offer','answer','ice'].includes(type))throw new Error('chat_peer_identity_invalid');const sender=payload(await kvGet(`chatPeer:${room}:${playerId}`)),target=payload(await kvGet(`chatPeer:${room}:${friendId}`));if(sender.peerId!==fromPeerId||!target.peerId||target.expiresAt<now())return {ok:false,reason:'chat_peer_unavailable'};const data=normalizeSignalPayload(type,body.data);const seq=`${now().toString().padStart(13,'0')}_${crypto.randomBytes(4).toString('hex')}`;const expiresAt=now()+2*60*1000;await kvPut({pk:`chatPeerSignal:${room}:${target.peerId}:${seq}`,type:'chatPeerSignal',owner:friendId,expiresAt,data:{seq,room,fromFriendId:playerId,toFriendId:friendId,fromPeerId,toPeerId:target.peerId,type,data,createdAt:now(),expiresAt}});return {ok:true,seq};}
async function actionChatPeerSignalPoll(event,body){const {playerId,room}=await requireFriendContext(event,body);const peerId=sanitizeId(body.peerId,140);if(!peerId||!peerId.startsWith(`${playerId}:chat:`))throw new Error('chat_peer_identity_invalid');const own=payload(await kvGet(`chatPeer:${room}:${playerId}`));if(own.peerId!==peerId||own.expiresAt<now())return {ok:false,reason:'chat_peer_not_registered'};const rows=await kvPrefixOrdered(`chatPeerSignal:${room}:${peerId}:`,40,'');const messages=rows.map(payload).filter(x=>x?.toFriendId===playerId&&x?.toPeerId===peerId&&x.expiresAt>now());return {ok:true,messages};}
async function actionChatPeerSignalAck(event,body){const {playerId,room}=await requireFriendContext(event,body);const peerId=sanitizeId(body.peerId,140);const seq=sanitizeId(body.seq,140);if(!peerId||!seq||!peerId.startsWith(`${playerId}:chat:`))throw new Error('chat_peer_identity_invalid');const row=await kvGet(`chatPeerSignal:${room}:${peerId}:${seq}`);if(row&&payload(row).toPeerId===playerId)await kvDelete(row.pk);return {ok:true};}

async function actionChatSendV2(event, body, shared = null, batch = null) {
  if (!CFG.chatE2eeV2) {
    throw new Error('chat_e2ee_disabled');
  }
  const { playerId, friendId: toFriendId, room } = shared?.ctx || await requireFriendContext(event, body, { friendFields: ['toFriendId', 'friendId'] });
  if (!shared?.rateDone) await enforceRateLimit({ scope: 'chat_send', actor: playerId, limit: 40, windowMs: 60 * 1000, cost: shared?.rateCost || 1 });
  const requestedClientMsgId = sanitizeId(body.clientMsgId || body.crypto?.clientMsgId, 120);
  const cryptoPack = await validateCryptoPack({ pack: body.crypto, playerId, friendId: toFriendId, room, kind: 'message', clientMsgId: requestedClientMsgId, subjectMsgId: '', devices: shared?.devices || null });
  const createdAt = now();
  const msgId = rid('chat');
  const clientMsgId = requestedClientMsgId;
  if (!clientMsgId) {
    throw new Error('client_msg_id_required');
  }
  const duplicateRow = await kvGet(`chatClient:${room}:${playerId}:${clientMsgId}`);
  const duplicate = payload(duplicateRow);
  if (duplicate?.msgId) {
    return { ok: true, duplicate: true, msgId: duplicate.msgId, clientMsgId, cryptoVersion: 2, createdAt: num(duplicate.createdAt) };
  }
  const msg = { msgId, clientMsgId, room, fromFriendId: playerId, toFriendId, cryptoVersion: 2, crypto: cryptoPack, revision: 1, createdAt, updatedAt: createdAt, deletedAt: 0 };
  const chatPk = `chat:${room}:${String(createdAt).padStart(13, '0')}:${msgId}`;
  const chatExpiresAt = createdAt + 30 * 24 * 60 * 60 * 1000;
  const roomState = shared?.roomState || await getChatRoomState(room);
  if (roomState.purgeBefore >= createdAt) {
    return { ok: false, reason: 'chat_purged_during_send', retryable: true };
  }
  const pushId = rid('push');
  const expiresAt = createdAt + 7 * 24 * 60 * 60 * 1000;
  const changeAt = now();
  const changePk = chatChangePk(room, changeAt, `m_${msgId}`);
  // Message, idempotency index, change event, revision heads and inbox push commit together.
  await kvWriteTx([
    { pk: chatPk, type: 'chat', owner: room, expiresAt: chatExpiresAt, data: msg },
    { pk: `chatById:${room}:${msgId}`, type: 'chatById', owner: room, expiresAt: chatExpiresAt, data: { room, msgId, chatPk, clientMsgId, createdAt } },
    { pk: `chatClient:${room}:${playerId}:${clientMsgId}`, type: 'chatClient', owner: playerId, expiresAt: chatExpiresAt, data: { room, msgId, chatPk, clientMsgId, createdAt } },
    { pk: changePk, type: 'chatChange', owner: room, expiresAt: createdAt + CHAT_CHANGE_TTL_MS, data: { room, at: changeAt, kind: 'message', msgId, chatPk } },
    chatHeadRow(`chatMsgHead:${room}`, 'chatMsgHead', room, 0, changePk),
    { pk: `push:${toFriendId}:${String(createdAt).padStart(13, '0')}_${pushId}`, type: 'push', owner: toFriendId, expiresAt, data: { pushId, msgId, fromFriendId: playerId, kind: 'CHAT_MESSAGE', cryptoVersion: 2, createdAt, expiresAt } },
    chatHeadRow(`inboxHead:${toFriendId}`, 'inboxHead', toFriendId, now() + 8 * 24 * 60 * 60 * 1000, changePk)
  ]);
  const profile = shared?.profile || payload(await kvGet(`profile:${playerId}`));
  const fromName = safe(profile.displayName || body.displayName || 'Друг').slice(0, 80);
  // Пакетная отправка: один push на друга, а не на каждое сообщение пачки.
  let webPush;
  if (batch?.pushedFriends?.has(toFriendId)) {
    webPush = { ok: true, skipped: true, reason: 'chat_batch_dedup' };
  } else {
    batch?.pushedFriends?.add(toFriendId);
    webPush = await sendSystemWebPush({ toPlayerId: toFriendId, title: `💬 ${fromName}`, body: 'Новое сообщение', url: `./?openFriends=1&chatWith=${encodeURIComponent(playerId)}`, tag: `chat-${room}`, requireInteraction: true, kind: 'CHAT_MESSAGE', fromFriendId: playerId, msgId });
  }
  return { ok: true, msgId, clientMsgId, cryptoVersion: 2, createdAt, webPush };
}
async function actionChatSendBatchV2(event,body){
  const items=Array.isArray(body.items)?body.items.slice(0,20):[];
  if(!items.length)throw new Error('chat_batch_empty');
  const results=[];
  // Общее для пачки: контекст друга, устройства E2EE, лимит, состояние комнаты и профиль — по одному разу.
  let shared=null, sharedError=null;
  const batch={pushedFriends:new Set()};
  try{
    const first=items[0];
    const ctx=await requireFriendContext(event,{toFriendId:first?.toFriendId},{friendFields:['toFriendId','friendId']});
    const [mine,friend]=await Promise.all([getCryptoDevices(ctx.playerId),getCryptoDevices(ctx.friendId)]);
    await enforceRateLimit({scope:'chat_send',actor:ctx.playerId,limit:40,windowMs:60*1000,cost:items.length});
    const roomState=await getChatRoomState(ctx.room);
    const profile=payload(await kvGet(`profile:${ctx.playerId}`));
    shared={ctx,devices:{mine,friend},roomState,profile,rateDone:true};
  }catch(error){sharedError=error;}
  for(const item of items){
    const clientMsgId=sanitizeId(item?.clientMsgId||item?.crypto?.clientMsgId,120);
    try{
      if(sharedError)throw sharedError;
      const target=sanitizeId(item?.toFriendId||'');
      const useShared=shared && (!target || target===shared.ctx.friendId) ? shared : null;
      const result=await actionChatSendV2(event,{toFriendId:item?.toFriendId,clientMsgId,crypto:item?.crypto},useShared,batch);
      results.push({clientMsgId,ok:result?.ok!==false,...result});
    }catch(error){results.push({clientMsgId,ok:false,error:safe(error?.message||'chat_batch_item_failed'),status:Number(error?.httpStatus||error?.status||500)});}
  }
  return {ok:true,results};
}
async function actionChatSettingsGet(event, body) {
  const { playerId, room } = await requireFriendContext(event, body);
  return { ok: true, settings: await getChatPreference(room, playerId) };
}
async function actionChatSettingsSet(event, body) {
  const { playerId, room } = await requireFriendContext(event, body);
  const old = await getChatPreference(room, playerId);
  const retentionDays = normalizeRetentionDays(body.retentionDays);
  const settings = { ...old, retentionDays, updatedAt: now() };
  await kvPut({ pk: `chatPref:${room}:${playerId}`, type: 'chatPref', owner: playerId, data: settings });
  await bumpChatPreferenceHead(room,playerId);
  return { ok: true, settings };
}
async function actionChatPoll(event, body) {
  const {playerId,room,related:heads} = await requireFriendContext(event,body,{poll:true});
  const snapshot = body.snapshot === true;
  const after = snapshot ? 0 : num(body.after,0);
  let headSnapshot=null;
  if (CFG.chatHeadEnabled) {
    headSnapshot={msgRev:safe(payload(heads.get(`chatMsgHead:${room}`)).rev),rcptRev:safe(payload(heads.get(`chatReceiptHead:${room}`)).rev),prefRev:safe(payload(heads.get(`chatPrefHead:${room}:${playerId}`)).rev)};
    if(headSnapshot.msgRev&&headSnapshot.rcptRev&&headSnapshot.prefRev&&body.forceFull!==true&&safe(body.knownMsgRev)===headSnapshot.msgRev&&safe(body.knownRcptRev)===headSnapshot.rcptRev&&safe(body.knownPrefRev)===headSnapshot.prefRev)return {ok:true,notModified:true,...headSnapshot,items:[]};
    if(!headSnapshot.msgRev)headSnapshot.msgRev=await bumpChatMessageHead(room);
    if(!headSnapshot.rcptRev)headSnapshot.rcptRev=await bumpChatReceiptHead(room);
    if(!headSnapshot.prefRev)headSnapshot.prefRev=await bumpChatPreferenceHead(room,playerId);
  }
  // requireFriendContext already batch-loads these rows with the revision heads.
  // Reuse that snapshot: a changed chat_poll needs one fewer YDB round trip.
  const prefRow=heads.get(`chatPref:${room}:${playerId}`), roomRow=heads.get(`chatRoom:${room}`);
  const prefData = payload(prefRow), roomData = payload(roomRow);
  const retentionDays = normalizeRetentionDays(prefData.retentionDays);
  const cutoff = Math.max(num(prefData.clearedBefore), num(roomData.purgeBefore), now() - retentionDays * 24 * 60 * 60 * 1000);
  const rows = await kvPrefix(`chat:${room}:`,snapshot ? 80 : 300,true);
  const receipts = await kvGetBatch(rows.map(row=>`chatReceipt:${room}:${payload(row).msgId}`));
  const receipt = m => payload(receipts.get(`chatReceipt:${room}:${m.msgId}`));
  const items = rows
    .map(payload)
    .filter(message => num(message.cryptoVersion) === 2 && num(message.createdAt) >= cutoff && Math.max(num(message.createdAt), num(message.updatedAt), num(receipt(message)?.updatedAt)) > after)
    .sort((a, b) => num(a.createdAt) - num(b.createdAt))
    .slice(-80)
    .map(message => publicChatMessage(message, receipt(message)));
  if (snapshot || CFG.chatHeadEnabled) return {ok:true,items,...headSnapshot,notModified:false,retentionDays,cutoff,serverNow:now(),snapshot};
  return { ok: true, items };
}
async function actionChatMessageGet(event, body) {
  const { room, message } = await requireChatMessageContext(event, body, { cryptoVersion: 2 });
  const receipt = payload(await kvGet(`chatReceipt:${room}:${message.msgId}`));
  return { ok: true, message: publicChatMessage(message, receipt) };
}
async function actionChatClear(event, body) {
  const { playerId, room } = await requireFriendContext(event, body);
  const old = await getChatPreference(room, playerId);
  const clearedBefore = now();
  await kvPut({ pk: `chatPref:${room}:${playerId}`, type: 'chatPref', owner: playerId, data: { ...old, clearedBefore, updatedAt: clearedBefore } });
  await bumpChatPreferenceHead(room,playerId);
  return { ok: true, scope: 'self', clearedBefore };
}
async function actionChatPurgeBoth(event, body) {
  const { playerId, friendId, room } = await requireFriendContext(event, body);
  const barrier = await setChatPurgeBarrier(room, playerId);
  await Promise.all([
    kvPut({ pk: `chatPref:${room}:${playerId}`, type: 'chatPref', owner: playerId, data: { retentionDays: 30, clearedBefore: barrier.purgeBefore, updatedAt: barrier.purgeBefore } }),
    kvPut({ pk: `chatPref:${room}:${friendId}`, type: 'chatPref', owner: friendId, data: { retentionDays: 30, clearedBefore: barrier.purgeBefore, updatedAt: barrier.purgeBefore } })
  ]);
  const deleted = await deleteChatRowsThrough(room, barrier.purgeBefore);
  await Promise.all([bumpChatMessageHead(room), bumpChatReceiptHead(room), bumpChatPreferenceHead(room, playerId), bumpChatPreferenceHead(room, friendId)]);
  return { ok: true, scope: 'both', deleted, purgeId: barrier.purgeId, purgedAt: barrier.purgeBefore };
}
async function actionChatReceipt(event, body, receiptKind) {
  const { playerId, friendId, room } = await requireFriendContext(event, body);
  const ids=[...new Set((Array.isArray(body.msgIds)?body.msgIds:[body.msgId]).map(x=>sanitizeId(x,96)).filter(Boolean))].slice(0,100);
  if(!ids.length) return {ok:true,updated:0,at:now()};
  const keys=ids.map(id=>`chatReceipt:${room}:${id}`);
  const index=await kvGetBatch([...keys,...ids.map(id=>`chatById:${room}:${id}`)]);
  const pending=ids.map((msgId,i)=>({msgId,pk:keys[i],row:index.get(keys[i]),chatPk:payload(index.get(`chatById:${room}:${msgId}`)).chatPk}))
    .filter(x=>x.chatPk?.startsWith(`chat:${room}:`) && !payload(x.row)[receiptKind==='read'?'readAt':'deliveredAt']);
  const messages=await kvGetBatch(pending.map(x=>x.chatPk));
  let updated=0;
  const updatedIds=[];
  const at=now();
  try {
    for(const {msgId,pk,row,chatPk} of pending){
      const m=payload(messages.get(chatPk));
      if(m.msgId!==msgId || num(m.cryptoVersion)!==2 || m.fromFriendId!==friendId || m.toFriendId!==playerId) continue;
      const old=payload(row);
      const data={room,msgId,fromFriendId:friendId,toFriendId:playerId,updatedAt:at,updatedBy:playerId,
        deliveredAt:old.deliveredAt||at,readAt:old.readAt||(receiptKind==='read'?at:0)};
      const args={pk,type:'chatReceipt',owner:playerId,expiresAt:num(m.createdAt)+2592000000,data};
      if(row){if(!await kvCompareAndPut({...args,row})) throw new Error('chat_receipt_conflict');}
      else await kvInsert(args);
      updatedIds.push(msgId);
      updated++;
    }
  } finally {
    if (updated) {
      const changeAt = now();
      const changePk = chatChangePk(room, changeAt, `r_${rid('rcpt')}`);
      await kvWriteTx([
        { pk: changePk, type: 'chatChange', owner: room, expiresAt: changeAt + CHAT_CHANGE_TTL_MS, data: { room, at: changeAt, kind: 'receipt', msgIds: updatedIds } },
        chatHeadRow(`chatReceiptHead:${room}`, 'chatReceiptHead', room, 0, changePk)
      ]);
    }
  }
  return {ok:true,updated,at};
}
async function actionChatDelivered(event, body) {
  return actionChatReceipt(event, body, 'delivered');
}
async function actionChatRead(event, body) {
  return actionChatReceipt(event, body, 'read');
}
async function actionChatUpdateV2(event, body) {
  if (!CFG.chatE2eeV2) throw new Error('chat_e2ee_disabled');
  const { playerId, friendId, room, row, message: msg } = await requireChatMessageContext(event, body, { cryptoVersion: 2 });
  const expectedRevision = Math.max(1, num(body.expectedRevision));
  if (num(msg.revision, 1) !== expectedRevision) {
    const error = new Error('chat_revision_conflict');
    error.httpStatus = 409;
    throw error;
  }
  msg.crypto = await validateCryptoPack({ pack: body.crypto, playerId, friendId, room, kind: 'reaction', clientMsgId: body.crypto?.clientMsgId, subjectMsgId: msg.msgId });
  msg.revision = expectedRevision + 1;
  msg.updatedAt = now();
  const changed = await kvCompareAndPut({ row, type: 'chat', owner: room, expiresAt: num(row.expires_at) || num(msg.createdAt) + 30 * 24 * 60 * 60 * 1000, data: msg });
  if (!changed) {
    const error = new Error('chat_revision_conflict');
    error.httpStatus = 409;
    throw error;
  }
  const changePk = chatChangePk(room, now(), `m_${msg.msgId}_${msg.revision}`);
  await kvWriteTx([
    { pk: changePk, type: 'chatChange', owner: room, expiresAt: num(msg.createdAt) + CHAT_CHANGE_TTL_MS, data: { room, at: now(), kind: 'message', msgId: msg.msgId, chatPk: row.pk } },
    chatHeadRow(`chatMsgHead:${room}`, 'chatMsgHead', room, 0, changePk)
  ]);
  return { ok: true, updated: 1, cryptoVersion: 2, revision: msg.revision, at: msg.updatedAt };
}
async function actionChatDeleteV2(event, body) {
  if (!CFG.chatE2eeV2) {
    throw new Error('chat_e2ee_disabled');
  }
  const { playerId, friendId, room, row, message: msg } = await requireChatMessageContext(event, body, { cryptoVersion: 2 });
  const expectedRevision = Math.max(1, num(body.expectedRevision, 1));
  if (num(msg.revision, 1) !== expectedRevision) {
    const error = new Error('chat_revision_conflict');
    error.httpStatus = 409;
    throw error;
  }
  msg.crypto = await validateCryptoPack({ pack: body.crypto, playerId, friendId, room, kind: 'tombstone', clientMsgId: body.crypto?.clientMsgId, subjectMsgId: msg.msgId });
  msg.revision = expectedRevision + 1;
  msg.deletedAt = Math.max(num(body.deletedAt), now());
  msg.updatedAt = msg.deletedAt;
  const changed = await kvCompareAndPut({ row, type: 'chat', owner: room, expiresAt: num(row.expires_at) || num(msg.createdAt) + 30 * 24 * 60 * 60 * 1000, data: msg });
  if (!changed) {
    const error = new Error('chat_revision_conflict');
    error.httpStatus = 409;
    throw error;
  }
  const changePk = chatChangePk(room, now(), `m_${msg.msgId}_${msg.revision}`);
  await kvWriteTx([
    { pk: changePk, type: 'chatChange', owner: room, expiresAt: num(msg.createdAt) + CHAT_CHANGE_TTL_MS, data: { room, at: now(), kind: 'message', msgId: msg.msgId, chatPk: row.pk } },
    chatHeadRow(`chatMsgHead:${room}`, 'chatMsgHead', room, 0, changePk)
  ]);
  return { ok: true, deleted: 1, tombstone: true, revision: msg.revision, cryptoVersion: 2, at: msg.deletedAt };
}
const VOICE_TERMINAL_STATUSES = new Set(['ended', 'ended_by_friend', 'closed', 'closed_external', 'cancelled', 'declined', 'failed']);

async function saveVoiceLog({ callId, fromPlayerId, toPlayerId, roomId, status, startedAt = 0, endedAt = 0, durationSec = 0 } = {}) {
  const room = chatRoomId(fromPlayerId, toPlayerId);
  const at = now();
  const oldRow = callId ? await kvGet(`voice:${room}:${callId}`) : null;
  const old = payload(oldRow);
  const data = { ...old, callId, room, roomId, fromPlayerId, toPlayerId, status: safe(status || old.status || 'created'), createdAt: old.createdAt || at, startedAt: startedAt || old.startedAt || 0, endedAt: endedAt || old.endedAt || 0, durationSec: durationSec || old.durationSec || 0, updatedAt: at };
  await kvPut({ pk: `voice:${room}:${callId}`, type: 'voice', owner: room, expiresAt: at + 90 * 24 * 60 * 60 * 1000, data });
  return data;
}
async function actionVoiceHistory(event, body) {
  const { room } = await requireFriendContext(event, body, { friendFields: ['friendId', 'withFriendId'] });
  const rows = await kvPrefix(`voice:${room}:`, 100);
  const items = rows
    .map(payload)
    .sort((a, b) => num(a.createdAt) - num(b.createdAt))
    .slice(-50);
  return { ok: true, items };
}
async function actionVoiceCallCreate(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const toFriendId = await requireFriendship(playerId, body.toFriendId || body.friendId);
  const peerId = sanitizeId(body.peerId || `${playerId}:voice:${rid('p')}`, 140);
  const roomRes = await actionRoomCreate(event, { ...body, gameId: 'voice_call', peerId });
  const roomRow = await kvGet(`room:${roomRes.roomId}`);
  const voiceRoom = payload(roomRow);
  if (roomRow) {
    voiceRoom.invitedPlayerId = toFriendId;
    voiceRoom.updatedAt = now();
    await kvPut({ pk: `room:${roomRes.roomId}`, type: 'room', owner: playerId, expiresAt: voiceRoom.reconnectUntil || now() + CFG.roomTtlMs, data: voiceRoom });
  }
  const callId = rid('voice');
  await saveVoiceLog({ callId, fromPlayerId: playerId, toPlayerId: toFriendId, roomId: roomRes.roomId, status: 'ringing' });
  await kvPut({
    pk: `push:${toFriendId}:${now().toString().padStart(13, '0')}_${callId}`,
    type: 'push',
    owner: toFriendId,
    expiresAt: now() + 2 * 60 * 1000,
    data: { pushId: callId, callId, fromFriendId: playerId, kind: 'VOICE_CALL', roomId: roomRes.roomId, roomSecret: roomRes.roomSecret, createdAt: now(), expiresAt: now() + 2 * 60 * 1000 }
  }).catch(() => null);
  if (CFG.chatHeadEnabled) await bumpInboxHead(toFriendId);
  const profile = payload(await kvGet(`profile:${playerId}`));
  const fromName = safe(profile.displayName || body.displayName || 'Друг').slice(0, 80);
  const webPush = await sendSystemWebPush({ toPlayerId: toFriendId, title: `📞 ${fromName}`, body: 'Входящий звонок', url: './?openFriends=1', tag: `voice-${roomRes.roomId}`, requireInteraction: true, kind: 'VOICE_CALL', fromFriendId: playerId, callId });
  return { ok: true, callId, roomId: roomRes.roomId, roomSecret: roomRes.roomSecret, hostPeerId: roomRes.hostPeerId, guestPeerId: roomRes.guestPeerId, webPush };
}
async function actionVoiceCallJoin(event, body) {
  const { playerId, friendId, room: voiceRoomKey } = await requireFriendContext(event, body, { friendFields: ['friendId', 'fromFriendId'] });
  const callId = sanitizeId(body.callId || '', 96);
  const roomId = sanitizeId(body.roomId);
  const roomSecret = safe(body.roomSecret || body.secret || body.key || '');
  const peerId = sanitizeId(body.peerId || `${playerId}:voice:${rid('p')}`, 140);
  const roomRow = roomId ? await kvGet(`room:${roomId}`) : null;
  const room = payload(roomRow);
  if (!roomRow || room.roomSecretHash !== hash(roomSecret)) {
    return { ok: false, reason: 'room_not_found' };
  }
  if (room.gameId !== 'voice_call' || room.hostPlayerId !== friendId) {
    return { ok: false, reason: 'voice_room_forbidden' };
  }
  if (room.invitedPlayerId !== playerId) {
    return { ok: false, reason: 'room_invite_forbidden' };
  }
  if (callId) {
    const logRow = await kvGet(`voice:${voiceRoomKey}:${callId}`);
    const log = payload(logRow);
    if (!logRow) return { ok: false, reason: 'voice_call_not_found' };
    if (log.fromPlayerId !== friendId || log.toPlayerId !== playerId || log.roomId !== roomId) {
      return { ok: false, reason: 'voice_call_forbidden' };
    }
    if (log.status === 'connected') {
      return { ok: false, reason: 'voice_busy' };
    }
  }
  const joined = await actionRoomJoin(event, { ...body, roomId, roomSecret, peerId });
  if (!joined?.ok) return joined;
  if (callId) {
    await saveVoiceLog({ callId, fromPlayerId: friendId, toPlayerId: playerId, roomId, status: 'connected', startedAt: now() });
  }
  return { ok: true, callId, roomId, roomSecret, hostPeerId: joined.hostPeerId, guestPeerId: joined.guestPeerId, room: joined.room };
}
async function actionVoiceCallEnd(event, body) {
  const { playerId, friendId, room: voiceRoomKey } = await requireFriendContext(event, body, { friendFields: ['friendId', 'withFriendId'] });
  const callId = sanitizeId(body.callId || '', 96);
  const roomId = sanitizeId(body.roomId);
  const status = sanitizeId(body.status || 'ended', 40);
  const durationSec = Math.max(0, Math.min(num(body.durationSec), 86400));
  if (!callId) return { ok: true, ended: false };

  const logRow = await kvGet(`voice:${voiceRoomKey}:${callId}`);
  const log = payload(logRow);
  if (!logRow) return { ok: true, ended: false };

  const participants = new Set([safe(log.fromPlayerId), safe(log.toPlayerId)]);
  if (!participants.has(playerId) || !participants.has(friendId)) {
    throw new Error('voice_call_forbidden');
  }
  if (roomId && log.roomId && log.roomId !== roomId) {
    throw new Error('voice_room_mismatch');
  }
  if (num(log.endedAt) > 0 || VOICE_TERMINAL_STATUSES.has(safe(log.status))) {
    return { ok: true, ended: true, duplicate: true, status: safe(log.status), endedAt: num(log.endedAt), durationSec: num(log.durationSec) };
  }

  if (roomId) {
    await actionRoomClose(event, { ...body, roomId }).catch(() => null);
  }

  const endedAt = now();
  const completed = await saveVoiceLog({ callId, fromPlayerId: log.fromPlayerId, toPlayerId: log.toPlayerId, roomId: log.roomId || roomId, status, startedAt: num(log.startedAt), endedAt, durationSec });
  return { ok: true, ended: true, duplicate: false, status: completed.status, endedAt: completed.endedAt, durationSec: completed.durationSec };
}
const FAVORITE_STATE_VERSION = 1;
const FAVORITE_MUTATION_HISTORY_LIMIT = 500;
function favoriteStateKey(playerId) {
  return `favoriteState:${sanitizeId(playerId, 96)}`;
}
function normalizeFavoriteItem(uid, raw = {}) {
  const trackUid = sanitizeId(uid || raw.uid, 160);
  const track = LISTEN_TRACK_CATALOG.get(trackUid);
  if (!track) return null;
  const status = ['active', 'inactive', 'deleted'].includes(safe(raw.status)) ? safe(raw.status) : raw.deletedAt ? 'deleted' : raw.inactiveAt ? 'inactive' : 'active';
  return {
    uid: trackUid,
    album: track.album,
    status,
    liked: status === 'active',
    addedAt: Math.max(0, num(raw.addedAt)),
    updatedAt: Math.max(0, num(raw.updatedAt)),
    inactiveAt: status === 'inactive' ? Math.max(0, num(raw.inactiveAt || raw.updatedAt)) : 0,
    deletedAt: status === 'deleted' ? Math.max(0, num(raw.deletedAt || raw.updatedAt)) : 0,
    rewardEligible: raw.rewardEligible === true,
    mutationId: sanitizeId(raw.mutationId, 160)
  };
}
function normalizeFavoriteState(raw = {}, playerId = '') {
  const sourceItems = raw.items && typeof raw.items === 'object' ? raw.items : {};
  const items = {};
  Object.entries(sourceItems).forEach(([uid, item]) => {
    const normalized = normalizeFavoriteItem(uid, item);
    if (normalized) items[normalized.uid] = normalized;
  });
  return {
    version: FAVORITE_STATE_VERSION,
    playerId: sanitizeId(playerId || raw.playerId, 96),
    revision: Math.max(0, Math.floor(num(raw.revision))),
    items,
    mutationIds: [...new Set((Array.isArray(raw.mutationIds) ? raw.mutationIds : []).map(value => sanitizeId(value, 160)).filter(Boolean))].slice(-FAVORITE_MUTATION_HISTORY_LIMIT),
    bootstrapImportedAt: Math.max(0, num(raw.bootstrapImportedAt)),
    createdAt: Math.max(0, num(raw.createdAt)) || now(),
    updatedAt: Math.max(0, num(raw.updatedAt)) || now()
  };
}
function publicFavoriteState(raw) {
  const state = normalizeFavoriteState(raw, raw?.playerId);
  const items = Object.values(state.items).sort((left, right) => num(left.addedAt) - num(right.addedAt) || left.uid.localeCompare(right.uid));
  return {
    version: state.version,
    revision: state.revision,
    activeCount: items.filter(item => item.status === 'active').length,
    rewardEligibleCount: items.filter(item => item.status === 'active' && item.rewardEligible).length,
    items: items.map(item => ({ uid: item.uid, album: item.album, status: item.status, liked: item.status === 'active', addedAt: item.addedAt, updatedAt: item.updatedAt, inactiveAt: item.inactiveAt, deletedAt: item.deletedAt })),
    bootstrapImported: state.bootstrapImportedAt > 0,
    bootstrapImportedAt: state.bootstrapImportedAt,
    updatedAt: state.updatedAt
  };
}
async function getOrCreateFavoriteState(playerId) {
  const key = favoriteStateKey(playerId);
  let row = await kvGet(key);
  if (!row) {
    const state = normalizeFavoriteState({}, playerId);
    try {
      await kvInsert({ pk: key, type: 'favoriteState', owner: playerId, data: state });
    } catch {}
    row = await kvGet(key);
  }
  if (!row) {
    throw new Error('favorite_state_create_failed');
  }
  return { row, state: normalizeFavoriteState(payload(row), playerId) };
}
function favoriteRewardCount(raw) {
  const state = normalizeFavoriteState(raw, raw?.playerId);
  return Object.values(state.items).filter(item => item.status === 'active' && item.rewardEligible).length;
}
async function actionFavoriteStateGet(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const { state } = await getOrCreateFavoriteState(playerId);
  return { ok: true, shadow: CFG.favoriteRewardsShadow, rewardsEnabled: !CFG.favoriteRewardsShadow, state: publicFavoriteState(state), rewards: [], wallet: null };
}
async function actionFavoriteStateMutate(event, body) {
  const { playerId } = await requirePlayer(event, body);
  await enforceRateLimit({ scope: 'favorite_mutate', actor: playerId, limit: 180, windowMs: 60 * 60 * 1000 });
  const uid = sanitizeId(body.uid, 160);
  const track = LISTEN_TRACK_CATALOG.get(uid);
  const mutationId = sanitizeId(body.mutationId, 160);
  const requestedStatus = sanitizeId(body.status, 20);
  if (!track) {
    throw new Error('favorite_track_not_catalogued');
  }
  if (!mutationId) {
    throw new Error('favorite_mutation_id_required');
  }
  if (!['active', 'inactive', 'deleted'].includes(requestedStatus)) {
    throw new Error('favorite_status_invalid');
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const { row, state } = await getOrCreateFavoriteState(playerId);
    if (state.mutationIds.includes(mutationId)) {
      return { ok: true, duplicate: true, shadow: CFG.favoriteRewardsShadow, state: publicFavoriteState(state), rewards: [] };
    }
    const at = now();
    const old = state.items[uid] || null;
    if (old?.status === requestedStatus) {
      const loyalty = await getLoyaltyStatus(playerId);
      return { ok: true, duplicate: true, unchanged: true, shadow: CFG.favoriteRewardsShadow, state: publicFavoriteState(state), loyalty: loyalty.loyalty, loyaltyRewards: loyalty.loyaltyRewards, rewards: [] };
    }
    const item = normalizeFavoriteItem(uid, {
      ...old,
      uid,
      album: track.album,
      status: requestedStatus,
      addedAt: old?.addedAt || at,
      updatedAt: at,
      inactiveAt: requestedStatus === 'inactive' ? at : 0,
      deletedAt: requestedStatus === 'deleted' ? at : 0,
      rewardEligible: requestedStatus === 'active' ? true : old?.rewardEligible === true,
      mutationId
    });
    const next = normalizeFavoriteState({ ...state, revision: state.revision + 1, items: { ...state.items, [uid]: item }, mutationIds: [...state.mutationIds, mutationId], updatedAt: at }, playerId);
    if (!(await kvCompareAndPut({ row, type: 'favoriteState', owner: playerId, data: next }))) {
      continue;
    }
    const progress = normalizeAchievementProgress(payload(await kvGet(achievementProgressKey(playerId))), playerId);
    const [rewards, loyalty] = await Promise.all([reconcileAchievementRewards(playerId, progress), applyLoyaltyActivity(playerId, { activityId: `loyalty:favorite:${mutationId}`, kind: 'favorite', deviceId: body.deviceId })]);
    return {
      ok: true,
      duplicate: false,
      shadow: CFG.favoriteRewardsShadow,
      rewardsEnabled: !CFG.favoriteRewardsShadow,
      mutationId,
      item,
      state: publicFavoriteState(next),
      rewards: rewards.grants,
      loyaltyRewards: loyalty.loyaltyRewards,
      loyalty: loyalty.loyalty,
      wallet: loyalty.wallet ? publicShardWallet(loyalty.wallet) : rewards.wallet ? publicShardWallet(rewards.wallet) : null
    };
  }
  throw new Error('favorite_state_conflict');
}
async function actionFavoriteStateReconcile(event, body) {
  const { playerId } = await requirePlayer(event, body);
  await enforceRateLimit({ scope: 'favorite_reconcile', actor: playerId, limit: 20, windowMs: 60 * 60 * 1000 });
  for (let attempt = 0; attempt < 10; attempt++) {
    const { row, state } = await getOrCreateFavoriteState(playerId);
    if (state.revision > 0 || Object.keys(state.items).length > 0) {
      return { ok: true, imported: false, reason: 'server_state_exists', shadow: CFG.favoriteRewardsShadow, state: publicFavoriteState(state) };
    }
    const input = Array.isArray(body.items) ? body.items.slice(0, LISTEN_TRACK_CATALOG.size) : [];
    const items = {};
    const at = now();
    input.forEach(raw => {
      const uid = sanitizeId(raw?.uid, 160);
      const track = LISTEN_TRACK_CATALOG.get(uid);
      if (!track) return;
      const status = ['active', 'inactive', 'deleted'].includes(safe(raw?.status)) ? safe(raw.status) : raw?.deletedAt ? 'deleted' : raw?.inactiveAt ? 'inactive' : 'active';
      const item = normalizeFavoriteItem(uid, { uid, album: track.album, status, addedAt: Math.max(0, num(raw?.addedAt)) || at, updatedAt: at, inactiveAt: status === 'inactive' ? at : 0, deletedAt: status === 'deleted' ? at : 0, rewardEligible: false, mutationId: '' });
      if (item) items[uid] = item;
    });
    const next = normalizeFavoriteState({ ...state, revision: Object.keys(items).length ? 1 : 0, items, bootstrapImportedAt: Object.keys(items).length ? at : 0, updatedAt: at }, playerId);
    if (!(await kvCompareAndPut({ row, type: 'favoriteState', owner: playerId, data: next }))) {
      continue;
    }
    return { ok: true, imported: Object.keys(items).length > 0, reason: Object.keys(items).length ? 'legacy_local_bootstrap' : 'empty_local_state', shadow: CFG.favoriteRewardsShadow, state: publicFavoriteState(next) };
  }
  throw new Error('favorite_reconcile_conflict');
}
const LOYALTY_VERSION = 2;
const LOYALTY_WINDOW_MS = 24 * 60 * 60 * 1000;
const LOYALTY_REMINDER_BEFORE_MS = 60 * 60 * 1000;
const LOYALTY_VACATION_ALLOWANCE_MS = 30 * 24 * 60 * 60 * 1000;
const LOYALTY_VACATION_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;
const LOYALTY_VACATION_WARNING_MS = 24 * 60 * 60 * 1000;
const LOYALTY_DUE_BUCKET_MS = 5 * 60 * 1000;
const LOYALTY_ACTIVITY_HISTORY_LIMIT = 500;
const LOYALTY_PENDING_REWARD_LIMIT = 32;
const LOYALTY_VACATION_HISTORY_LIMIT = 64;
const LOYALTY_DUE_RETRY_LIMIT = 12;
const LOYALTY_MILESTONES = Object.freeze({ 1: 10, 2: 20, 3: 30, 7: 100, 14: 200, 30: 500, 100: 1000, 365: 10000 });
function loyaltyStateKey(playerId) {
  return `loyaltyState:${sanitizeId(playerId, 96)}`;
}
function loyaltyDayKey(timestamp = now()) {
  return new Date(num(timestamp) || now()).toISOString().slice(0, 10);
}
function loyaltyWindowIndex(cycleStartedAt, at = now()) {
  const startedAt = Math.max(0, num(cycleStartedAt));
  if (!startedAt || at < startedAt) return 0;
  return Math.max(0, Math.floor((at - startedAt) / LOYALTY_WINDOW_MS));
}
function loyaltyWindowAnchor(state) {
  // Сутки «Преданности» отсчитываются от последнего начисления дня, а не от старта цикла:
  // так один и тот же календарный день нельзя засчитать дважды (день N и день N+1).
  return state.lastAdvancedAt > 0 ? state.lastAdvancedAt : state.cycleStartedAt;
}
function loyaltyWindowSnapshot(stateRaw, at = now()) {
  const state = normalizeLoyaltyState(stateRaw, stateRaw?.playerId);
  const anchorAt = loyaltyWindowAnchor(state);
  const currentDays = state.currentDays;
  if (!anchorAt || currentDays <= 0) {
    return { currentWindowIndex: 0, qualifiedWindowIndex: -1, activityAccounted: false, expired: false, dayChangeAt: 0, nextBoundaryAt: 0, deadlineAt: 0 };
  }
  const effectiveAt = state.vacation.active ? Math.min(at, state.vacation.startedAt || at) : at;
  const currentWindowIndex = loyaltyWindowIndex(anchorAt, effectiveAt);
  const qualifiedWindowIndex = 0;
  const activityAccounted = currentWindowIndex <= qualifiedWindowIndex;
  const nextBoundaryAt = anchorAt + LOYALTY_WINDOW_MS;
  const deadlineAt = anchorAt + 2 * LOYALTY_WINDOW_MS;
  return { currentWindowIndex, qualifiedWindowIndex, activityAccounted, expired: currentWindowIndex > 1, dayChangeAt: nextBoundaryAt, nextBoundaryAt, deadlineAt };
}
function loyaltyDailyAmount(day) {
  const value = Math.max(0, Math.floor(num(day)));
  if (value >= 366) return 100;
  if (value >= 101) return 50;
  if (value >= 31) return 30;
  if (value >= 15) return 20;
  if (value >= 8) return 10;
  if (value >= 4) return 5;
  return 0;
}
function normalizeLoyaltyReward(raw = {}) {
  const operationId = sanitizeId(raw.operationId, 180);
  const kind = ['daily', 'milestone'].includes(safe(raw.kind)) ? safe(raw.kind) : '';
  if (!operationId || !kind) return null;
  return { operationId, kind, day: Math.max(1, Math.floor(num(raw.day, 1))), amount: Math.max(0, Math.floor(num(raw.amount))), createdAt: Math.max(0, num(raw.createdAt)) };
}
function normalizeLoyaltyVacationUsage(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map(item => ({ startedAt: Math.max(0, Math.floor(num(item?.startedAt))), endedAt: Math.max(0, Math.floor(num(item?.endedAt))) }))
    .filter(item => item.startedAt > 0 && item.endedAt > item.startedAt)
    .sort((left, right) => left.startedAt - right.startedAt)
    .slice(-LOYALTY_VACATION_HISTORY_LIMIT);
}
function normalizeLoyaltyVacation(raw = {}) {
  return { active: raw.active === true, startedAt: Math.max(0, Math.floor(num(raw.startedAt))), endsAt: Math.max(0, Math.floor(num(raw.endsAt))), resumeDeadlineAt: Math.max(0, Math.floor(num(raw.resumeDeadlineAt))), usage: normalizeLoyaltyVacationUsage(raw.usage) };
}
function loyaltyVacationUsedMs(vacationRaw, at = now()) {
  const vacation = normalizeLoyaltyVacation(vacationRaw);
  const cutoff = at - LOYALTY_VACATION_WINDOW_MS;
  let used = vacation.usage.reduce((sum, item) => {
    const from = Math.max(cutoff, item.startedAt);
    const to = Math.min(at, item.endedAt);
    return sum + Math.max(0, to - from);
  }, 0);
  if (vacation.active && vacation.startedAt > 0) {
    used += Math.max(0, Math.min(at, vacation.endsAt || at) - Math.max(cutoff, vacation.startedAt));
  }
  return Math.min(LOYALTY_VACATION_ALLOWANCE_MS, Math.max(0, Math.floor(used)));
}
function loyaltyVacationRemainingMs(vacation, at = now()) {
  return Math.max(0, LOYALTY_VACATION_ALLOWANCE_MS - loyaltyVacationUsedMs(vacation, at));
}
function loyaltyDueBucket(timestamp) {
  return String(Math.ceil(Math.max(0, num(timestamp)) / LOYALTY_DUE_BUCKET_MS)).padStart(13, '0');
}
function loyaltyDueKey({ targetAt, playerId, kind, revision }) {
  return ['loyaltyDue', loyaltyDueBucket(targetAt), sanitizeId(playerId, 96), sanitizeId(kind, 40), Math.max(0, Math.floor(num(revision)))].join(':');
}
function normalizeLoyaltyDue(raw = {}) {
  return { playerId: sanitizeId(raw.playerId, 96), kind: sanitizeId(raw.kind, 40), targetAt: Math.max(0, Math.floor(num(raw.targetAt))), revision: Math.max(0, Math.floor(num(raw.revision))), attempts: Math.max(0, Math.floor(num(raw.attempts))), createdAt: Math.max(0, num(raw.createdAt)) };
}
function materializeLoyaltyVacation(stateRaw, at = now()) {
  const state = normalizeLoyaltyState(stateRaw, stateRaw?.playerId);
  const vacation = state.vacation;
  if (!vacation.active || !vacation.startedAt || !vacation.endsAt || vacation.endsAt > at) {
    return { changed: false, state };
  }
  const frozenMs = Math.max(0, vacation.endsAt - vacation.startedAt);
  const usage = normalizeLoyaltyVacationUsage([...vacation.usage, { startedAt: vacation.startedAt, endedAt: vacation.endsAt }]);
  return {
    changed: true,
    state: normalizeLoyaltyState(
      {
        ...state,
        cycleStartedAt: state.cycleStartedAt > 0 ? state.cycleStartedAt + frozenMs : 0,
        firstQualifiedAt: state.firstQualifiedAt > 0 ? state.firstQualifiedAt + frozenMs : 0,
        lastAdvancedAt: state.lastAdvancedAt > 0 ? state.lastAdvancedAt + frozenMs : 0,
        deadlineAt: state.deadlineAt > 0 ? state.deadlineAt + frozenMs : 0,
        vacation: { active: false, startedAt: 0, endsAt: 0, resumeDeadlineAt: state.deadlineAt > 0 ? state.deadlineAt + frozenMs : 0, usage },
        updatedAt: at
      },
      state.playerId
    )
  };
}
async function writeLoyaltyDueEntry(state, kind, targetAt) {
  if (!state.reminderEnabled || !state.playerId || !targetAt) {
    return false;
  }
  const due = normalizeLoyaltyDue({ playerId: state.playerId, kind, targetAt, revision: state.scheduleRevision, attempts: 0, createdAt: now() });
  await kvPut({ pk: loyaltyDueKey(due), type: 'loyaltyDue', owner: state.playerId, expiresAt: targetAt + 7 * 24 * 60 * 60 * 1000, data: due });
  return true;
}
async function syncLoyaltyDueIndex(stateRaw) {
  const state = normalizeLoyaltyState(stateRaw, stateRaw?.playerId);
  if (!state.reminderEnabled || !state.currentDays) {
    return { scheduled: 0, revision: state.scheduleRevision };
  }
  const targets = state.vacation.active
    ? [
        { kind: 'LOYALTY_VACATION_ENDING', targetAt: Math.max(now(), state.vacation.endsAt - LOYALTY_VACATION_WARNING_MS) },
        { kind: 'LOYALTY_VACATION_ENDED', targetAt: state.vacation.endsAt }
      ]
    : [{ kind: 'LOYALTY_REMINDER', targetAt: Math.max(now(), loyaltyWindowSnapshot(state).deadlineAt - LOYALTY_REMINDER_BEFORE_MS) }];
  let scheduled = 0;
  for (const target of targets) {
    if (target.targetAt <= 0) continue;
    await writeLoyaltyDueEntry(state, target.kind, target.targetAt);
    scheduled++;
  }
  return { scheduled, revision: state.scheduleRevision };
}
function normalizeLoyaltyState(raw = {}, playerId = '') {
  const trustFlags = [
    ...new Map(
      (Array.isArray(raw.trustFlags) ? raw.trustFlags : [])
        .map(flag => {
          const code = sanitizeId(flag?.code, 80);
          return code ? [code, { code, severity: sanitizeId(flag?.severity || 'low', 20), firstSeenAt: Math.max(0, num(flag?.firstSeenAt)), lastSeenAt: Math.max(0, num(flag?.lastSeenAt)), count: Math.max(1, Math.floor(num(flag?.count, 1))) }] : null;
        })
        .filter(Boolean)
    ).values()
  ].slice(-20);
  const pendingRewards = (Array.isArray(raw.pendingRewards) ? raw.pendingRewards : []).map(normalizeLoyaltyReward).filter(Boolean).slice(-LOYALTY_PENDING_REWARD_LIMIT);
  return {
    version: LOYALTY_VERSION,
    playerId: sanitizeId(playerId || raw.playerId, 96),
    cycleId: sanitizeId(raw.cycleId, 120),
    currentDays: Math.max(0, Math.floor(num(raw.currentDays))),
    longestDays: Math.max(0, Math.floor(num(raw.longestDays))),
    firstQualifiedAt: Math.max(0, num(raw.firstQualifiedAt)),
    lastQualifiedAt: Math.max(0, num(raw.lastQualifiedAt)),
    lastAdvancedAt: Math.max(0, num(raw.lastAdvancedAt, raw.lastQualifiedAt)),
    lastDayKey: /^\d{4}-\d{2}-\d{2}$/.test(safe(raw.lastDayKey)) ? safe(raw.lastDayKey) : '',
    deadlineAt: Math.max(0, num(raw.deadlineAt)),
    cycleStartedAt: Math.max(0, num(raw.cycleStartedAt)),
    reminderEnabled: raw.reminderEnabled === true,
    scheduleRevision: Math.max(0, Math.floor(num(raw.scheduleRevision))),
    vacation: normalizeLoyaltyVacation(raw.vacation),
    activityIds: [...new Set((Array.isArray(raw.activityIds) ? raw.activityIds : []).map(value => sanitizeId(value, 180)).filter(Boolean))].slice(-LOYALTY_ACTIVITY_HISTORY_LIMIT),
    deviceIds: [...new Set((Array.isArray(raw.deviceIds) ? raw.deviceIds : []).map(value => sanitizeId(value, 120)).filter(Boolean))].slice(-20),
    pendingRewards,
    trustFlags,
    updatedAt: Math.max(0, num(raw.updatedAt))
  };
}
function nextLoyaltyMilestone(day) {
  const target = Object.keys(LOYALTY_MILESTONES)
    .map(Number)
    .sort((left, right) => left - right)
    .find(value => value > day);
  return target ? { day: target, amount: LOYALTY_MILESTONES[target] } : null;
}
function publicLoyaltyState(raw = {}) {
  const state = normalizeLoyaltyState(raw, raw?.playerId);
  const at = now();
  const nextMilestone = nextLoyaltyMilestone(state.currentDays);
  const windowState = loyaltyWindowSnapshot(state, at);
  const loyaltyAnchorAt = loyaltyWindowAnchor(state);
  const nextMilestoneAt = nextMilestone && loyaltyAnchorAt ? loyaltyAnchorAt + Math.max(1, nextMilestone.day - state.currentDays) * LOYALTY_WINDOW_MS : 0;
  const currentDayRewardAmount = loyaltyDailyAmount(state.currentDays) + Math.max(0, Math.floor(num(LOYALTY_MILESTONES[state.currentDays])));
  const vacationUsedMs = loyaltyVacationUsedMs(state.vacation, at);
  const vacationRemainingMs = Math.max(0, LOYALTY_VACATION_ALLOWANCE_MS - vacationUsedMs);
  return {
    version: state.version,
    available: true,
    source: 'server_confirmed',
    cycleId: state.cycleId,
    currentDays: state.currentDays,
    longestDays: state.longestDays,
    cycleStartedAt: state.cycleStartedAt,
    lastQualifiedAt: state.lastQualifiedAt,
    lastAdvancedAt: state.lastAdvancedAt,
    activityAccounted: windowState.activityAccounted,
    currentWindowIndex: windowState.currentWindowIndex,
    dayChangeAt: windowState.dayChangeAt,
    nextBoundaryAt: windowState.nextBoundaryAt,
    deadlineAt: windowState.deadlineAt,
    currentDayRewardAmount,
    nextDailyAmount: loyaltyDailyAmount(state.currentDays + 1),
    nextMilestone,
    nextMilestoneAt,
    daysToNextMilestone: nextMilestone ? Math.max(0, nextMilestone.day - state.currentDays) : 0,
    reminderEnabled: state.reminderEnabled,
    vacation: { active: state.vacation.active, startedAt: state.vacation.startedAt, endsAt: state.vacation.endsAt, resumeDeadlineAt: state.vacation.resumeDeadlineAt, allowanceMs: LOYALTY_VACATION_ALLOWANCE_MS, usedMs: vacationUsedMs, remainingMs: vacationRemainingMs },
    trust: { status: state.trustFlags.length ? 'review' : 'ok', flags: state.trustFlags },
    updatedAt: state.updatedAt
  };
}
function loyaltyRewardsForDay(playerId, cycleId, day, at) {
  const rewards = [];
  const dailyAmount = loyaltyDailyAmount(day);
  const milestoneAmount = Math.max(0, Math.floor(num(LOYALTY_MILESTONES[day])));
  if (dailyAmount > 0) {
    rewards.push({ operationId: ['grant', 'loyalty', 'daily', cycleId, day, sanitizeId(playerId, 96)].join(':'), kind: 'daily', day, amount: dailyAmount, createdAt: at });
  }
  if (milestoneAmount > 0) {
    rewards.push({ operationId: ['grant', 'loyalty', 'milestone', cycleId, day, sanitizeId(playerId, 96)].join(':'), kind: 'milestone', day, amount: milestoneAmount, createdAt: at });
  }
  return rewards;
}
async function getOrCreateLoyaltyState(playerId) {
  const key = loyaltyStateKey(playerId);
  let row = await kvGet(key);
  if (!row) {
    try {
      await kvInsert({ pk: key, type: 'loyaltyState', owner: playerId, data: normalizeLoyaltyState({}, playerId) });
    } catch {}
    row = await kvGet(key);
  }
  if (!row) throw new Error('loyalty_state_create_failed');
  return { row, state: normalizeLoyaltyState(payload(row), playerId) };
}
async function settleLoyaltyPendingRewards(playerId) {
  const grants = [];
  let latestWallet = null;
  for (let safety = 0; safety < LOYALTY_PENDING_REWARD_LIMIT; safety++) {
    const { row, state } = await getOrCreateLoyaltyState(playerId);
    const reward = state.pendingRewards[0];
    if (!reward) {
      return { state, grants, wallet: latestWallet };
    }
    const grant = await applyLoyaltyShardGrant({ playerId, reward });
    latestWallet = grant.wallet;
    if (!grant.duplicate) {
      grants.push({ operationId: reward.operationId, kind: reward.kind, day: reward.day, amount: reward.amount });
    }
    const next = normalizeLoyaltyState({ ...state, pendingRewards: state.pendingRewards.filter(item => item.operationId !== reward.operationId), updatedAt: now() }, playerId);
    if (!(await kvCompareAndPut({ row, type: 'loyaltyState', owner: playerId, data: next }))) {
      continue;
    }
  }
  throw new Error('loyalty_reward_settlement_conflict');
}
async function applyLoyaltyActivity(playerId, { activityId, kind, deviceId = '' } = {}) {
  const cleanActivityId = sanitizeId(activityId, 180);
  const cleanKind = sanitizeId(kind, 40);
  const cleanDeviceId = sanitizeId(deviceId, 120);
  if (!cleanActivityId || !cleanKind) {
    throw new Error('loyalty_activity_invalid');
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const { row, state: storedState } = await getOrCreateLoyaltyState(playerId);
    const at = now();
    const materialized = materializeLoyaltyVacation(storedState, at);
    const state = materialized.state;
    if (state.activityIds.includes(cleanActivityId)) {
      const settled = await settleLoyaltyPendingRewards(playerId);
      return { duplicate: true, advanced: false, loyalty: publicLoyaltyState(settled.state), loyaltyRewards: settled.grants, wallet: settled.wallet };
    }
    if (state.vacation.active) {
      if (materialized.changed) {
        await kvCompareAndPut({ row, type: 'loyaltyState', owner: playerId, data: state }).catch(() => false);
      }
      await syncLoyaltyDueIndex(state).catch(() => null);
      return { duplicate: false, paused: true, advanced: false, loyalty: publicLoyaltyState(state), loyaltyRewards: [], wallet: null };
    }
    const windowState = loyaltyWindowSnapshot(state, at);
    let currentDays = state.currentDays;
    let cycleId = state.cycleId;
    let cycleStartedAt = state.cycleStartedAt;
    let firstQualifiedAt = state.firstQualifiedAt;
    let lastAdvancedAt = state.lastAdvancedAt;
    let advanced = false;
    let reset = false;
    if (!cycleId || !cycleStartedAt || currentDays <= 0) {
      cycleId = rid('loyalty');
      cycleStartedAt = at;
      firstQualifiedAt = at;
      lastAdvancedAt = at;
      currentDays = 1;
      advanced = true;
      reset = true;
    } else if (windowState.expired) {
      cycleId = rid('loyalty');
      cycleStartedAt = at;
      firstQualifiedAt = at;
      lastAdvancedAt = at;
      currentDays = 1;
      advanced = true;
      reset = true;
    } else if (windowState.activityAccounted) {
      const settled = await settleLoyaltyPendingRewards(playerId);
      return { duplicate: false, accounted: true, paused: false, advanced: false, reset: false, loyalty: publicLoyaltyState(settled.state), loyaltyRewards: settled.grants, wallet: settled.wallet };
    } else if (windowState.currentWindowIndex === 1) {
      currentDays++;
      lastAdvancedAt = at;
      advanced = true;
    }
    const deviceIds = [...new Set([...state.deviceIds, cleanDeviceId].filter(Boolean))].slice(-20);
    const trustFlags = [...state.trustFlags];
    if (deviceIds.length > 10 && !trustFlags.some(flag => flag.code === 'loyalty_device_churn')) {
      trustFlags.push({ code: 'loyalty_device_churn', severity: 'low', firstSeenAt: at, lastSeenAt: at, count: 1 });
    }
    const pendingRewards = advanced ? [...state.pendingRewards, ...loyaltyRewardsForDay(playerId, cycleId, currentDays, at)] : state.pendingRewards;
    const fixedDeadlineAt = lastAdvancedAt + 2 * LOYALTY_WINDOW_MS;
    const next = normalizeLoyaltyState(
      {
        ...state,
        cycleId,
        currentDays,
        longestDays: Math.max(state.longestDays, currentDays),
        firstQualifiedAt,
        lastQualifiedAt: at,
        lastAdvancedAt,
        lastDayKey: loyaltyDayKey(at),
        deadlineAt: fixedDeadlineAt,
        cycleStartedAt,
        scheduleRevision: state.scheduleRevision + (advanced ? 1 : 0),
        activityIds: [...state.activityIds, cleanActivityId],
        deviceIds,
        pendingRewards,
        trustFlags,
        updatedAt: at
      },
      playerId
    );
    if (!(await kvCompareAndPut({ row, type: 'loyaltyState', owner: playerId, data: next }))) {
      continue;
    }
    await syncLoyaltyDueIndex(next).catch(() => null);
    const settled = await settleLoyaltyPendingRewards(playerId);
    return { duplicate: false, accounted: true, paused: false, advanced, reset, loyalty: publicLoyaltyState(settled.state), loyaltyRewards: settled.grants, wallet: settled.wallet };
  }
  throw new Error('loyalty_state_conflict');
}
async function materializeStoredLoyaltyState(playerId) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const { row, state } = await getOrCreateLoyaltyState(playerId);
    const materialized = materializeLoyaltyVacation(state);
    if (!materialized.changed) {
      return materialized.state;
    }
    if (await kvCompareAndPut({ row, type: 'loyaltyState', owner: playerId, data: materialized.state })) {
      await syncLoyaltyDueIndex(materialized.state).catch(() => null);
      return materialized.state;
    }
  }
  throw new Error('loyalty_materialize_conflict');
}
async function getLoyaltyStatus(playerId) {
  await materializeStoredLoyaltyState(playerId);
  const settled = await settleLoyaltyPendingRewards(playerId);
  return { loyalty: publicLoyaltyState(settled.state), loyaltyRewards: settled.grants, wallet: settled.wallet };
}
async function actionLoyaltyPreferenceSet(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const enabled = body.reminderEnabled === true;
  for (let attempt = 0; attempt < 10; attempt++) {
    const { row, state: stored } = await getOrCreateLoyaltyState(playerId);
    const state = materializeLoyaltyVacation(stored).state;
    const next = normalizeLoyaltyState({ ...state, reminderEnabled: enabled, scheduleRevision: state.scheduleRevision + 1, updatedAt: now() }, playerId);
    if (!(await kvCompareAndPut({ row, type: 'loyaltyState', owner: playerId, data: next }))) {
      continue;
    }
    if (enabled) {
      await syncLoyaltyDueIndex(next).catch(() => null);
    }
    return { ok: true, loyalty: publicLoyaltyState(next) };
  }
  throw new Error('loyalty_preference_conflict');
}
async function actionLoyaltyVacationSet(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const enabled = body.enabled === true;
  await enforceRateLimit({ scope: 'loyalty_vacation', actor: playerId, limit: 20, windowMs: 24 * 60 * 60 * 1000 });
  for (let attempt = 0; attempt < 10; attempt++) {
    const { row, state: stored } = await getOrCreateLoyaltyState(playerId);
    const at = now();
    const state = materializeLoyaltyVacation(stored, at).state;
    if (enabled === state.vacation.active) {
      await syncLoyaltyDueIndex(state).catch(() => null);
      return { ok: true, duplicate: true, loyalty: publicLoyaltyState(state) };
    }
    if (enabled && state.currentDays <= 0) {
      const error = new Error('loyalty_vacation_requires_active_streak');
      error.httpStatus = 409;
      throw error;
    }
    const remainingMs = loyaltyVacationRemainingMs(state.vacation, at);
    if (enabled && remainingMs <= 0) {
      const error = new Error('loyalty_vacation_allowance_exhausted');
      error.httpStatus = 409;
      throw error;
    }
    let vacation;
    let cycleStartedAt = state.cycleStartedAt;
    let firstQualifiedAt = state.firstQualifiedAt;
    let lastAdvancedAt = state.lastAdvancedAt;
    let deadlineAt = state.deadlineAt;
    if (enabled) {
      vacation = { ...state.vacation, active: true, startedAt: at, endsAt: at + remainingMs, resumeDeadlineAt: 0 };
    } else {
      const frozenMs = Math.max(0, at - state.vacation.startedAt);
      const usage = normalizeLoyaltyVacationUsage([...state.vacation.usage, { startedAt: state.vacation.startedAt, endedAt: at }]);
      if (cycleStartedAt > 0) {
        cycleStartedAt += frozenMs;
      }
      if (firstQualifiedAt > 0) {
        firstQualifiedAt += frozenMs;
      }
      if (lastAdvancedAt > 0) {
        lastAdvancedAt += frozenMs;
      }
      if (deadlineAt > 0) {
        deadlineAt += frozenMs;
      }
      vacation = { active: false, startedAt: 0, endsAt: 0, resumeDeadlineAt: deadlineAt, usage };
    }
    const next = normalizeLoyaltyState({ ...state, cycleStartedAt, firstQualifiedAt, lastAdvancedAt, deadlineAt, vacation, scheduleRevision: state.scheduleRevision + 1, updatedAt: at }, playerId);
    if (!(await kvCompareAndPut({ row, type: 'loyaltyState', owner: playerId, data: next }))) {
      continue;
    }
    await syncLoyaltyDueIndex(next).catch(() => null);
    return { ok: true, duplicate: false, loyalty: publicLoyaltyState(next) };
  }
  throw new Error('loyalty_vacation_conflict');
}
const LISTEN_RECEIPT_VERSION = 1;
const LISTEN_VALID_MIN_SEC = 25;
const LISTEN_SHORT_COMPLETION_MS = LISTEN_VALID_MIN_SEC * 1000;
const LOGICAL_START_TOLERANCE_MS = 6000;
const LISTEN_SESSION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const LISTEN_RECEIPT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const LISTEN_ACTIVE_RETENTION_MS = CFG.listenSessionMaxMs + CFG.listenBackgroundMaxGapMs + 60 * 60 * 1000;
const LISTEN_PROGRESS_RECEIPT_LIMIT = 500;
const LISTEN_TIME_SESSION_LIMIT = 64;
const LISTEN_CREDIT_SEGMENT_LIMIT = 64;
function listenActiveKey(playerId, deviceId) {
  const device = sanitizeId(deviceId, 120);
  if (!device) throw new Error('listen_device_required');
  return `listenActive:${sanitizeId(playerId, 96)}:${device}`;
}
function listenSessionKey(playerId, sessionId) {
  return ['listen', sanitizeId(playerId, 96), sanitizeId(sessionId, 120)].join(':');
}
async function resolveListenSessionRow(playerId, sessionId, deviceId, initialRows = null) {
  const cleanDeviceId = sanitizeId(deviceId, 120);
  if (!cleanDeviceId) throw new Error('listen_device_required');
  const activeKey = listenActiveKey(playerId, cleanDeviceId);
  const activeRow = initialRows?.has(activeKey) ? initialRows.get(activeKey) : await kvGet(activeKey);
  const active = normalizeListenSession(payload(activeRow));
  if (activeRow && active.playerId === playerId && active.sessionId === sessionId && active.deviceId === cleanDeviceId) {
    return { row: activeRow, key: activeKey, session: active, active: true };
  }
  const historyKey = listenSessionKey(playerId, sessionId);
  const historyRow = await kvGet(historyKey);
  const history = normalizeListenSession(payload(historyRow));
  if (historyRow && history.playerId === playerId && history.sessionId === sessionId && history.deviceId !== cleanDeviceId) {
    throw new Error('listen_device_identity_mismatch');
  }
  return { row: historyRow, key: historyKey, session: history, active: false };
}
function listenReceiptKey(playerId, receiptId) {
  return ['listenReceipt', sanitizeId(playerId, 96), sanitizeId(receiptId, 120)].join(':');
}
function achievementProgressKey(playerId) {
  return `achievementProgress:${sanitizeId(playerId, 96)}`;
}
function listenTrackFromCatalog(trackUid) {
  const uid = sanitizeId(trackUid, 160);
  const track = LISTEN_TRACK_CATALOG.get(uid);
  if (!track) {
    const error = new Error('listen_track_not_catalogued');
    error.httpStatus = 409;
    throw error;
  }
  return track;
}

function playbackTrackFromCatalog(trackUid) {
  const uid = sanitizeId(trackUid, 160);
  if (!uid) throw new Error('playback_track_required');
  return LISTEN_TRACK_CATALOG.get(uid) || Object.freeze({
    uid,
    album: '',
    duration: 7200,
    trackVersion: `catalog_pending_${hash(uid).slice(0, 32)}`,
    catalogued: false
  });
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}
function normalizeListenQuality(value) {
  const quality = safe(value).toLowerCase();
  return ['hi', 'lo'].includes(quality) ? quality : '';
}
function listenContextVersion(body = {}, timezonePolicy = {}) {
  const timezone = Number(body.timezoneOffsetMin);
  const baseValid = !!normalizeListenQuality(body.quality) && Number.isFinite(timezone) && timezone >= -840 && timezone <= 840 && hasOwn(body, 'shuffle') && typeof body.shuffle === 'boolean' && hasOwn(body, 'favoritesOnly') && typeof body.favoritesOnly === 'boolean';
  if (!baseValid) return 0;
  return isValidIanaTimezone(timezonePolicy.zone) && num(timezonePolicy.revision) > 0 ? 2 : 1;
}
function normalizeTimezoneOffsetMin(value) {
  return Math.max(-840, Math.min(840, Math.round(num(value))));
}
function listenLocalParts(timestamp, timezoneOffsetMin = 0) {
  const localTimestamp = num(timestamp) - normalizeTimezoneOffsetMin(timezoneOffsetMin) * 60000;
  const date = new Date(localTimestamp);
  return { hour: date.getUTCHours(), minute: date.getUTCMinutes(), weekday: date.getUTCDay(), dayKey: date.toISOString().slice(0, 10) };
}
function listenZonedParts(timestamp, timezone) {
  const zone = isValidIanaTimezone(timezone) ? safe(timezone) : '';
  if (!zone) return null;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }).formatToParts(new Date(num(timestamp) || now()));
  const values = Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { hour: Math.max(0, Math.min(23, Math.floor(num(values.hour)))), minute: Math.max(0, Math.min(59, Math.floor(num(values.minute)))), weekday: weekdays[values.weekday] ?? 0, dayKey: `${values.year}-${values.month}-${values.day}`, timezone: zone };
}
function normalizeListenCreditSegments(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map(segment => ({
      fromAt: Math.max(0, Math.floor(num(segment?.fromAt))),
      toAt: Math.max(0, Math.floor(num(segment?.toAt))),
      creditMs: Math.max(0, Math.floor(num(segment?.creditMs))),
      fromObservedMs: Math.max(0, Math.floor(num(segment?.fromObservedMs))),
      toObservedMs: Math.max(0, Math.floor(num(segment?.toObservedMs))),
      fromPositionMs: Math.max(0, Math.floor(num(segment?.fromPositionMs))),
      toPositionMs: Math.max(0, Math.floor(num(segment?.toPositionMs)))
    }))
    .filter(segment => segment.fromAt > 0 && segment.toAt > segment.fromAt && segment.creditMs > 0 && segment.toObservedMs > segment.fromObservedMs && segment.toPositionMs > segment.fromPositionMs)
    .sort((left, right) => left.fromObservedMs - right.fromObservedMs)
    .slice(-LISTEN_CREDIT_SEGMENT_LIMIT);
}
function normalizeListenSession(raw = {}) {
  return {
    version: LISTEN_RECEIPT_VERSION,
    playerId: sanitizeId(raw.playerId, 96),
    sessionId: sanitizeId(raw.sessionId, 120),
    deviceId: sanitizeId(raw.deviceId, 120),
    logicalSessionId: sanitizeId(raw.logicalSessionId, 120),
    ownerEpoch: Math.max(0, Math.floor(num(raw.ownerEpoch))),
    fencingTokenHash: safe(raw.fencingTokenHash).slice(0, 64),
    trackUid: sanitizeId(raw.trackUid, 160),
    trackVersion: safe(raw.trackVersion).slice(0, 96),
    album: sanitizeId(raw.album, 120),
    duration: Math.max(0, Math.min(7200, num(raw.duration))),
    variant: sanitizeId(raw.variant || 'audio', 40),
    contextVersion: Math.max(0, Math.min(2, Math.floor(num(raw.contextVersion)))),
    quality: normalizeListenQuality(raw.quality),
    accountTimezone: isValidIanaTimezone(raw.accountTimezone) ? safe(raw.accountTimezone) : '',
    accountTimezoneRevision: Math.max(0, Math.floor(num(raw.accountTimezoneRevision))),
    timezoneOffsetMin: normalizeTimezoneOffsetMin(raw.timezoneOffsetMin),
    shuffle: raw.shuffle === true,
    favoritesOnly: raw.favoritesOnly === true,
    favoriteAtStart: raw.favoriteAtStart === true,
    favoriteRevisionAtStart: Math.max(0, Math.floor(num(raw.favoriteRevisionAtStart))),
    favoriteOrderIndexAtStart: Math.max(-1, Math.floor(num(raw.favoriteOrderIndexAtStart, -1))),
    favoriteOrderSizeAtStart: Math.max(0, Math.floor(num(raw.favoriteOrderSizeAtStart))),
    continuousObservedMs: Math.max(0, Math.floor(num(raw.continuousObservedMs))),
    continuityBroken: raw.continuityBroken === true,
    status: sanitizeId(raw.status || 'active', 30),
    startedAt: num(raw.startedAt),
    lastHeartbeatAt: num(raw.lastHeartbeatAt),
    completedAt: num(raw.completedAt),
    startedPosition: Math.max(0, num(raw.startedPosition)),
    lastPosition: Math.max(0, num(raw.lastPosition)),
    observedMs: Math.max(0, Math.floor(num(raw.observedMs))),
    creditSegments: normalizeListenCreditSegments(raw.creditSegments),
    acceptedHeartbeats: Math.max(0, Math.floor(num(raw.acceptedHeartbeats))),
    rejectedHeartbeats: Math.max(0, Math.floor(num(raw.rejectedHeartbeats))),
    lastRejectReason: sanitizeId(raw.lastRejectReason, 80),
    completionReason: sanitizeId(raw.completionReason, 40),
    receiptId: sanitizeId(raw.receiptId, 120),
    visibility: sanitizeId(raw.visibility, 20),
    platform: sanitizeId(raw.platform, 30),
    updatedAt: num(raw.updatedAt)
  };
}
const LOGICAL_LISTEN_VERSION = 1;
const LOGICAL_COVERAGE_LIMIT = 512;
const LOGICAL_SEGMENT_LIMIT = 128;
const LOGICAL_COVERAGE_REQUIRED_RATIO = 0.95;
const LOGICAL_COVERAGE_MAX_GAP_MS = 3000;
function logicalListenKey(playerId, logicalSessionId) {
  return ['logicalListen', sanitizeId(playerId, 96), sanitizeId(logicalSessionId, 120)].join(':');
}
function normalizeLogicalCoverageIntervals(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map(interval => ({
      intervalId: sanitizeId(interval?.intervalId, 120),
      sessionId: sanitizeId(interval?.sessionId, 120),
      deviceId: sanitizeId(interval?.deviceId, 120),
      ownerEpoch: Math.max(0, Math.floor(num(interval?.ownerEpoch))),
      fromPositionMs: Math.max(0, Math.floor(num(interval?.fromPositionMs))),
      toPositionMs: Math.max(0, Math.floor(num(interval?.toPositionMs))),
      creditMs: Math.max(0, Math.floor(num(interval?.creditMs))),
      fromAt: Math.max(0, Math.floor(num(interval?.fromAt))),
      toAt: Math.max(0, Math.floor(num(interval?.toAt)))
    }))
    .filter(interval => interval.intervalId && interval.sessionId && interval.deviceId && interval.ownerEpoch > 0 && interval.toPositionMs > interval.fromPositionMs && interval.creditMs > 0)
    .sort((left, right) => left.fromPositionMs - right.fromPositionMs || left.toPositionMs - right.toPositionMs)
    .slice(-LOGICAL_COVERAGE_LIMIT);
}
function mergeLogicalCoverageIntervals(intervals = []) {
  const rows = normalizeLogicalCoverageIntervals(intervals);
  const merged = [];
  rows.forEach(interval => {
    const last = merged[merged.length - 1];
    if (!last || interval.fromPositionMs > last.toPositionMs) {
      merged.push({ fromPositionMs: interval.fromPositionMs, toPositionMs: interval.toPositionMs });
      return;
    }
    last.toPositionMs = Math.max(last.toPositionMs, interval.toPositionMs);
  });
  return merged;
}
function logicalCoverageMetrics(intervals = [], durationMs = 0) {
  const merged = mergeLogicalCoverageIntervals(intervals);
  const coveredMs = merged.reduce((sum, interval) => sum + Math.max(0, interval.toPositionMs - interval.fromPositionMs), 0);
  let maxGapMs = 0;
  for (let index = 1; index < merged.length; index++) {
    maxGapMs = Math.max(maxGapMs, merged[index].fromPositionMs - merged[index - 1].toPositionMs);
  }
  const duration = Math.max(0, Math.floor(num(durationMs)));
  return { merged, coveredMs: Math.min(duration || coveredMs, coveredMs), coverageRatio: duration > 0 ? Math.min(1, coveredMs / duration) : 0, maxGapMs };
}
function normalizeLogicalListen(raw = {}, playerId = '') {
  const durationMs = Math.max(0, Math.floor(num(raw.durationMs)));
  const coverageIntervals = normalizeLogicalCoverageIntervals(raw.coverageIntervals);
  const coverage = logicalCoverageMetrics(coverageIntervals, durationMs);
  return {
    version: LOGICAL_LISTEN_VERSION,
    playerId: sanitizeId(playerId || raw.playerId, 96),
    logicalSessionId: sanitizeId(raw.logicalSessionId, 120),
    trackUid: sanitizeId(raw.trackUid, 160),
    trackVersion: safe(raw.trackVersion).slice(0, 96),
    album: sanitizeId(raw.album, 120),
    durationMs,
    status: sanitizeId(raw.status || 'active', 30),
    initialStartedPositionMs: Math.max(0, Math.floor(num(raw.initialStartedPositionMs))),
    finalPositionMs: Math.max(0, Math.floor(num(raw.finalPositionMs))),
    acceptedCreditMs: Math.max(0, Math.floor(num(raw.acceptedCreditMs))),
    coverageIntervals,
    coveredMs: coverage.coveredMs,
    coverageRatio: coverage.coverageRatio,
    maxGapMs: coverage.maxGapMs,
    intervalIds: [...new Set((Array.isArray(raw.intervalIds) ? raw.intervalIds : []).map(value => sanitizeId(value, 120)).filter(Boolean))].slice(-LOGICAL_COVERAGE_LIMIT),
    segmentIds: [...new Set((Array.isArray(raw.segmentIds) ? raw.segmentIds : []).map(value => sanitizeId(value, 120)).filter(Boolean))].slice(-LOGICAL_SEGMENT_LIMIT),
    deviceIds: [...new Set((Array.isArray(raw.deviceIds) ? raw.deviceIds : []).map(value => sanitizeId(value, 120)).filter(Boolean))].slice(-30),
    transferCount: Math.max(0, Math.floor(num(raw.transferCount))),
    invalidated: raw.invalidated === true,
    invalidReason: sanitizeId(raw.invalidReason, 80),
    reachedEndNaturally: raw.reachedEndNaturally === true,
    completionReason: sanitizeId(raw.completionReason, 40),
    contextVersion: Math.max(0, Math.min(2, Math.floor(num(raw.contextVersion)))),
    quality: normalizeListenQuality(raw.quality),
    accountTimezone: isValidIanaTimezone(raw.accountTimezone) ? safe(raw.accountTimezone) : '',
    accountTimezoneRevision: Math.max(0, Math.floor(num(raw.accountTimezoneRevision))),
    timezoneOffsetMin: normalizeTimezoneOffsetMin(raw.timezoneOffsetMin),
    shuffle: raw.shuffle === true,
    favoritesOnly: raw.favoritesOnly === true,
    favoriteAtStart: raw.favoriteAtStart === true,
    favoriteRevisionAtStart: Math.max(0, Math.floor(num(raw.favoriteRevisionAtStart))),
    favoriteOrderIndexAtStart: Math.max(-1, Math.floor(num(raw.favoriteOrderIndexAtStart, -1))),
    favoriteOrderSizeAtStart: Math.max(0, Math.floor(num(raw.favoriteOrderSizeAtStart))),
    startedAt: Math.max(0, num(raw.startedAt)),
    completedAt: Math.max(0, num(raw.completedAt)),
    fullReceiptId: sanitizeId(raw.fullReceiptId, 120),
    createdAt: Math.max(0, num(raw.createdAt)),
    updatedAt: Math.max(0, num(raw.updatedAt))
  };
}
function publicLogicalListen(raw = {}) {
  const logical = normalizeLogicalListen(raw, raw?.playerId);
  return {
    version: logical.version,
    logicalSessionId: logical.logicalSessionId,
    trackUid: logical.trackUid,
    trackVersion: logical.trackVersion,
    status: logical.status,
    durationMs: logical.durationMs,
    initialStartedPositionMs: logical.initialStartedPositionMs,
    finalPositionMs: logical.finalPositionMs,
    acceptedCreditMs: logical.acceptedCreditMs,
    coveredMs: logical.coveredMs,
    coverageRatio: logical.coverageRatio,
    maxGapMs: logical.maxGapMs,
    segments: logical.segmentIds.length,
    devices: logical.deviceIds.length,
    transferCount: logical.transferCount,
    invalidated: logical.invalidated,
    invalidReason: logical.invalidReason,
    reachedEndNaturally: logical.reachedEndNaturally,
    fullReceiptId: logical.fullReceiptId,
    completedAt: logical.completedAt,
    updatedAt: logical.updatedAt
  };
}
async function syncLogicalListenSession(sessionRaw) {
  const session = normalizeListenSession(sessionRaw);
  if (!session.playerId || !session.logicalSessionId || !session.trackUid || !session.trackVersion) return null;
  const track = listenTrackFromCatalog(session.trackUid);
  if (track.trackVersion !== session.trackVersion) throw new Error('logical_listen_track_version_mismatch');
  const key = logicalListenKey(session.playerId, session.logicalSessionId);
  for (let attempt = 0; attempt < 10; attempt++) {
    const row = await kvGet(key);
    const current = normalizeLogicalListen(payload(row), session.playerId);
    if (row && (current.trackUid !== session.trackUid || current.trackVersion !== session.trackVersion)) {
      throw new Error('logical_listen_track_mismatch');
    }
    if (row && current.status === 'completed') return current;
    const knownIntervals = new Set(current.intervalIds);
    const additions = session.creditSegments
      .map(segment => {
        const intervalId = `cov_${hash([session.playerId, session.logicalSessionId, session.sessionId, segment.fromObservedMs, segment.toObservedMs].join(':')).slice(0, 36)}`;
        return { intervalId, sessionId: session.sessionId, deviceId: session.deviceId, ownerEpoch: session.ownerEpoch, fromPositionMs: segment.fromPositionMs, toPositionMs: segment.toPositionMs, creditMs: segment.creditMs, fromAt: segment.fromAt, toAt: segment.toAt };
      })
      .filter(interval => !knownIntervals.has(interval.intervalId));
    const at = now();
    const ended = session.status === 'completed' && session.completionReason === 'ended';
    const terminal = session.status === 'completed' && session.completionReason !== 'ownership_transfer';
    const interrupted = terminal && !ended;
    const first = !row || !current.logicalSessionId;
    const invalidated = current.invalidated || interrupted || session.rejectedHeartbeats > 0 || session.continuityBroken === true;
    const next = normalizeLogicalListen(
      {
        ...current,
        playerId: session.playerId,
        logicalSessionId: session.logicalSessionId,
        trackUid: session.trackUid,
        trackVersion: session.trackVersion,
        album: session.album,
        durationMs: Math.floor(track.duration * 1000),
        status: terminal ? 'completed' : 'active',
        initialStartedPositionMs: first ? Math.floor(session.startedPosition * 1000) : current.initialStartedPositionMs,
        finalPositionMs: ended ? Math.floor(session.lastPosition * 1000) : Math.max(current.finalPositionMs, Math.floor(session.lastPosition * 1000)),
        acceptedCreditMs: current.acceptedCreditMs + additions.reduce((sum, interval) => sum + interval.creditMs, 0),
        coverageIntervals: [...current.coverageIntervals, ...additions],
        intervalIds: [...current.intervalIds, ...additions.map(interval => interval.intervalId)],
        segmentIds: [...current.segmentIds, session.sessionId],
        deviceIds: [...current.deviceIds, session.deviceId],
        transferCount: Math.max(current.transferCount, Math.max(0, current.deviceIds.includes(session.deviceId) ? current.transferCount : current.deviceIds.length)),
        invalidated,
        invalidReason: invalidated ? current.invalidReason || session.lastRejectReason || (interrupted ? session.completionReason : 'segment_continuity') : '',
        reachedEndNaturally: current.reachedEndNaturally || ended,
        completionReason: terminal ? session.completionReason : current.completionReason,
        contextVersion: first ? session.contextVersion : current.contextVersion,
        quality: first ? session.quality : current.quality,
        accountTimezone: first ? session.accountTimezone : current.accountTimezone,
        accountTimezoneRevision: first ? session.accountTimezoneRevision : current.accountTimezoneRevision,
        timezoneOffsetMin: first ? session.timezoneOffsetMin : current.timezoneOffsetMin,
        shuffle: first ? session.shuffle : current.shuffle,
        favoritesOnly: first ? session.favoritesOnly : current.favoritesOnly,
        favoriteAtStart: first ? session.favoriteAtStart : current.favoriteAtStart,
        favoriteRevisionAtStart: first ? session.favoriteRevisionAtStart : current.favoriteRevisionAtStart,
        favoriteOrderIndexAtStart: first ? session.favoriteOrderIndexAtStart : current.favoriteOrderIndexAtStart,
        favoriteOrderSizeAtStart: first ? session.favoriteOrderSizeAtStart : current.favoriteOrderSizeAtStart,
        startedAt: first ? session.startedAt : current.startedAt,
        completedAt: terminal ? session.completedAt : current.completedAt,
        createdAt: current.createdAt || session.startedAt || at,
        updatedAt: at
      },
      session.playerId
    );
    let changed = false;
    if (!row) {
      try {
        await kvInsert({ pk: key, type: 'logicalListen', owner: session.playerId, expiresAt: now() + LISTEN_SESSION_RETENTION_MS, data: next });
        changed = true;
      } catch {}
    } else {
      changed = await kvCompareAndPut({ row, type: 'logicalListen', owner: session.playerId, expiresAt: now() + LISTEN_SESSION_RETENTION_MS, data: next });
    }
    if (changed) return next;
  }
  throw new Error('logical_listen_sync_conflict');
}
function publicLogicalListenDiagnostics(raw = {}) {
  const logical = normalizeLogicalListen(raw, raw?.playerId);
  const coverage = logicalCoverageMetrics(logical.coverageIntervals, logical.durationMs);
  return { ...publicLogicalListen(logical), segmentIds: [...logical.segmentIds], deviceIds: [...logical.deviceIds], mergedCoverage: coverage.merged.map(interval => ({ ...interval })), coverageIntervals: logical.coverageIntervals.map(interval => ({ ...interval })) };
}
async function actionLogicalListenGet(event, body) {
  const auth = await requirePlayer(event, body);
  let logicalSessionId = sanitizeId(body.logicalSessionId, 120);
  if (!logicalSessionId) {
    const playback = normalizePlaybackState(payload(await kvGet(playbackStateKey(auth.playerId))), auth.playerId);
    logicalSessionId = playback.logicalSessionId;
  }
  if (!logicalSessionId) return { ok: true, available: false, logical: null };
  const row = await kvGet(logicalListenKey(auth.playerId, logicalSessionId));
  const logical = normalizeLogicalListen(payload(row), auth.playerId);
  if (!row || logical.playerId !== auth.playerId || logical.logicalSessionId !== logicalSessionId) return { ok: true, available: false, logical: null };
  return { ok: true, available: true, logical: publicLogicalListenDiagnostics(logical) };
}
async function finalizeLogicalListen(logicalRaw) {
  const logical = normalizeLogicalListen(logicalRaw, logicalRaw?.playerId);
  if (!logical.playerId || !logical.logicalSessionId || logical.status !== 'completed') return null;
  const receiptId = logical.fullReceiptId || `llr_${hash([logical.playerId, logical.logicalSessionId, logical.trackUid, logical.trackVersion].join(':')).slice(0, 36)}`;
  const receiptPk = listenReceiptKey(logical.playerId, receiptId);
  const progressPk = achievementProgressKey(logical.playerId);
  // Fresh point reads after applyVerifiedListenTimeProgress has finished.
  // Never reuse the pre-time-credit progress snapshot across that write.
  const initialRows = await kvGetBatch([receiptPk, progressPk]);
  const oldRow = initialRows.get(receiptPk) || null;
  const oldReceipt = payload(oldRow);
  if (oldReceipt.progressApplied === true) {
    const progress = normalizeAchievementProgress(payload(initialRows.get(progressPk)), logical.playerId);
    return { receipt: oldReceipt, progress, rewards: { enabled: true, grants: [], wallet: null }, duplicate: true };
  }
  const requiredCoverageMs = Math.floor(logical.durationMs * LOGICAL_COVERAGE_REQUIRED_RATIO);
  const valid = logical.acceptedCreditMs >= LISTEN_VALID_MIN_SEC * 1000;
  const full = logical.reachedEndNaturally && !logical.invalidated && logical.initialStartedPositionMs <= LOGICAL_START_TOLERANCE_MS && logical.finalPositionMs >= Math.max(0, logical.durationMs - 3000) && logical.coveredMs >= requiredCoverageMs && logical.acceptedCreditMs >= requiredCoverageMs && logical.maxGapMs <= LOGICAL_COVERAGE_MAX_GAP_MS;
  const receipt = {
    version: LISTEN_RECEIPT_VERSION,
    receiptId,
    receiptKind: 'logical_full',
    playerId: logical.playerId,
    logicalSessionId: logical.logicalSessionId,
    sessionId: logical.logicalSessionId,
    deviceId: logical.deviceIds[logical.deviceIds.length - 1] || '',
    trackUid: logical.trackUid,
    trackVersion: logical.trackVersion,
    album: logical.album,
    duration: logical.durationMs / 1000,
    startedPosition: logical.initialStartedPositionMs / 1000,
    finalPosition: logical.finalPositionMs / 1000,
    observedSec: Math.floor(logical.acceptedCreditMs / 1000),
    coveredMs: logical.coveredMs,
    coverageRatio: logical.coverageRatio,
    maxGapMs: logical.maxGapMs,
    valid,
    full,
    acceptedHeartbeats: logical.coverageIntervals.length,
    rejectedHeartbeats: logical.invalidated ? 1 : 0,
    completionReason: logical.completionReason || (logical.reachedEndNaturally ? 'ended' : 'unknown'),
    contextVersion: logical.contextVersion,
    quality: logical.quality,
    accountTimezone: logical.accountTimezone,
    accountTimezoneRevision: logical.accountTimezoneRevision,
    timezoneOffsetMin: logical.timezoneOffsetMin,
    shuffle: logical.shuffle,
    favoritesOnly: logical.favoritesOnly,
    favoriteAtStart: logical.favoriteAtStart,
    favoriteRevisionAtStart: logical.favoriteRevisionAtStart,
    favoriteOrderIndexAtStart: logical.favoriteOrderIndexAtStart,
    favoriteOrderSizeAtStart: logical.favoriteOrderSizeAtStart,
    continuousObservedMs: logical.invalidated ? 0 : logical.acceptedCreditMs,
    continuityBroken: logical.invalidated,
    startedAt: logical.startedAt,
    completedAt: logical.completedAt,
    segments: logical.segmentIds.length,
    devices: logical.deviceIds.length,
    transferCount: logical.transferCount,
    shadow: true,
    rewardGranted: false
  };
  if (!oldRow) {
    try {
      await kvInsert({ pk: receiptPk, type: 'listenReceipt', owner: logical.playerId, expiresAt: Math.max(now(), logical.completedAt) + LISTEN_RECEIPT_RETENTION_MS, data: { ...receipt, progressApplied: false } });
    } catch {}
  }
  const applied = await applyListenReceiptProgress(receipt, initialRows);
  const rewards = await reconcileAchievementRewards(logical.playerId, applied.progress);
  const completedReceipt = { ...receipt, progressApplied: true, rewardGranted: rewards.grants.length > 0, rewardAmount: rewards.grants.reduce((sum, grant) => sum + grant.amount, 0), rewardIds: rewards.grants.map(grant => grant.achievementId) };
  await kvPut({ pk: receiptPk, type: 'listenReceipt', owner: logical.playerId, expiresAt: Math.max(now(), logical.completedAt) + LISTEN_RECEIPT_RETENTION_MS, data: completedReceipt });
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await kvGet(logicalListenKey(logical.playerId, logical.logicalSessionId));
    if (!row) break;
    const current = normalizeLogicalListen(payload(row), logical.playerId);
    if (current.fullReceiptId === receiptId) break;
    const next = normalizeLogicalListen({ ...current, fullReceiptId: receiptId, updatedAt: now() }, logical.playerId);
    if (await kvCompareAndPut({ row, type: 'logicalListen', owner: logical.playerId, expiresAt: now() + LISTEN_SESSION_RETENTION_MS, data: next })) break;
  }
  return { receipt: completedReceipt, progress: applied.progress, rewards, duplicate: applied.duplicate };
}
function normalizeFavoriteOrderedByDevice(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return Object.fromEntries(
    Object.entries(source)
      .map(([deviceId, value]) => {
        const id = sanitizeId(deviceId, 120);
        if (!id) return null;
        return [
          id,
          {
            count: Math.max(0, Math.min(5, Math.floor(num(value?.count)))),
            revision: Math.max(0, Math.floor(num(value?.revision))),
            orderSize: Math.max(0, Math.floor(num(value?.orderSize))),
            lastOrderIndex: Math.max(-1, Math.floor(num(value?.lastOrderIndex, -1))),
            lastTrackUid: sanitizeId(value?.lastTrackUid, 160),
            updatedAt: Math.max(0, num(value?.updatedAt))
          }
        ];
      })
      .filter(Boolean)
      .sort((left, right) => num(left[1].updatedAt) - num(right[1].updatedAt))
      .slice(-30)
  );
}
function normalizeFavoriteShuffleByDevice(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return Object.fromEntries(
    Object.entries(source)
      .map(([deviceId, value]) => {
        const id = sanitizeId(deviceId, 120);
        if (!id) return null;
        return [id, { trackUids: [...new Set((Array.isArray(value?.trackUids) ? value.trackUids : []).map(uid => sanitizeId(uid, 160)).filter(Boolean))].slice(-5), updatedAt: Math.max(0, num(value?.updatedAt)) }];
      })
      .filter(Boolean)
      .sort((left, right) => num(left[1].updatedAt) - num(right[1].updatedAt))
      .slice(-30)
  );
}
function normalizeMidnightTripleByDevice(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return Object.fromEntries(
    Object.entries(source)
      .map(([deviceId, value]) => {
        const id = sanitizeId(deviceId, 120);
        if (!id) return null;
        return [id, { trackUid: sanitizeId(value?.trackUid, 160), count: Math.max(0, Math.min(3, Math.floor(num(value?.count)))), lastCompletedAt: Math.max(0, num(value?.lastCompletedAt)), updatedAt: Math.max(0, num(value?.updatedAt)) }];
      })
      .filter(Boolean)
      .sort((left, right) => num(left[1].updatedAt) - num(right[1].updatedAt))
      .slice(-30)
  );
}
function normalizeSpeedRunnerByDevice(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return Object.fromEntries(
    Object.entries(source)
      .map(([deviceId, value]) => {
        const id = sanitizeId(deviceId, 120);
        if (!id) return null;
        return [id, { runMs: Math.max(0, Math.min(10800000, Math.floor(num(value?.runMs)))), lastTrackUid: sanitizeId(value?.lastTrackUid, 160), lastCompletedAt: Math.max(0, num(value?.lastCompletedAt)), updatedAt: Math.max(0, num(value?.updatedAt)) }];
      })
      .filter(Boolean)
      .sort((left, right) => num(left[1].updatedAt) - num(right[1].updatedAt))
      .slice(-30)
  );
}
function normalizeFixedMsArray(raw, length) {
  return Array.from({ length }, (_, index) => Math.max(0, Math.floor(num(raw?.[index]))));
}
function normalizeListenMsByTrack(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return Object.fromEntries(
    Object.entries(source)
      .map(([uid, value]) => [sanitizeId(uid, 160), Math.max(0, Math.floor(num(value)))])
      .filter(([uid, value]) => uid && LISTEN_TRACK_CATALOG.has(uid) && value > 0)
  );
}
function normalizePerTrackCount(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return Object.fromEntries(
    Object.entries(source)
      .map(([uid, value]) => [sanitizeId(uid, 160), Math.max(0, Math.floor(num(value)))])
      .filter(([uid, value]) => uid && LISTEN_TRACK_CATALOG.has(uid) && value > 0)
  );
}
function sumNumbers(values) {
  return (Array.isArray(values) ? values : []).reduce((sum, value) => sum + Math.max(0, Math.floor(num(value))), 0);
}
function sumObjectNumbers(values) {
  return Object.values(values && typeof values === 'object' ? values : {}).reduce((sum, value) => sum + Math.max(0, Math.floor(num(value))), 0);
}
function splitListenInterval({ fromAt, toAt, creditMs, timezoneOffsetMin }) {
  const start = Math.max(0, Math.floor(num(fromAt)));
  const end = Math.max(start, Math.floor(num(toAt)));
  const credit = Math.max(0, Math.floor(num(creditMs)));
  const offsetMs = normalizeTimezoneOffsetMin(timezoneOffsetMin) * 60000;
  if (!start || end <= start || credit <= 0) return [];
  const pieces = [];
  let cursor = start;
  while (cursor < end) {
    const localCursor = cursor - offsetMs;
    const nextLocalHour = (Math.floor(localCursor / 3600000) + 1) * 3600000;
    const boundary = Math.min(end, nextLocalHour + offsetMs);
    const localDate = new Date(localCursor);
    pieces.push({ fromAt: cursor, toAt: boundary, wallMs: boundary - cursor, hour: localDate.getUTCHours(), weekday: (localDate.getUTCDay() + 6) % 7, creditMs: 0 });
    cursor = boundary;
  }
  const wallTotal = pieces.reduce((sum, piece) => sum + piece.wallMs, 0);
  let allocated = 0;
  pieces.forEach((piece, index) => {
    const value = index === pieces.length - 1 ? credit - allocated : Math.floor((credit * piece.wallMs) / wallTotal);
    piece.creditMs = Math.max(0, value);
    allocated += piece.creditMs;
  });
  return pieces.filter(piece => piece.creditMs > 0);
}
function assertConfirmedListeningInvariants(progress) {
  const byHour = sumNumbers(progress.listenByHourMs);
  const byWeekday = sumNumbers(progress.listenByWeekdayMs);
  const byTrack = sumObjectNumbers(progress.listenMsByTrack);
  const classified = Math.max(0, Math.floor(num(progress.classifiedListenMs)));
  const legacy = Math.max(0, Math.floor(num(progress.legacyUnclassifiedMs)));
  const total = Math.max(0, Math.floor(num(progress.totalListenMs)));
  if (byHour !== classified || byWeekday !== classified || byTrack !== classified || total !== classified + legacy) {
    const error = new Error('confirmed_listening_stats_invariant_failed');
    error.httpStatus = 409;
    throw error;
  }
  return true;
}
function normalizeAchievementProgress(raw = {}, playerId = '') {
  const uniqueTracks = raw.uniqueTracks && typeof raw.uniqueTracks === 'object' ? raw.uniqueTracks : {};
  const perTrackFull = raw.perTrackFull && typeof raw.perTrackFull === 'object' && !Array.isArray(raw.perTrackFull) ? raw.perTrackFull : {};
  const perTrackValid = raw.perTrackValid && typeof raw.perTrackValid === 'object' && !Array.isArray(raw.perTrackValid) ? raw.perTrackValid : {};
  const normalizedPerTrackFull = normalizePerTrackCount(perTrackFull);
  const normalizedPerTrackValid = normalizePerTrackCount(perTrackValid);
  const perTrackFullTotal = sumObjectNumbers(normalizedPerTrackFull);
  const perTrackValidTotal = sumObjectNumbers(normalizedPerTrackValid);
  const listenTimeBySessionSource = raw.listenTimeBySession && typeof raw.listenTimeBySession === 'object' && !Array.isArray(raw.listenTimeBySession) ? raw.listenTimeBySession : {};
  const listenTimeBySession = Object.fromEntries(
    Object.entries(listenTimeBySessionSource)
      .map(([sessionId, value]) => {
        const id = sanitizeId(sessionId, 120);
        const observedMs = Math.max(0, Math.floor(num(value?.observedMs ?? value)));
        const updatedAt = Math.max(0, num(value?.updatedAt));
        return id ? [id, { observedMs, updatedAt }] : null;
      })
      .filter(Boolean)
      .sort((left, right) => num(left[1].updatedAt) - num(right[1].updatedAt))
      .slice(-LISTEN_TIME_SESSION_LIMIT)
  );
  const migratedTotalListenMs = Math.max(0, Math.floor(num(raw.totalListenMs, num(raw.totalSec) * 1000)));
  const listenByHourMs = normalizeFixedMsArray(raw.listenByHourMs, 24);
  const listenByWeekdayMs = normalizeFixedMsArray(raw.listenByWeekdayMs, 7);
  const listenMsByTrack = normalizeListenMsByTrack(raw.listenMsByTrack);
  const detectedClassifiedListenMs = Math.min(sumNumbers(listenByHourMs), sumNumbers(listenByWeekdayMs), sumObjectNumbers(listenMsByTrack));
  const classifiedListenMs = Math.max(0, Math.floor(num(raw.classifiedListenMs, detectedClassifiedListenMs)));
  const legacyUnclassifiedMs = Math.max(0, Math.floor(num(raw.legacyUnclassifiedMs, migratedTotalListenMs - classifiedListenMs)));
  return {
    version: 1,
    playerId: sanitizeId(playerId || raw.playerId, 96),
    shadow: true,
    validPlays: Math.max(perTrackValidTotal, Math.max(0, Math.floor(num(raw.validPlays)))),
    fullPlays: Math.max(perTrackFullTotal, Math.max(0, Math.floor(num(raw.fullPlays)))),
    totalListenMs: migratedTotalListenMs,
    totalSec: Math.floor(migratedTotalListenMs / 1000),
    classifiedListenMs,
    legacyUnclassifiedMs,
    listenByHourMs,
    listenByWeekdayMs,
    listenMsByTrack,
    listenTimeBySession,
    lyricsUsed: Math.max(0, Math.min(1, Math.floor(num(raw.lyricsUsed)))),
    pwaInstalled: Math.max(0, Math.min(1, Math.floor(num(raw.pwaInstalled)))),
    sleepTimerTriggers: Math.max(0, Math.floor(num(raw.sleepTimerTriggers))),
    earlyFullPlays: Math.max(0, Math.floor(num(raw.earlyFullPlays))),
    nightFullPlays: Math.max(0, Math.floor(num(raw.nightFullPlays))),
    weekendValidPlays: Math.max(0, Math.floor(num(raw.weekendValidPlays))),
    shuffleFullPlays: Math.max(0, Math.floor(num(raw.shuffleFullPlays))),
    exactStart1111: Math.max(0, Math.floor(num(raw.exactStart1111))),
    favoriteOrderedFullRun: Math.max(0, Math.min(5, Math.floor(num(raw.favoriteOrderedFullRun)))),
    favoriteShuffleUniqueRun: Math.max(0, Math.min(5, Math.floor(num(raw.favoriteShuffleUniqueRun)))),
    favoriteOrderedByDevice: normalizeFavoriteOrderedByDevice(raw.favoriteOrderedByDevice),
    favoriteShuffleByDevice: normalizeFavoriteShuffleByDevice(raw.favoriteShuffleByDevice),
    midnightTriple: Math.max(0, Math.min(1, Math.floor(num(raw.midnightTriple)))),
    midnightTripleByDevice: normalizeMidnightTripleByDevice(raw.midnightTripleByDevice),
    speedRunnerObservedMs: Math.max(0, Math.min(10800000, Math.floor(num(raw.speedRunnerObservedMs)))),
    speedRunnerByDevice: normalizeSpeedRunnerByDevice(raw.speedRunnerByDevice),
    uniqueTracks: Object.fromEntries(
      Object.entries(uniqueTracks)
        .map(([uid, at]) => [sanitizeId(uid, 160), num(at)])
        .filter(([uid, at]) => uid && at > 0)
    ),
    perTrackFull: normalizedPerTrackFull,
    perTrackValid: normalizedPerTrackValid,
    activeDays: [...new Set((Array.isArray(raw.activeDays) ? raw.activeDays : []).map(value => sanitizeId(value, 20)).filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value)))].sort().slice(-400),
    activeDaysLocal: [...new Set((Array.isArray(raw.activeDaysLocal) ? raw.activeDaysLocal : []).map(value => sanitizeId(value, 20)).filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value)))].sort().slice(-400),
    receiptIds: [...new Set((Array.isArray(raw.receiptIds) ? raw.receiptIds : []).map(value => sanitizeId(value, 120)).filter(Boolean))].slice(-LISTEN_PROGRESS_RECEIPT_LIMIT),
    featureReceiptIds: [...new Set((Array.isArray(raw.featureReceiptIds) ? raw.featureReceiptIds : []).map(value => sanitizeId(value, 160)).filter(Boolean))].slice(-2000),
    updatedAt: num(raw.updatedAt)
  };
}
function utcDayKey(timestamp) {
  return new Date(num(timestamp) || now()).toISOString().slice(0, 10);
}
function calculateServerStreakSummary(days = []) {
  const values = [...new Set(days)].filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value)).sort();
  let longest = 0;
  let run = 0;
  let previous = 0;

  values.forEach(value => {
    const timestamp = Date.parse(`${value}T00:00:00Z`);
    run = previous && timestamp - previous === 86400000 ? run + 1 : 1;
    longest = Math.max(longest, run);
    previous = timestamp;
  });

  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(now() - 86400000).toISOString().slice(0, 10);
  const lastActiveDate = values[values.length - 1] || '';
  const current = lastActiveDate === today || lastActiveDate === yesterday ? run : 0;

  return { current, longest, lastActiveDate, activeDays: values.length };
}
function publicListenSession(session) {
  const data = normalizeListenSession(session);
  return {
    version: data.version,
    sessionId: data.sessionId,
    deviceId: data.deviceId,
    logicalSessionId: data.logicalSessionId,
    ownerEpoch: data.ownerEpoch,
    trackUid: data.trackUid,
    trackVersion: data.trackVersion,
    status: data.status,
    contextVersion: data.contextVersion,
    quality: data.quality,
    accountTimezone: data.accountTimezone,
    accountTimezoneRevision: data.accountTimezoneRevision,
    timezoneOffsetMin: data.timezoneOffsetMin,
    shuffle: data.shuffle,
    favoritesOnly: data.favoritesOnly,
    favoriteAtStart: data.favoriteAtStart,
    favoriteRevisionAtStart: data.favoriteRevisionAtStart,
    favoriteOrderIndexAtStart: data.favoriteOrderIndexAtStart,
    favoriteOrderSizeAtStart: data.favoriteOrderSizeAtStart,
    continuousObservedSec: Math.floor(data.continuousObservedMs / 1000),
    continuityBroken: data.continuityBroken,
    startedAt: data.startedAt,
    lastHeartbeatAt: data.lastHeartbeatAt,
    completedAt: data.completedAt,
    startedPosition: data.startedPosition,
    observedSec: Math.floor(data.observedMs / 1000),
    acceptedHeartbeats: data.acceptedHeartbeats,
    rejectedHeartbeats: data.rejectedHeartbeats,
    lastRejectReason: data.lastRejectReason,
    receiptId: data.receiptId
  };
}
function publicConfirmedListeningStats(progressRaw) {
  const progress = normalizeAchievementProgress(progressRaw, progressRaw?.playerId);
  const byHourMs = sumNumbers(progress.listenByHourMs);
  const byWeekdayMs = sumNumbers(progress.listenByWeekdayMs);
  const byTrackMs = sumObjectNumbers(progress.listenMsByTrack);
  const timeConsistent = byHourMs === progress.classifiedListenMs && byWeekdayMs === progress.classifiedListenMs && byTrackMs === progress.classifiedListenMs && progress.totalListenMs === progress.classifiedListenMs + progress.legacyUnclassifiedMs;
  const trackUids = new Set([...Object.keys(progress.listenMsByTrack), ...Object.keys(progress.perTrackValid), ...Object.keys(progress.perTrackFull)]);
  return {
    version: 1,
    source: 'server_confirmed',
    available: true,
    totalListenMs: progress.totalListenMs,
    classifiedListenMs: progress.classifiedListenMs,
    legacyUnclassifiedMs: progress.legacyUnclassifiedMs,
    validPlays: progress.validPlays,
    fullPlays: progress.fullPlays,
    uniqueTracks: Object.keys(progress.uniqueTracks).length,
    byHourMs: [...progress.listenByHourMs],
    byWeekdayMs: [...progress.listenByWeekdayMs],
    tracks: [...trackUids]
      .map(uid => ({ uid, listenMs: Math.max(0, Math.floor(num(progress.listenMsByTrack[uid]))), validPlays: Math.max(0, Math.floor(num(progress.perTrackValid[uid]))), fullPlays: Math.max(0, Math.floor(num(progress.perTrackFull[uid]))) }))
      .sort((left, right) => right.listenMs - left.listenMs || left.uid.localeCompare(right.uid)),
    invariant: {
      byHourMs,
      byWeekdayMs,
      byTrackMs,
      classifiedListenMs: progress.classifiedListenMs,
      totalListenMs: progress.totalListenMs,
      fullPlaysByTrack: sumObjectNumbers(progress.perTrackFull),
      validPlaysByTrack: sumObjectNumbers(progress.perTrackValid),
      fullCountersConsistent: progress.fullPlays === sumObjectNumbers(progress.perTrackFull),
      validCountersConsistent: progress.validPlays === sumObjectNumbers(progress.perTrackValid),
      timeConsistent,
      exact: timeConsistent && progress.legacyUnclassifiedMs === 0
    },
    updatedAt: progress.updatedAt
  };
}
function publicAchievementProgress(progress) {
  const data = normalizeAchievementProgress(progress, progress?.playerId);
  const streak = calculateServerStreakSummary(data.activeDaysLocal);
  return {
    version: data.version,
    shadow: CFG.listeningReceiptsShadow,
    rewardsEnabled: !CFG.listeningReceiptsShadow,
    validPlays: data.validPlays,
    fullPlays: data.fullPlays,
    totalListenMs: data.totalListenMs,
    totalSec: data.totalSec,
    trackedTimeSessions: Object.keys(data.listenTimeBySession).length,
    lyricsUsed: data.lyricsUsed,
    pwaInstalled: data.pwaInstalled,
    sleepTimerTriggers: data.sleepTimerTriggers,
    earlyFullPlays: data.earlyFullPlays,
    nightFullPlays: data.nightFullPlays,
    weekendValidPlays: data.weekendValidPlays,
    shuffleFullPlays: data.shuffleFullPlays,
    exactStart1111: data.exactStart1111,
    favoriteOrderedFullRun: data.favoriteOrderedFullRun,
    favoriteShuffleUniqueRun: data.favoriteShuffleUniqueRun,
    activeFavoriteOrderedDevices: Object.keys(data.favoriteOrderedByDevice).length,
    activeFavoriteShuffleDevices: Object.keys(data.favoriteShuffleByDevice).length,
    midnightTriple: data.midnightTriple,
    activeMidnightTripleDevices: Object.keys(data.midnightTripleByDevice).length,
    speedRunnerObservedMs: data.speedRunnerObservedMs,
    speedRunnerObservedSec: Math.floor(data.speedRunnerObservedMs / 1000),
    activeSpeedRunnerDevices: Object.keys(data.speedRunnerByDevice).length,
    uniqueTracks: Object.keys(data.uniqueTracks).length,
    maxOneTrackFull: Math.max(0, ...Object.values(data.perTrackFull)),
    streak: streak.longest,
    currentStreak: streak.current,
    longestStreak: streak.longest,
    activeDays: streak.activeDays,
    streakLastActiveDate: streak.lastActiveDate,
    legacyUtcActiveDays: data.activeDays.length,
    streakDayMode: 'account_timezone_v2',
    receipts: data.receiptIds.length,
    confirmedListeningStats: publicConfirmedListeningStats(data),
    updatedAt: data.updatedAt
  };
}
function publicAchievementProgressCompact(progress) {
  const result = publicAchievementProgress(progress);
  delete result.confirmedListeningStats;
  return result;
}
async function persistListenSession(session) {
  const data = normalizeListenSession(session);
  await kvPut({ pk: listenSessionKey(data.playerId, data.sessionId), type: 'listenSession', owner: data.playerId, expiresAt: now() + LISTEN_SESSION_RETENTION_MS, data });
  return data;
}
function applyListenObservation(session, body, { completed = false, at = now() } = {}) {
  const current = normalizeListenSession(session);
  const rawPosition = Number(body.position);
  if (!Number.isFinite(rawPosition) || rawPosition < 0) {
    throw new Error('listen_position_invalid');
  }
  const position = Math.min(current.duration, rawPosition);
  const gapMs = Math.max(0, at - current.lastHeartbeatAt);
  const positionDelta = position - current.lastPosition;
  const mediaDeltaMs = positionDelta * 1000;
  const visibility = sanitizeId(body.visibility, 20);
  const background = visibility === 'hidden' || current.visibility === 'hidden';
  const maxGapMs = background ? CFG.listenBackgroundMaxGapMs : CFG.listenHeartbeatMaxGapMs;
  const forwardToleranceMs = Math.max(5000, gapMs * 0.2);
  if (!completed && gapMs < CFG.listenHeartbeatMinMs) {
    return { changed: false, throttled: true, session: current };
  }
  let accepted = true;
  let rejectReason = '';
  const muted = body.muted === true;
  const volume = Number(body.volume);
  const inaudible = muted || (Number.isFinite(volume) && volume <= 0);
  if (inaudible) {
    accepted = false;
    rejectReason = 'inaudible';
  } else if (gapMs <= 0) {
    accepted = false;
    rejectReason = 'clock';
  } else if (gapMs > maxGapMs) {
    accepted = false;
    rejectReason = background ? 'background_gap' : 'heartbeat_gap';
  } else if (positionDelta < -2) {
    accepted = false;
    rejectReason = 'position_rewind';
  } else if (mediaDeltaMs > gapMs + forwardToleranceMs) {
    accepted = false;
    rejectReason = 'position_jump';
  }
  const creditMs = accepted ? Math.max(0, Math.floor(Math.min(gapMs, mediaDeltaMs, maxGapMs))) : 0;
  const nextObservedMs = current.observedMs + creditMs;
  const fromPositionMs = Math.max(0, Math.floor(current.lastPosition * 1000));
  const toPositionMs = Math.max(fromPositionMs, Math.floor(position * 1000));
  const creditSegments = creditMs > 0 ? normalizeListenCreditSegments([...current.creditSegments, { fromAt: at - gapMs, toAt: at, creditMs, fromObservedMs: current.observedMs, toObservedMs: nextObservedMs, fromPositionMs, toPositionMs }]) : current.creditSegments;
  return {
    changed: true,
    throttled: false,
    accepted,
    creditMs,
    session: {
      ...current,
      lastHeartbeatAt: at,
      // Подозрительный интервал не получает credit, но новая позиция
      // становится baseline. Иначе один seek навсегда отравит сессию:
      // каждый следующий heartbeat будет сравниваться со старой позицией.
      lastPosition: position,
      observedMs: nextObservedMs,
      creditSegments,
      continuousObservedMs: accepted ? current.continuousObservedMs + creditMs : 0,
      continuityBroken: current.continuityBroken || !accepted,
      acceptedHeartbeats: current.acceptedHeartbeats + (accepted ? 1 : 0),
      rejectedHeartbeats: current.rejectedHeartbeats + (accepted ? 0 : 1),
      lastRejectReason: accepted ? '' : rejectReason,
      visibility: sanitizeId(body.visibility, 20),
      platform: sanitizeId(body.platform, 30),
      updatedAt: at
    }
  };
}
async function applyVerifiedListenTimeProgress(sessionRaw) {
  const session = normalizeListenSession(sessionRaw);
  const playerId = session.playerId;
  const cleanSessionId = session.sessionId;
  const targetObservedMs = session.observedMs;
  if (!playerId || !cleanSessionId) {
    throw new Error('listen_time_session_required');
  }
  const key = achievementProgressKey(playerId);
  for (let attempt = 0; attempt < 10; attempt++) {
    let row = await kvGet(key);
    if (!row) {
      try {
        await kvInsert({ pk: key, type: 'achievementProgress', owner: playerId, data: normalizeAchievementProgress({}, playerId) });
      } catch {}
      row = await kvGet(key);
      if (!row) continue;
    }
    const progress = normalizeAchievementProgress(payload(row), playerId);
    const previousMarker = progress.listenTimeBySession?.[cleanSessionId] || {};
    const previousObservedMs = Math.max(0, Math.floor(num(previousMarker.observedMs)));
    const deltaMs = Math.max(0, targetObservedMs - previousObservedMs);
    if (deltaMs <= 0) {
      return { duplicate: true, creditedMs: 0, previousTotalListenMs: progress.totalListenMs, progress };
    }
    const segments = session.creditSegments.filter(segment => segment.toObservedMs > previousObservedMs && segment.fromObservedMs < targetObservedMs);
    const byHour = [...progress.listenByHourMs];
    const byWeekday = [...progress.listenByWeekdayMs];
    const byTrack = { ...progress.listenMsByTrack };
    let classifiedDeltaMs = 0;
    for (const segment of segments) {
      const fromObservedMs = Math.max(segment.fromObservedMs, previousObservedMs);
      const toObservedMs = Math.min(segment.toObservedMs, targetObservedMs);
      const segmentCreditMs = segment.toObservedMs - segment.fromObservedMs;
      const appliedCreditMs = Math.max(0, toObservedMs - fromObservedMs);
      if (appliedCreditMs <= 0 || segmentCreditMs <= 0) {
        continue;
      }
      const wallMs = segment.toAt - segment.fromAt;
      const skippedCreditMs = fromObservedMs - segment.fromObservedMs;
      const appliedFromAt = segment.fromAt + Math.floor((wallMs * skippedCreditMs) / segmentCreditMs);
      const appliedToAt = appliedFromAt + Math.max(1, Math.floor((wallMs * appliedCreditMs) / segmentCreditMs));
      const pieces = splitListenInterval({ fromAt: appliedFromAt, toAt: Math.min(segment.toAt, appliedToAt), creditMs: appliedCreditMs, timezoneOffsetMin: session.timezoneOffsetMin });
      pieces.forEach(piece => {
        byHour[piece.hour] += piece.creditMs;
        byWeekday[piece.weekday] += piece.creditMs;
        classifiedDeltaMs += piece.creditMs;
      });
    }
    if (classifiedDeltaMs !== deltaMs) {
      const error = new Error('listen_credit_segments_incomplete');
      error.httpStatus = 409;
      throw error;
    }
    byTrack[session.trackUid] = Math.max(0, num(byTrack[session.trackUid])) + classifiedDeltaMs;
    const next = normalizeAchievementProgress(
      {
        ...progress,
        totalListenMs: progress.totalListenMs + deltaMs,
        classifiedListenMs: progress.classifiedListenMs + classifiedDeltaMs,
        listenByHourMs: byHour,
        listenByWeekdayMs: byWeekday,
        listenMsByTrack: byTrack,
        listenTimeBySession: { ...progress.listenTimeBySession, [cleanSessionId]: { observedMs: targetObservedMs, updatedAt: session.lastHeartbeatAt || now() } },
        updatedAt: now()
      },
      playerId
    );
    assertConfirmedListeningInvariants(next);
    if (!(await kvCompareAndPut({ row, type: 'achievementProgress', owner: playerId, data: next }))) {
      continue;
    }
    return { duplicate: false, creditedMs: deltaMs, previousTotalListenMs: progress.totalListenMs, progress: next };
  }
  throw new Error('listen_time_progress_conflict');
}
async function applyListenReceiptProgress(receipt, initialRows = null) {
  const key = achievementProgressKey(receipt.playerId);
  for (let attempt = 0; attempt < 10; attempt++) {
    // Use the checked snapshot for the first CAS only. A conflict means another
    // writer changed statistics, so all retries read fresh progress.
    let row = attempt === 0 && initialRows?.has(key) ? initialRows.get(key) : await kvGet(key);
    if (!row) {
      try {
        await kvInsert({ pk: key, type: 'achievementProgress', owner: receipt.playerId, data: normalizeAchievementProgress({}, receipt.playerId) });
      } catch {}
      row = await kvGet(key);
      if (!row) continue;
    }
    const progress = normalizeAchievementProgress(payload(row), receipt.playerId);
    if (progress.receiptIds.includes(receipt.receiptId)) {
      return { duplicate: true, progress };
    }
    const uniqueTracks = { ...progress.uniqueTracks };
    const perTrackFull = { ...progress.perTrackFull };
    const perTrackValid = { ...progress.perTrackValid };
    const activeDays = [...progress.activeDays];
    const activeDaysLocal = [...progress.activeDaysLocal];
    const favoriteOrderedByDevice = { ...progress.favoriteOrderedByDevice };
    const favoriteShuffleByDevice = { ...progress.favoriteShuffleByDevice };
    const midnightTripleByDevice = { ...progress.midnightTripleByDevice };
    const speedRunnerByDevice = { ...progress.speedRunnerByDevice };
    const contextValid = Math.floor(num(receipt.contextVersion)) >= 1;
    const localStart = contextValid
      ? (listenZonedParts(receipt.startedAt, receipt.accountTimezone) || listenLocalParts(receipt.startedAt, receipt.timezoneOffsetMin))
      : null;
    const localMinute = localStart ? localStart.hour * 60 + localStart.minute : -1;
    const earlyFull = contextValid && receipt.full && localMinute >= 300 && localMinute <= 539;
    const nightFull = contextValid && receipt.full && localMinute >= 120 && localMinute <= 270;
    const weekendValid = contextValid && receipt.valid && (localStart.weekday === 0 || localStart.weekday === 6);
    const exactStart1111 = contextValid && receipt.valid && localMinute === 671;
    const deviceId = sanitizeId(receipt.deviceId, 120);
    const favoriteSequenceEligible = contextValid && !!deviceId && receipt.full === true && receipt.favoritesOnly === true && receipt.favoriteAtStart === true;
    let orderedRun = progress.favoriteOrderedFullRun;
    let shuffleRun = progress.favoriteShuffleUniqueRun;
    let midnightTriple = progress.midnightTriple;
    let speedRunnerObservedMs = progress.speedRunnerObservedMs;
    if (deviceId) {
      const favoriteRevision = Math.max(0, Math.floor(num(receipt.favoriteRevisionAtStart)));
      const favoriteOrderIndex = Math.max(-1, Math.floor(num(receipt.favoriteOrderIndexAtStart, -1)));
      const favoriteOrderSize = Math.max(0, Math.floor(num(receipt.favoriteOrderSizeAtStart)));
      const orderedEligible = favoriteSequenceEligible && receipt.shuffle !== true && favoriteRevision > 0 && favoriteOrderSize >= 5 && favoriteOrderIndex >= 0 && favoriteOrderIndex < favoriteOrderSize;
      if (orderedEligible) {
        const previous = favoriteOrderedByDevice[deviceId] || { count: 0, revision: 0, orderSize: 0, lastOrderIndex: -1, lastTrackUid: '' };
        const expectedIndex = previous.orderSize > 0 ? (previous.lastOrderIndex + 1) % previous.orderSize : -1;
        const continues = previous.count > 0 && previous.revision === favoriteRevision && previous.orderSize === favoriteOrderSize && expectedIndex === favoriteOrderIndex && previous.lastTrackUid !== receipt.trackUid;
        const count = continues ? Math.min(5, previous.count + 1) : 1;
        favoriteOrderedByDevice[deviceId] = { count, revision: favoriteRevision, orderSize: favoriteOrderSize, lastOrderIndex: favoriteOrderIndex, lastTrackUid: receipt.trackUid, updatedAt: receipt.completedAt };
        delete favoriteShuffleByDevice[deviceId];
        orderedRun = Math.max(orderedRun, count);
      } else if (favoriteSequenceEligible && receipt.shuffle === true) {
        const previous = favoriteShuffleByDevice[deviceId] || { trackUids: [] };
        const trackUids = [...new Set([...(previous.trackUids || []), receipt.trackUid])].slice(-5);
        favoriteShuffleByDevice[deviceId] = { trackUids, updatedAt: receipt.completedAt };
        delete favoriteOrderedByDevice[deviceId];
        shuffleRun = Math.max(shuffleRun, trackUids.length);
      } else {
        delete favoriteOrderedByDevice[deviceId];
        delete favoriteShuffleByDevice[deviceId];
      }
      const midnightEligible = contextValid && receipt.full === true && receipt.completionReason === 'ended' && localMinute >= 0 && localMinute <= 30;
      if (midnightEligible) {
        const previous = midnightTripleByDevice[deviceId] || { trackUid: '', count: 0, lastCompletedAt: 0 };
        const startGapMs = num(receipt.startedAt) - num(previous.lastCompletedAt);
        const continues = previous.trackUid === receipt.trackUid && startGapMs >= 0 && startGapMs <= 30000;
        const count = continues ? Math.min(3, previous.count + 1) : 1;
        midnightTripleByDevice[deviceId] = { trackUid: receipt.trackUid, count, lastCompletedAt: receipt.completedAt, updatedAt: receipt.completedAt };
        midnightTriple = Math.max(midnightTriple, count >= 3 ? 1 : 0);
      } else {
        delete midnightTripleByDevice[deviceId];
      }
      const continuousTailMs = Math.max(0, Math.floor(num(receipt.continuousObservedMs)));
      const speedEligible = receipt.completionReason === 'ended' && continuousTailMs > 0;
      if (speedEligible) {
        const previous = speedRunnerByDevice[deviceId] || { runMs: 0, lastCompletedAt: 0 };
        const startGapMs = num(receipt.startedAt) - num(previous.lastCompletedAt);
        const continues = receipt.continuityBroken !== true && previous.runMs > 0 && startGapMs >= 0 && startGapMs <= 30000;
        const runMs = Math.min(10800000, (continues ? previous.runMs : 0) + continuousTailMs);
        speedRunnerByDevice[deviceId] = { runMs, lastTrackUid: receipt.trackUid, lastCompletedAt: receipt.completedAt, updatedAt: receipt.completedAt };
        speedRunnerObservedMs = Math.max(speedRunnerObservedMs, runMs);
      } else {
        delete speedRunnerByDevice[deviceId];
      }
    }
    if (receipt.valid) {
      uniqueTracks[receipt.trackUid] = uniqueTracks[receipt.trackUid] || receipt.completedAt;
      perTrackValid[receipt.trackUid] = Math.max(0, Math.floor(num(perTrackValid[receipt.trackUid]))) + 1;
      // Legacy UTC completion day сохраняется только для совместимости.
      const day = utcDayKey(receipt.completedAt);
      if (!activeDays.includes(day)) activeDays.push(day);
      // Канонический streak использует локальный день старта,
      // замороженный в versioned listening context.
      if (contextValid && localStart?.dayKey && !activeDaysLocal.includes(localStart.dayKey)) {
        activeDaysLocal.push(localStart.dayKey);
      }
    }
    if (receipt.full) {
      perTrackFull[receipt.trackUid] = Math.max(0, Math.floor(num(perTrackFull[receipt.trackUid]))) + 1;
    }
    const next = normalizeAchievementProgress(
      {
        ...progress,
        validPlays: progress.validPlays + (receipt.valid ? 1 : 0),
        fullPlays: progress.fullPlays + (receipt.full ? 1 : 0),
        earlyFullPlays: progress.earlyFullPlays + (earlyFull ? 1 : 0),
        nightFullPlays: progress.nightFullPlays + (nightFull ? 1 : 0),
        weekendValidPlays: progress.weekendValidPlays + (weekendValid ? 1 : 0),
        shuffleFullPlays: progress.shuffleFullPlays + (contextValid && receipt.full && receipt.shuffle === true ? 1 : 0),
        exactStart1111: Math.max(progress.exactStart1111, exactStart1111 ? 1 : 0),
        favoriteOrderedFullRun: orderedRun,
        favoriteShuffleUniqueRun: shuffleRun,
        favoriteOrderedByDevice,
        favoriteShuffleByDevice,
        midnightTriple,
        midnightTripleByDevice,
        speedRunnerObservedMs,
        speedRunnerByDevice,
        uniqueTracks,
        perTrackFull,
        perTrackValid,
        activeDays,
        activeDaysLocal,
        receiptIds: [...progress.receiptIds, receipt.receiptId],
        updatedAt: now()
      },
      receipt.playerId
    );
    if (!(await kvCompareAndPut({ row, type: 'achievementProgress', owner: receipt.playerId, data: next }))) {
      continue;
    }
    return { duplicate: false, progress: next };
  }
  throw new Error('achievement_progress_conflict');
}
async function applyVerifiedFeatureProgress(playerId, { receiptId, field, increment = 0, value = 0 } = {}) {
  const cleanReceiptId = sanitizeId(receiptId, 160);
  const allowedFields = new Set(['lyricsUsed', 'pwaInstalled', 'sleepTimerTriggers']);
  if (!cleanReceiptId || !allowedFields.has(field)) {
    throw new Error('feature_progress_invalid');
  }
  const key = achievementProgressKey(playerId);
  for (let attempt = 0; attempt < 10; attempt++) {
    let row = await kvGet(key);
    if (!row) {
      try {
        await kvInsert({ pk: key, type: 'achievementProgress', owner: playerId, data: normalizeAchievementProgress({}, playerId) });
      } catch {}
      row = await kvGet(key);
      if (!row) continue;
    }
    const progress = normalizeAchievementProgress(payload(row), playerId);
    if (progress.featureReceiptIds.includes(cleanReceiptId)) {
      return { duplicate: true, progress };
    }
    const current = Math.max(0, Math.floor(num(progress[field])));
    const nextValue = increment > 0 ? current + Math.floor(increment) : Math.max(current, Math.floor(num(value)));
    const next = normalizeAchievementProgress({ ...progress, [field]: nextValue, featureReceiptIds: [...progress.featureReceiptIds, cleanReceiptId], updatedAt: now() }, playerId);
    if (!(await kvCompareAndPut({ row, type: 'achievementProgress', owner: playerId, data: next }))) {
      continue;
    }
    return { duplicate: false, progress: next };
  }
  throw new Error('feature_progress_conflict');
}
async function finalizeListenSession(session) {
  const data = normalizeListenSession(session);
  if (!data.logicalSessionId) {
    const error = new Error('logical_listen_session_required');
    error.httpStatus = 409;
    throw error;
  }

  const logical = await syncLogicalListenSession(data);
  const appliedTime = await applyVerifiedListenTimeProgress(data);
  const observedSec = Math.max(0, Math.floor(data.observedMs / 1000));
  const valid = data.observedMs >= LISTEN_SHORT_COMPLETION_MS;
  const segmentReceipt = {
    version: LISTEN_RECEIPT_VERSION,
    receiptKind: 'device_segment',
    persisted: false,
    playerId: data.playerId,
    logicalSessionId: data.logicalSessionId,
    sessionId: data.sessionId,
    deviceId: data.deviceId,
    ownerEpoch: data.ownerEpoch,
    trackUid: data.trackUid,
    trackVersion: data.trackVersion,
    album: data.album,
    duration: data.duration,
    startedPosition: data.startedPosition,
    finalPosition: data.lastPosition,
    observedSec,
    valid,
    full: false,
    acceptedHeartbeats: data.acceptedHeartbeats,
    rejectedHeartbeats: data.rejectedHeartbeats,
    completionReason: data.completionReason,
    startedAt: data.startedAt,
    completedAt: data.completedAt
  };

  const shouldFinalizeLogical = logical?.status === 'completed' && (data.completionReason === 'ended' || valid);
  const logicalFinalized = shouldFinalizeLogical ? await finalizeLogicalListen(logical) : null;
  const progress = logicalFinalized?.progress || appliedTime.progress;
  const previousTotalSec = Math.floor(appliedTime.previousTotalListenMs / 1000);
  const crossedTimeReward = buildTimeRewards(progress.totalSec).some(reward => reward.target > previousTotalSec && reward.target <= progress.totalSec);
  const rewards = logicalFinalized?.rewards || (crossedTimeReward
    ? await reconcileAchievementRewards(data.playerId, progress, { metrics: ['totalSec'] })
    : { enabled: true, grants: [], wallet: null });

  return {
    receipt: logicalFinalized?.receipt || segmentReceipt,
    segmentReceipt,
    logical: logical ? publicLogicalListen(logical) : null,
    progress,
    rewards,
    duplicate: logicalFinalized ? logicalFinalized.duplicate : appliedTime.duplicate
  };
}
async function actionListenSessionStart(event, body) {
  const track = listenTrackFromCatalog(body.trackUid);
  const fenced = await requirePlaybackFence(event, body, { requireTrack: true, trackUid: track.uid, trackVersion: track.trackVersion });
  const { playerId, deviceId } = fenced.auth;
  if (!fenced.state.logicalSessionId) {
    const error = new Error('logical_listen_session_required');
    error.httpStatus = 409;
    throw error;
  }
  await enforceRateLimit({ scope: 'listen_start', actor: playerId, limit: 40, windowMs: 60 * 1000 });
  const contextRows = await kvGetBatch([favoriteStateKey(playerId), timezonePolicyKey(playerId)]);
  const favoriteState = normalizeFavoriteState(payload(contextRows.get(favoriteStateKey(playerId))), playerId);
  const timezonePolicy = normalizeTimezonePolicy(payload(contextRows.get(timezonePolicyKey(playerId))), playerId);
  const favoriteOrder = Object.values(favoriteState.items || {})
    .filter(item => item.status === 'active')
    .sort((left, right) => num(left.addedAt) - num(right.addedAt) || left.uid.localeCompare(right.uid));
  const favoriteOrderIndexAtStart = favoriteOrder.findIndex(item => item.uid === track.uid);
  const favoriteAtStart = favoriteOrderIndexAtStart >= 0;
  const key = listenActiveKey(playerId, deviceId);
  for (let attempt = 0; attempt < 10; attempt++) {
    let row = await kvGet(key);
    const current = normalizeListenSession(payload(row));
    if (row && current.status === 'active' && current.trackUid === track.uid && current.deviceId === deviceId && now() - current.lastHeartbeatAt < CFG.listenHeartbeatMaxGapMs) {
      const logical = await syncLogicalListenSession(current);
      return { ok: true, duplicate: true, shadow: CFG.listeningReceiptsShadow, playback: publicPlaybackState(fenced.state, deviceId), logical: publicLogicalListen(logical), session: publicListenSession(current) };
    }
    const at = now();
    const session = normalizeListenSession({
      version: LISTEN_RECEIPT_VERSION,
      playerId,
      sessionId: rid('listen'),
      deviceId,
      logicalSessionId: fenced.state.logicalSessionId,
      ownerEpoch: fenced.state.ownerEpoch,
      fencingTokenHash: fenced.state.fencingTokenHash,
      trackUid: track.uid,
      trackVersion: track.trackVersion,
      album: track.album,
      duration: track.duration,
      variant: body.variant || 'audio',
      contextVersion: listenContextVersion(body, timezonePolicy),
      quality: body.quality || '',
      accountTimezone: timezonePolicy.zone,
      accountTimezoneRevision: timezonePolicy.revision,
      timezoneOffsetMin: body.timezoneOffsetMin,
      shuffle: body.shuffle === true,
      favoritesOnly: body.favoritesOnly === true,
      favoriteAtStart,
      favoriteRevisionAtStart: favoriteState.revision,
      favoriteOrderIndexAtStart,
      favoriteOrderSizeAtStart: favoriteOrder.length,
      continuousObservedMs: 0,
      continuityBroken: false,
      status: 'active',
      startedAt: at,
      lastHeartbeatAt: at,
      startedPosition: Math.max(0, Math.min(track.duration, num(body.position))),
      lastPosition: Math.max(0, Math.min(track.duration, num(body.position))),
      observedMs: 0,
      acceptedHeartbeats: 0,
      rejectedHeartbeats: 0,
      visibility: sanitizeId(body.visibility, 20),
      platform: sanitizeId(body.platform, 30),
      updatedAt: at
    });
    if (!row) {
      try {
        await kvInsert({ pk: key, type: 'listenActive', owner: playerId, expiresAt: at + LISTEN_ACTIVE_RETENTION_MS, data: session });
        await persistListenSession(session);
        const logical = await syncLogicalListenSession(session);
        return { ok: true, duplicate: false, shadow: CFG.listeningReceiptsShadow, playback: publicPlaybackState(fenced.state, deviceId), logical: publicLogicalListen(logical), session: publicListenSession(session) };
      } catch {
        continue;
      }
    }
    if (current.status === 'active') {
      await persistListenSession({ ...current, status: 'replaced', completedAt: at, completionReason: 'replaced', updatedAt: at }).catch(() => null);
    }
    if (!(await kvCompareAndPut({ row, type: 'listenActive', owner: playerId, expiresAt: at + LISTEN_ACTIVE_RETENTION_MS, data: session }))) {
      continue;
    }
    await persistListenSession(session);
    const logical = await syncLogicalListenSession(session);
    return { ok: true, duplicate: false, shadow: CFG.listeningReceiptsShadow, playback: publicPlaybackState(fenced.state, deviceId), logical: publicLogicalListen(logical), session: publicListenSession(session) };
  }
  throw new Error('listen_session_start_conflict');
}
async function actionListenSessionHeartbeat(event, body) {
  const fenced = await requirePlaybackFence(event, body, { includeListenActive: true });
  const { playerId } = fenced.auth;
  const sessionId = sanitizeId(body.sessionId, 120);
  if (!sessionId) {
    throw new Error('listen_session_required');
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const resolved = await resolveListenSessionRow(playerId, sessionId, body.deviceId, attempt === 0 ? fenced.listenActiveRows : null);
    const { row, session } = resolved;
    if (!resolved.active || !row || session.sessionId !== sessionId || session.status !== 'active') {
      throw new Error('listen_session_not_active');
    }
    if (session.ownerEpoch !== fenced.state.ownerEpoch || session.fencingTokenHash !== fenced.state.fencingTokenHash || session.deviceId !== fenced.auth.deviceId) {
      throw new Error('playback_owner_changed');
    }
    if (now() - session.startedAt > CFG.listenSessionMaxMs) {
      throw new Error('listen_session_expired');
    }
    const observation = applyListenObservation(session, body);
    if (observation.throttled) {
      return { ok: true, throttled: true, accepted: false, shadow: CFG.listeningReceiptsShadow, session: publicListenSession(session) };
    }
    if (!(await kvCompareAndPut({ row, type: 'listenActive', owner: playerId, expiresAt: now() + LISTEN_ACTIVE_RETENTION_MS, data: observation.session }))) {
      continue;
    }
    const playback = await renewPlaybackFence(fenced.auth, body, observation.session.lastPosition, fenced.row);
    const appliedTime = await applyVerifiedListenTimeProgress(observation.session);
    const previousTotalSec = Math.floor(appliedTime.previousTotalListenMs / 1000);
    const currentTotalSec = appliedTime.progress.totalSec;
    const crossedTimeReward = buildTimeRewards(currentTotalSec).some(reward => reward.target > previousTotalSec && reward.target <= currentTotalSec);
    const rewards = crossedTimeReward ? await reconcileAchievementRewards(playerId, appliedTime.progress, { metrics: ['totalSec'] }) : { grants: [], wallet: null };
    const loyalty = observation.accepted === true && appliedTime.creditedMs > 0 && observation.session.acceptedHeartbeats === 1 ? await applyLoyaltyActivity(playerId, { activityId: `loyalty:listen:${observation.session.sessionId}`, kind: 'listening', deviceId: observation.session.deviceId }) : null;
    return {
      ok: true,
      throttled: false,
      accepted: observation.accepted,
      creditedMs: appliedTime.creditedMs,
      shadow: CFG.listeningReceiptsShadow,
      rewardsEnabled: !CFG.listeningReceiptsShadow,
      rewards: rewards.grants,
      loyaltyRewards: loyalty?.loyaltyRewards || [],
      loyalty: loyalty?.loyalty || null,
      wallet: loyalty?.wallet ? publicShardWallet(loyalty.wallet) : rewards.wallet ? publicShardWallet(rewards.wallet) : null,
      progress: publicAchievementProgressCompact(appliedTime.progress),
      playback: publicPlaybackState(playback, fenced.auth.deviceId),
      logical: null,
      session: publicListenSession(observation.session)
    };
  }
  throw new Error('listen_heartbeat_conflict');
}
async function actionListenSessionComplete(event, body) {
  const { auth, listenActiveRows } = await readPlaybackAuthRows(event, body, { includeListenActive: true });
  const { playerId } = auth;
  const sessionId = sanitizeId(body.sessionId, 120);
  if (!sessionId) {
    throw new Error('listen_session_required');
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const resolved = await resolveListenSessionRow(playerId, sessionId, body.deviceId, attempt === 0 ? listenActiveRows : null);
    const row = resolved.row;
    const current = resolved.session;
    const useActive = resolved.active;
    if (!row || current.playerId !== playerId || current.sessionId !== sessionId) {
      throw new Error('listen_session_not_found');
    }
    const suppliedEpoch = Math.max(0, Math.floor(num(body.ownerEpoch)));
    const suppliedToken = safe(body.fencingToken);
    if (current.deviceId !== auth.deviceId || !suppliedEpoch || current.ownerEpoch !== suppliedEpoch || !suppliedToken || current.fencingTokenHash !== hash(suppliedToken)) {
      throw new Error('playback_owner_changed');
    }
    if (current.status === 'completed') {
      const finalized = await finalizeListenSession(current);
      const loyalty = finalized.receipt.valid === true ? await applyLoyaltyActivity(playerId, { activityId: `loyalty:listen:${sessionId}`, kind: 'listening', deviceId: current.deviceId }) : null;
      return {
        ok: true,
        duplicate: true,
        shadow: CFG.listeningReceiptsShadow,
        rewardsEnabled: !CFG.listeningReceiptsShadow,
        rewardChannels: publicRewardChannels(),
        receipt: finalized.receipt,
        segmentReceipt: finalized.segmentReceipt || null,
        logical: finalized.logical || null,
        rewards: finalized.rewards?.grants || [],
        loyaltyRewards: loyalty?.loyaltyRewards || [],
        loyalty: loyalty?.loyalty || null,
        wallet: loyalty?.wallet ? publicShardWallet(loyalty.wallet) : finalized.rewards?.wallet ? publicShardWallet(finalized.rewards.wallet) : null,
        progress: publicAchievementProgress(finalized.progress)
      };
    }
    if (!['active', 'replaced'].includes(current.status)) {
      throw new Error('listen_session_not_completable');
    }
    const at = now();
    const observation = applyListenObservation(current, body, { completed: true, at });
    const receiptId = `lr_${hash([playerId, sessionId, at].join(':')).slice(0, 28)}`;
    const completed = normalizeListenSession({ ...observation.session, status: 'completed', completedAt: at, completionReason: sanitizeId(body.reason || 'unknown', 40), receiptId, updatedAt: at });
    const changed = await kvCompareAndPut({
      row,
      type: useActive ? 'listenActive' : 'listenSession',
      owner: playerId,
      expiresAt: useActive ? at + LISTEN_ACTIVE_RETENTION_MS : num(row.expires_at) || at + LISTEN_SESSION_RETENTION_MS,
      data: completed
    });
    if (!changed) continue;
    if (useActive) {
      await persistListenSession(completed);
    }
    const finalized = await finalizeListenSession(completed);
    if (useActive) await kvDeleteIfPayload(listenActiveKey(playerId, completed.deviceId), JSON.stringify(completed)).catch(() => null);
    const loyalty = finalized.receipt.valid === true ? await applyLoyaltyActivity(playerId, { activityId: `loyalty:listen:${sessionId}`, kind: 'listening', deviceId: completed.deviceId }) : null;
    return {
      ok: true,
      duplicate: false,
      acceptedFinalObservation: observation.accepted === true,
      shadow: CFG.listeningReceiptsShadow,
      rewardsEnabled: !CFG.listeningReceiptsShadow,
      rewardChannels: publicRewardChannels(),
      receipt: finalized.receipt,
      segmentReceipt: finalized.segmentReceipt || null,
      logical: finalized.logical || null,
      rewards: finalized.rewards?.grants || [],
      loyaltyRewards: loyalty?.loyaltyRewards || [],
      loyalty: loyalty?.loyalty || null,
      wallet: loyalty?.wallet ? publicShardWallet(loyalty.wallet) : finalized.rewards?.wallet ? publicShardWallet(finalized.rewards.wallet) : null,
      progress: publicAchievementProgress(finalized.progress)
    };
  }
  throw new Error('listen_session_complete_conflict');
}
const SLEEP_TIMER_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const SLEEP_TIMER_MAX_MINUTES = 720;
const SLEEP_TIMER_EARLY_TOLERANCE_MS = 5000;
const SLEEP_TIMER_COMPLETION_GRACE_MS = 5 * 60 * 1000;
function sleepTimerKey(playerId, timerId) {
  return ['sleepTimer', sanitizeId(playerId, 96), sanitizeId(timerId, 120)].join(':');
}
function sleepTimerActiveKey(playerId, deviceId) {
  return ['sleepTimerActive', sanitizeId(playerId, 96), sanitizeId(deviceId, 120)].join(':');
}
function normalizeSleepTimer(raw = {}) {
  return {
    version: 1,
    timerId: sanitizeId(raw.timerId, 120),
    playerId: sanitizeId(raw.playerId, 96),
    deviceId: sanitizeId(raw.deviceId, 120),
    status: sanitizeId(raw.status || 'active', 30),
    requestedMinutes: Math.max(1, Math.min(SLEEP_TIMER_MAX_MINUTES, Math.floor(num(raw.requestedMinutes, 1)))),
    startedAt: Math.max(0, num(raw.startedAt)),
    deadlineAt: Math.max(0, num(raw.deadlineAt)),
    completedAt: Math.max(0, num(raw.completedAt)),
    canceledAt: Math.max(0, num(raw.canceledAt)),
    cancelReason: sanitizeId(raw.cancelReason, 40),
    baselineSessionId: sanitizeId(raw.baselineSessionId, 120),
    baselineObservedSec: Math.max(0, Math.floor(num(raw.baselineObservedSec))),
    observedListeningSec: Math.max(0, Math.floor(num(raw.observedListeningSec))),
    receiptId: sanitizeId(raw.receiptId, 160),
    updatedAt: Math.max(0, num(raw.updatedAt))
  };
}
async function cancelStoredSleepTimer(timer, reason = 'replaced') {
  const current = normalizeSleepTimer(timer);
  if (!current.timerId || current.status !== 'active') {
    return current;
  }
  const canceledAt = now();
  const next = normalizeSleepTimer({ ...current, status: 'canceled', canceledAt, cancelReason: sanitizeId(reason, 40), updatedAt: canceledAt });
  await kvPut({ pk: sleepTimerKey(next.playerId, next.timerId), type: 'sleepTimer', owner: next.playerId, expiresAt: next.deadlineAt + SLEEP_TIMER_RETENTION_MS, data: next });
  const pointerKey = sleepTimerActiveKey(next.playerId, next.deviceId);
  const pointer = payload(await kvGet(pointerKey));
  if (pointer?.timerId === next.timerId) {
    await kvDelete(pointerKey).catch(() => null);
  }
  return next;
}
async function getSleepTimerObservedSeconds(timerRaw) {
  const timer = normalizeSleepTimer(timerRaw);
  const rows = await kvPrefix(`listenReceipt:${timer.playerId}:`, LISTEN_PROGRESS_RECEIPT_LIMIT);
  let total = 0;
  let baselineReceiptFound = false;
  rows
    .map(payload)
    .filter(receipt => receipt?.deviceId === timer.deviceId && num(receipt.completedAt) >= timer.startedAt && num(receipt.completedAt) <= timer.deadlineAt + SLEEP_TIMER_COMPLETION_GRACE_MS)
    .forEach(receipt => {
      const observed = Math.max(0, Math.floor(num(receipt.observedSec)));
      if (receipt.sessionId === timer.baselineSessionId) {
        baselineReceiptFound = true;
        total += Math.max(0, observed - timer.baselineObservedSec);
        return;
      }
      if (num(receipt.startedAt) >= timer.startedAt) {
        total += observed;
      }
    });
  if (!baselineReceiptFound && timer.baselineSessionId) {
    const resolved = await resolveListenSessionRow(timer.playerId, timer.baselineSessionId, timer.deviceId);
    const session = resolved.session;
    if (resolved.row && session.deviceId === timer.deviceId && session.status === 'active') {
      total += Math.max(0, Math.floor(session.observedMs / 1000) - timer.baselineObservedSec);
    }
  }
  return total;
}
async function actionSleepTimerStart(event, body) {
  const { playerId } = await requirePlayer(event, body);
  await enforceRateLimit({ scope: 'sleep_timer_start', actor: playerId, limit: 30, windowMs: 60 * 60 * 1000 });
  const timerId = sanitizeId(body.timerId, 120);
  const deviceId = sanitizeId(body.deviceId, 120);
  const requestedMinutes = Math.floor(num(body.requestedMinutes));
  if (!timerId || !deviceId) {
    throw new Error('sleep_timer_identity_required');
  }
  if (requestedMinutes < 1 || requestedMinutes > SLEEP_TIMER_MAX_MINUTES) {
    throw new Error('sleep_timer_duration_invalid');
  }
  const existingRow = await kvGet(sleepTimerKey(playerId, timerId));
  const existing = normalizeSleepTimer(payload(existingRow));
  if (existingRow && existing.playerId === playerId) {
    return { ok: true, duplicate: true, timer: existing };
  }
  const activePointer = payload(await kvGet(sleepTimerActiveKey(playerId, deviceId)));
  if (activePointer?.timerId) {
    const previous = normalizeSleepTimer(payload(await kvGet(sleepTimerKey(playerId, activePointer.timerId))));
    await cancelStoredSleepTimer(previous, 'replaced').catch(() => null);
  }
  const activeSession = normalizeListenSession(payload(await kvGet(listenActiveKey(playerId, deviceId))));
  const startedAt = now();
  const deadlineAt = startedAt + requestedMinutes * 60000;
  const timer = normalizeSleepTimer({
    timerId,
    playerId,
    deviceId,
    status: 'active',
    requestedMinutes,
    startedAt,
    deadlineAt,
    baselineSessionId: activeSession.status === 'active' ? activeSession.sessionId : '',
    baselineObservedSec: activeSession.status === 'active' ? Math.floor(activeSession.observedMs / 1000) : 0,
    updatedAt: startedAt
  });
  await kvPut({ pk: sleepTimerKey(playerId, timerId), type: 'sleepTimer', owner: playerId, expiresAt: deadlineAt + SLEEP_TIMER_RETENTION_MS, data: timer });
  await kvPut({ pk: sleepTimerActiveKey(playerId, deviceId), type: 'sleepTimerActive', owner: playerId, expiresAt: deadlineAt + SLEEP_TIMER_RETENTION_MS, data: { timerId, playerId, deviceId, deadlineAt, updatedAt: startedAt } });
  return { ok: true, duplicate: false, shadow: CFG.featureRewardsShadow, timer };
}
async function actionSleepTimerCancel(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const timerId = sanitizeId(body.timerId, 120);
  const deviceId = sanitizeId(body.deviceId, 120);
  if (!timerId || !deviceId) {
    throw new Error('sleep_timer_identity_required');
  }
  const row = await kvGet(sleepTimerKey(playerId, timerId));
  const timer = normalizeSleepTimer(payload(row));
  if (!row) {
    return { ok: true, canceled: false, reason: 'sleep_timer_not_found' };
  }
  if (timer.playerId !== playerId || timer.deviceId !== deviceId) {
    throw new Error('sleep_timer_identity_mismatch');
  }
  if (timer.status !== 'active') {
    return { ok: true, duplicate: true, canceled: timer.status === 'canceled', timer };
  }
  const canceled = await cancelStoredSleepTimer(timer, body.reason || 'user_cancel');
  return { ok: true, duplicate: false, canceled: true, timer: canceled };
}
async function actionSleepTimerComplete(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const timerId = sanitizeId(body.timerId, 120);
  const deviceId = sanitizeId(body.deviceId, 120);
  if (!timerId || !deviceId) {
    throw new Error('sleep_timer_identity_required');
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const row = await kvGet(sleepTimerKey(playerId, timerId));
    const timer = normalizeSleepTimer(payload(row));
    if (!row) {
      throw new Error('sleep_timer_not_found');
    }
    if (timer.playerId !== playerId || timer.deviceId !== deviceId) {
      throw new Error('sleep_timer_identity_mismatch');
    }
    if (timer.status === 'completed') {
      const progress = normalizeAchievementProgress(payload(await kvGet(achievementProgressKey(playerId))), playerId);
      const rewards = await reconcileAchievementRewards(playerId, progress);
      return { ok: true, duplicate: true, receiptId: timer.receiptId, timer, shadow: CFG.featureRewardsShadow, rewardsEnabled: !CFG.featureRewardsShadow, rewards: rewards.grants, wallet: publicShardWallet(rewards.wallet), progress: publicAchievementProgress(progress) };
    }
    if (timer.status !== 'active') {
      throw new Error('sleep_timer_not_completable');
    }
    const completionAt = now();
    if (completionAt < timer.deadlineAt - SLEEP_TIMER_EARLY_TOLERANCE_MS) {
      const error = new Error('sleep_timer_not_due');
      error.httpStatus = 409;
      throw error;
    }
    if (completionAt > timer.deadlineAt + SLEEP_TIMER_COMPLETION_GRACE_MS) {
      const expired = normalizeSleepTimer({ ...timer, status: 'expired', completedAt: completionAt, updatedAt: completionAt });
      await kvCompareAndPut({ row, type: 'sleepTimer', owner: playerId, expiresAt: timer.deadlineAt + SLEEP_TIMER_RETENTION_MS, data: expired }).catch(() => false);
      const error = new Error('sleep_timer_completion_expired');
      error.httpStatus = 410;
      throw error;
    }
    const observedListeningSec = await getSleepTimerObservedSeconds(timer);
    const requiredObservedSec = Math.max(LISTEN_VALID_MIN_SEC, Math.floor(timer.requestedMinutes * 60 * 0.5));
    if (observedListeningSec < requiredObservedSec) {
      const error = new Error('sleep_timer_observation_insufficient');
      error.httpStatus = 409;
      throw error;
    }
    const receiptId = `sleep_${hash([playerId, timerId].join(':')).slice(0, 40)}`;
    const completedAt = now();
    const completed = normalizeSleepTimer({ ...timer, status: 'completed', completedAt, observedListeningSec, receiptId, updatedAt: completedAt });
    if (!(await kvCompareAndPut({ row, type: 'sleepTimer', owner: playerId, expiresAt: timer.deadlineAt + SLEEP_TIMER_RETENTION_MS, data: completed }))) {
      continue;
    }
    const pointerKey = sleepTimerActiveKey(playerId, deviceId);
    const pointer = payload(await kvGet(pointerKey));
    if (pointer?.timerId === timerId) {
      await kvDelete(pointerKey).catch(() => null);
    }
    const applied = await applyVerifiedFeatureProgress(playerId, { receiptId, field: 'sleepTimerTriggers', increment: 1 });
    const rewards = await reconcileAchievementRewards(playerId, applied.progress);
    return {
      ok: true,
      duplicate: applied.duplicate,
      receiptId,
      timer: completed,
      requiredObservedSec,
      observedListeningSec,
      shadow: CFG.featureRewardsShadow,
      rewardsEnabled: !CFG.featureRewardsShadow,
      rewards: rewards.grants,
      wallet: publicShardWallet(rewards.wallet),
      progress: publicAchievementProgress(applied.progress)
    };
  }
  throw new Error('sleep_timer_complete_conflict');
}
const PWA_INTENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PWA_INTENT_MIN_AGE_MS = 1500;
function pwaInstallIntentKey(playerId, deviceId) {
  return ['pwaInstallIntent', sanitizeId(playerId, 96), sanitizeId(deviceId, 120)].join(':');
}
function normalizePwaInstallIntent(raw = {}) {
  return {
    version: 1,
    intentId: sanitizeId(raw.intentId, 120),
    playerId: sanitizeId(raw.playerId, 96),
    deviceId: sanitizeId(raw.deviceId, 120),
    platform: sanitizeId(raw.platform, 30),
    status: sanitizeId(raw.status || 'active', 30),
    challengeHash: safe(raw.challengeHash).slice(0, 64),
    createdAt: Math.max(0, num(raw.createdAt)),
    expiresAt: Math.max(0, num(raw.expiresAt)),
    completedAt: Math.max(0, num(raw.completedAt)),
    receiptId: sanitizeId(raw.receiptId, 160),
    updatedAt: Math.max(0, num(raw.updatedAt))
  };
}
async function actionPwaInstallIntent(event, body) {
  const { playerId } = await requirePlayer(event, body);
  await enforceRateLimit({ scope: 'pwa_install_intent', actor: playerId, limit: 20, windowMs: 24 * 60 * 60 * 1000 });
  const deviceId = sanitizeId(body.deviceId, 120);
  const platform = sanitizeId(body.platform || 'web', 30);
  const launchMode = sanitizeId(body.launchMode, 30);
  if (!deviceId) {
    throw new Error('pwa_device_required');
  }
  if (launchMode !== 'browser') {
    throw new Error('pwa_intent_browser_required');
  }
  const progress = normalizeAchievementProgress(payload(await kvGet(achievementProgressKey(playerId))), playerId);
  if (progress.pwaInstalled >= 1) {
    return { ok: true, alreadyCompleted: true, shadow: CFG.featureRewardsShadow, rewardsEnabled: !CFG.featureRewardsShadow, progress: publicAchievementProgress(progress) };
  }
  const key = pwaInstallIntentKey(playerId, deviceId);
  const old = normalizePwaInstallIntent(payload(await kvGet(key)));
  if (old.status === 'active' && old.expiresAt > now()) {
    // Challenge намеренно не восстанавливается из hash.
    // Повторный клик создаёт новый intent.
    await kvDelete(key).catch(() => null);
  }
  const createdAt = now();
  const challenge = base64url(crypto.randomBytes(24));
  const intent = normalizePwaInstallIntent({ intentId: rid('pwa'), playerId, deviceId, platform, status: 'active', challengeHash: hash(challenge), createdAt, expiresAt: createdAt + PWA_INTENT_TTL_MS, updatedAt: createdAt });
  await kvPut({ pk: key, type: 'pwaInstallIntent', owner: playerId, expiresAt: intent.expiresAt, data: intent });
  return { ok: true, alreadyCompleted: false, intentId: intent.intentId, challenge, expiresAt: intent.expiresAt, shadow: CFG.featureRewardsShadow, rewardsEnabled: !CFG.featureRewardsShadow };
}
async function actionPwaLaunchVerify(event, body) {
  const { playerId } = await requirePlayer(event, body);
  await enforceRateLimit({ scope: 'pwa_launch_verify', actor: playerId, limit: 30, windowMs: 24 * 60 * 60 * 1000 });
  const deviceId = sanitizeId(body.deviceId, 120);
  const intentId = sanitizeId(body.intentId, 120);
  const challenge = safe(body.challenge);
  const launchMode = sanitizeId(body.launchMode, 30);
  if (!deviceId || !intentId || !challenge) {
    throw new Error('pwa_verification_required');
  }
  if (launchMode !== 'standalone') {
    throw new Error('pwa_standalone_required');
  }
  const key = pwaInstallIntentKey(playerId, deviceId);
  for (let attempt = 0; attempt < 10; attempt++) {
    const row = await kvGet(key);
    const intent = normalizePwaInstallIntent(payload(row));
    if (!row || intent.intentId !== intentId) {
      throw new Error('pwa_intent_not_found');
    }
    if (intent.challengeHash !== hash(challenge) || intent.playerId !== playerId || intent.deviceId !== deviceId) {
      throw new Error('pwa_intent_mismatch');
    }
    if (intent.expiresAt <= now() || now() - intent.createdAt < PWA_INTENT_MIN_AGE_MS) {
      throw new Error('pwa_intent_expired');
    }
    const receiptId = intent.receiptId || `pwa_${hash([playerId, intent.intentId, deviceId].join(':')).slice(0, 40)}`;
    if (intent.status !== 'completed') {
      const completedAt = now();
      const completed = normalizePwaInstallIntent({ ...intent, status: 'completed', completedAt, receiptId, updatedAt: completedAt });
      if (!(await kvCompareAndPut({ row, type: 'pwaInstallIntent', owner: playerId, expiresAt: intent.expiresAt, data: completed }))) {
        continue;
      }
    }
    const applied = await applyVerifiedFeatureProgress(playerId, { receiptId, field: 'pwaInstalled', value: 1 });
    const rewards = await reconcileAchievementRewards(playerId, applied.progress);
    return { ok: true, duplicate: applied.duplicate, receiptId, shadow: CFG.featureRewardsShadow, rewardsEnabled: !CFG.featureRewardsShadow, rewards: rewards.grants, wallet: publicShardWallet(rewards.wallet), progress: publicAchievementProgress(applied.progress) };
  }
  throw new Error('pwa_verification_conflict');
}
async function actionMusicFeatureUse(event, body) {
  const fenced = await requirePlaybackFence(event, body);
  const { playerId, deviceId } = fenced.auth;
  await enforceRateLimit({ scope: 'music_feature_use', actor: playerId, limit: 60, windowMs: 60 * 60 * 1000 });
  const feature = sanitizeId(body.feature, 40);
  const sessionId = sanitizeId(body.sessionId, 120);
  const trackUid = sanitizeId(body.trackUid, 160);
  if (feature !== 'lyrics') throw new Error('music_feature_not_supported');
  if (!sessionId || !trackUid) throw new Error('music_feature_session_required');
  const resolved = await resolveListenSessionRow(playerId, sessionId, deviceId);
  const session = resolved.session;
  if (!resolved.active || !resolved.row || session.playerId !== playerId || session.sessionId !== sessionId || session.trackUid !== trackUid || session.status !== 'active') throw new Error('music_feature_session_mismatch');
  if (session.ownerEpoch !== fenced.state.ownerEpoch || session.fencingTokenHash !== fenced.state.fencingTokenHash || session.deviceId !== deviceId) throw new Error('playback_owner_changed');
  if (session.acceptedHeartbeats < 1 || session.observedMs < 5000) {
    const error = new Error('music_feature_observation_required');
    error.httpStatus = 409;
    throw error;
  }
  const receiptId = `feature_${hash([playerId, sessionId, feature].join(':')).slice(0, 40)}`;
  const applied = await applyVerifiedFeatureProgress(playerId, { receiptId, field: 'lyricsUsed', value: 1 });
  const [rewards, loyalty] = await Promise.all([reconcileAchievementRewards(playerId, applied.progress), applyLoyaltyActivity(playerId, { activityId: `loyalty:${receiptId}`, kind: 'feature', deviceId })]);
  return { ok: true, duplicate: applied.duplicate, feature, receiptId, shadow: CFG.featureRewardsShadow, rewardsEnabled: !CFG.featureRewardsShadow, rewards: rewards.grants, loyaltyRewards: loyalty.loyaltyRewards, loyalty: loyalty.loyalty, wallet: publicShardWallet(loyalty.wallet || rewards.wallet), progress: publicAchievementProgress(applied.progress) };
}

async function actionAchievementRewardStatus(event, body) {
  const auth = await requirePlayer(event, body);
  const { playerId } = auth;
  const playback = normalizePlaybackState(payload(await kvGet(playbackStateKey(playerId))), playerId);
  const activeRow = playback.ownerDeviceId ? await kvGet(listenActiveKey(playerId, playback.ownerDeviceId)) : null;
  const active = normalizeListenSession(payload(activeRow));
  const progress = normalizeAchievementProgress(payload(await kvGet(achievementProgressKey(playerId))), playerId);
  const favoriteState = normalizeFavoriteState(payload(await kvGet(favoriteStateKey(playerId))), playerId);
  const storedWallet = normalizeShardWallet(payload(await kvGet(walletKey(playerId))), playerId);
  const [rewards, loyalty] = await Promise.all([
    reconcileAchievementRewards(playerId, progress).catch(error => ({ enabled: false, grants: [], wallet: storedWallet, error: safe(error?.message) })),
    getLoyaltyStatus(playerId).catch(error => ({ loyalty: publicLoyaltyState(normalizeLoyaltyState({}, playerId)), loyaltyRewards: [], wallet: storedWallet, error: safe(error?.message) }))
  ]);
  return {
    ok: true,
    shadow: CFG.listeningReceiptsShadow,
    rewardsEnabled: !CFG.listeningReceiptsShadow,
    rewardChannels: publicRewardChannels(),
    currency: { code: 'shards', symbol: '♦', rewardPolicy: 'server_catalog', legacyNominalMigrated: true },
    catalog: { configured: LISTEN_TRACK_CATALOG.size > 0, tracks: LISTEN_TRACK_CATALOG.size, rewards: achievementRewardCatalog(progress).length, rewardItems: publicAchievementRewardItems({ playerId, progress, favoriteState, wallet: rewards.wallet }) },
    activeSession: activeRow && active.playerId === playerId && active.status === 'active' ? publicListenSession(active) : null,
    playback: publicPlaybackState(playback, auth.deviceId),
    grants: rewards.grants,
    warnings: [safe(rewards.error), safe(loyalty.error)].filter(Boolean),
    loyaltyRewards: loyalty.loyaltyRewards,
    loyalty: loyalty.loyalty,
    wallet: publicShardWallet(loyalty.wallet || rewards.wallet),
    favorites: { shadow: CFG.favoriteRewardsShadow, rewardsEnabled: !CFG.favoriteRewardsShadow, state: publicFavoriteState(favoriteState) },
    progress: publicAchievementProgress(progress)
  };
}
const SHARD_WALLET_VERSION = 1;
const REGISTRATION_SHARD_REWARD = 100;
const SHARD_AVATAR_CATALOG = Object.freeze([Object.freeze({ id: 'avatar_dragon', avatar: '🐉', title: 'Дракон Витрины', price: 100 }), Object.freeze({ id: 'avatar_planet', avatar: '🪐', title: 'Осколок Вселенной', price: 500 }), Object.freeze({ id: 'avatar_crown', avatar: '👑', title: 'Корона Башни', price: 1000 })]);
const AVATAR_REFUND_MS = 60 * 60 * 1000;
const AVATAR_QUOTE_MS = 15 * 60 * 1000;
function normalizeAvatarPurchases(raw = {}) {
  return Object.fromEntries(SHARD_AVATAR_CATALOG.filter(item => raw?.[item.id] && typeof raw[item.id] === 'object').map(item => {
    const value = raw[item.id];
    return [item.id, { purchaseId: sanitizeId(value.purchaseId, 120), amount: Math.max(0, Math.floor(num(value.amount))), at: Math.max(0, num(value.at)), refundedAt: Math.max(0, num(value.refundedAt)), generation: Math.max(0, Math.floor(num(value.generation))) }];
  }));
}
function avatarQuote(playerId, item, generation, expiresAt) {
  return hmac(['avatar', playerId, item.id, item.price, generation, expiresAt].join(':'));
}
function publicAvatarCatalog(wallet, at) {
  const expiresAt = at + AVATAR_QUOTE_MS;
  return SHARD_AVATAR_CATALOG.map(item => {
    const generation = wallet.avatarPurchases[item.id]?.generation || 0;
    return { ...item, expiresAt, generation, quote: avatarQuote(wallet.playerId, item, generation, expiresAt) };
  });
}
function walletKey(playerId) {
  return `wallet:${sanitizeId(playerId, 96)}`;
}
function normalizeShardWallet(raw, playerId) {
  const wallet = raw && typeof raw === 'object' ? raw : {};
  const locks = Object.fromEntries(
    Object.entries(wallet.locks && typeof wallet.locks === 'object' ? wallet.locks : {})
      .map(([matchId, amount]) => [sanitizeId(matchId, 120), Math.max(0, Math.floor(num(amount)))])
      .filter(([matchId, amount]) => matchId && amount > 0)
      .slice(-100)
  );
  const operations = Object.fromEntries(
    Object.entries(wallet.operations && typeof wallet.operations === 'object' ? wallet.operations : {})
      .map(([operationId, operation]) => [sanitizeId(operationId, 180), { kind: sanitizeId(operation?.kind, 30), matchId: sanitizeId(operation?.matchId, 120), amount: Math.max(0, Math.floor(num(operation?.amount))), at: num(operation?.at), ...(typeof operation?.delta === 'number' && Number.isFinite(operation.delta) ? { delta: operation.delta } : {}) }])
      .filter(([operationId]) => operationId)
      .sort((a, b) => num(a[1]?.at) - num(b[1]?.at))
      .slice(-300)
  );
  const grantIds = [
    ...new Set(
      [
        ...(Array.isArray(wallet.grantIds) ? wallet.grantIds : []),
        ...Object.entries(operations)
          .filter(([, operation]) => operation?.kind === 'grant' || operation?.kind === 'achievement_grant')
          .map(([operationId]) => operationId)
      ]
        .map(operationId => sanitizeId(operationId, 180))
        .filter(Boolean)
    )
  ];
  const lockedByRecords = Object.values(locks).reduce((sum, amount) => sum + amount, 0);
  return {
    version: SHARD_WALLET_VERSION,
    playerId: sanitizeId(playerId, 96),
    balance: Math.max(0, Math.floor(num(wallet.balance))),
    locked: Math.max(lockedByRecords, Math.max(0, Math.floor(num(wallet.locked)))),
    locks,
    operations,
    grantIds,
    earned: Math.max(0, Math.floor(num(wallet.earned))),
    spent: Math.max(0, Math.floor(num(wallet.spent))),
    avatarPurchases: normalizeAvatarPurchases(wallet.avatarPurchases),
    purchasedAvatarIds: [...new Set((Array.isArray(wallet.purchasedAvatarIds) ? wallet.purchasedAvatarIds : []).map(value => sanitizeId(value, 80)).filter(Boolean))].slice(0, 100),
    purchaseIds: [...new Set((Array.isArray(wallet.purchaseIds) ? wallet.purchaseIds : []).map(value => sanitizeId(value, 120)).filter(Boolean))].slice(-100),
    createdAt: num(wallet.createdAt) || now(),
    updatedAt: num(wallet.updatedAt) || now()
  };
}
function publicWalletHistory(wallet) {
  const entries = Object.entries(wallet.operations).map(([id, operation]) => ({ id, ...operation }));
  for (const [itemId, purchase] of Object.entries(wallet.avatarPurchases)) {
    const id = `purchase:${purchase.purchaseId}`;
    if (!entries.some(entry => entry.id === id)) entries.push({ id, kind: 'avatar_purchase', matchId: itemId, amount: purchase.amount, at: purchase.at });
    const refundId = `refund:${purchase.purchaseId}`;
    if (purchase.refundedAt && !entries.some(entry => entry.id === refundId)) entries.push({ id: refundId, kind: 'avatar_refund', matchId: itemId, amount: purchase.amount, at: purchase.refundedAt });
  }
  return entries.sort((a, b) => b.at - a.at).slice(0, 300);
}
function publicShardWallet(wallet, { details = false } = {}) {
  const normalized = normalizeShardWallet(wallet, wallet?.playerId);
  return {
    available: true,
    ...(details ? {
      catalog: publicAvatarCatalog(normalized, now()),
      history: publicWalletHistory(normalized), historyLimit: 300,
      purchases: Object.entries(normalized.avatarPurchases).map(([itemId, purchase]) => ({ ...purchase, itemId, refundableUntil: purchase.at + AVATAR_REFUND_MS }))
    } : {}),
    version: normalized.version,
    shards: normalized.balance,
    locked: normalized.locked,
    spendable: Math.max(0, normalized.balance - normalized.locked),
    earned: normalized.earned,
    spent: normalized.spent,
    purchasedAvatarIds: normalized.purchasedAvatarIds,
    purchasedAvatars: SHARD_AVATAR_CATALOG.filter(item => normalized.purchasedAvatarIds.includes(item.id)).map(item => ({ id: item.id, avatar: item.avatar, title: item.title })),
    updatedAt: normalized.updatedAt
  };
}
async function getOrCreateShardWallet(playerId) {
  const key = walletKey(playerId);
  let row = await kvGet(key);
  if (row) {
    return { row, wallet: normalizeShardWallet(payload(row), playerId) };
  }
  const wallet = normalizeShardWallet({}, playerId);
  try {
    await kvInsert({ pk: key, type: 'wallet', owner: playerId, data: wallet });
  } catch {
    // Параллельный запрос мог создать wallet первым.
  }
  row = await kvGet(key);
  if (!row) throw new Error('wallet_create_failed');
  return { row, wallet: normalizeShardWallet(payload(row), playerId) };
}
async function ensureRegistrationShardGrant(playerId) {
  const operationId = ['grant', 'registration', sanitizeId(playerId, 96)].join(':');
  for (let attempt = 0; attempt < 10; attempt++) {
    const { row, wallet } = await getOrCreateShardWallet(playerId);
    if (wallet.grantIds?.includes(operationId) || wallet.operations?.[operationId]) {
      return { ok: true, duplicate: true, operationId, amount: REGISTRATION_SHARD_REWARD, wallet };
    }
    const at = now();
    const next = {
      ...wallet,
      balance: wallet.balance + REGISTRATION_SHARD_REWARD,
      earned: wallet.earned + REGISTRATION_SHARD_REWARD,
      grantIds: [...new Set([...(wallet.grantIds || []), operationId])],
      operations: trimWalletOperations({ ...(wallet.operations || {}), [operationId]: { kind: 'grant', matchId: 'registration', amount: REGISTRATION_SHARD_REWARD, at } }),
      updatedAt: Math.max(at, wallet.updatedAt + 1)
    };
    const changed = await kvCompareAndPut({ row, type: 'wallet', owner: playerId, data: next });
    if (!changed) {
      const current = normalizeShardWallet(payload(await kvGet(walletKey(playerId))), playerId);
      if (current.grantIds.includes(operationId)) {
        return { ok: true, duplicate: true, operationId, amount: REGISTRATION_SHARD_REWARD, wallet: current };
      }
      continue;
    }
    return { ok: true, duplicate: false, operationId, amount: REGISTRATION_SHARD_REWARD, wallet: next };
  }
  throw new Error('wallet_registration_grant_conflict');
}
async function applyLoyaltyShardGrant({ playerId, reward }) {
  const item = normalizeLoyaltyReward(reward);
  if (!item || item.amount <= 0) {
    throw new Error('loyalty_reward_invalid');
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const { row, wallet } = await getOrCreateShardWallet(playerId);
    if (wallet.grantIds.includes(item.operationId)) {
      return { ok: true, duplicate: true, ...item, wallet };
    }
    const at = now();
    const next = {
      ...wallet,
      balance: wallet.balance + item.amount,
      earned: wallet.earned + item.amount,
      grantIds: [...new Set([...wallet.grantIds, item.operationId])],
      operations: trimWalletOperations({ ...wallet.operations, [item.operationId]: { kind: 'loyalty_grant', matchId: `${item.kind}:${item.day}`, amount: item.amount, at } }),
      updatedAt: Math.max(at, wallet.updatedAt + 1)
    };
    if (!(await kvCompareAndPut({ row, type: 'wallet', owner: playerId, data: next }))) {
      continue;
    }
    return { ok: true, duplicate: false, ...item, wallet: next };
  }
  throw new Error('loyalty_reward_grant_conflict');
}
function achievementRewardOperationId(playerId, achievementId) {
  return ['grant', 'achievement', sanitizeId(achievementId, 120), sanitizeId(playerId, 96)].join(':');
}
async function applyAchievementShardGrant({ playerId, achievementId, amount, validatorVersion = 1 }) {
  const cleanId = sanitizeId(achievementId, 120);
  const reward = Math.max(0, Math.floor(num(amount)));
  const operationId = achievementRewardOperationId(playerId, cleanId);
  if (!cleanId || !reward) {
    throw new Error('achievement_reward_invalid');
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const { row, wallet } = await getOrCreateShardWallet(playerId);
    if (wallet.grantIds?.includes(operationId)) {
      return { ok: true, duplicate: true, operationId, achievementId: cleanId, amount: reward, wallet };
    }
    const at = now();
    const next = {
      ...wallet,
      balance: wallet.balance + reward,
      earned: wallet.earned + reward,
      grantIds: [...new Set([...(wallet.grantIds || []), operationId])],
      operations: trimWalletOperations({ ...(wallet.operations || {}), [operationId]: { kind: 'achievement_grant', matchId: cleanId, amount: reward, validatorVersion, at } }),
      updatedAt: Math.max(at, wallet.updatedAt + 1)
    };
    if (!(await kvCompareAndPut({ row, type: 'wallet', owner: playerId, data: next }))) {
      continue;
    }
    return { ok: true, duplicate: false, operationId, achievementId: cleanId, amount: reward, wallet: next };
  }
  throw new Error('achievement_reward_grant_conflict');
}
function achievementMetricValue(progress, reward, context = {}) {
  if (reward.metric === 'validPlays') {
    return progress.validPlays;
  }
  if (reward.metric === 'fullPlays') {
    return progress.fullPlays;
  }
  if (reward.metric === 'totalSec') {
    return progress.totalSec;
  }
  if (reward.metric === 'uniqueTracks') {
    return Object.keys(progress.uniqueTracks || {}).length;
  }
  if (reward.metric === 'maxOneTrackFull') {
    return Math.max(0, ...Object.values(progress.perTrackFull || {}));
  }
  if (reward.metric === 'favCount') {
    return favoriteRewardCount(context.favoriteState || {});
  }
  if (reward.metric === 'lyricsUsed') {
    return progress.lyricsUsed;
  }
  if (reward.metric === 'pwaInstalled') {
    return progress.pwaInstalled;
  }
  if (reward.metric === 'sleepTimerTriggers') {
    return progress.sleepTimerTriggers;
  }
  if (reward.metric === 'earlyFullPlays') {
    return progress.earlyFullPlays;
  }
  if (reward.metric === 'nightFullPlays') {
    return progress.nightFullPlays;
  }
  if (reward.metric === 'weekendValidPlays') {
    return progress.weekendValidPlays;
  }
  if (reward.metric === 'shuffleFullPlays') {
    return progress.shuffleFullPlays;
  }
  if (reward.metric === 'exactStart1111') {
    return progress.exactStart1111;
  }
  if (reward.metric === 'favoriteOrderedFullRun') {
    return progress.favoriteOrderedFullRun;
  }
  if (reward.metric === 'favoriteShuffleUniqueRun') {
    return progress.favoriteShuffleUniqueRun;
  }
  if (reward.metric === 'midnightTriple') {
    return progress.midnightTriple;
  }
  if (reward.metric === 'speedRunnerObservedMs') {
    return progress.speedRunnerObservedMs;
  }
  if (reward.metric === 'albumComplete') {
    const tracks = LISTEN_ALBUM_TRACKS.get(reward.album) || [];
    return tracks.length > 0 && tracks.every(uid => num(progress.perTrackFull?.[uid]) > 0) ? 1 : 0;
  }
  return 0;
}
function publicRewardChannels() {
  return {
    listening: { shadow: CFG.listeningReceiptsShadow, rewardsEnabled: !CFG.listeningReceiptsShadow },
    listeningContext: { shadow: CFG.listeningContextRewardsShadow, rewardsEnabled: !CFG.listeningContextRewardsShadow },
    favorite: { shadow: CFG.favoriteRewardsShadow, rewardsEnabled: !CFG.favoriteRewardsShadow },
    feature: { shadow: CFG.featureRewardsShadow, rewardsEnabled: !CFG.featureRewardsShadow }
  };
}
function achievementRewardEnabled(reward) {
  if (reward.channel === 'favorite') {
    return !CFG.favoriteRewardsShadow;
  }
  if (reward.channel === 'listening_context') {
    return !CFG.listeningContextRewardsShadow;
  }
  if (reward.channel === 'feature') {
    return !CFG.featureRewardsShadow;
  }
  return !CFG.listeningReceiptsShadow;
}
function publicAchievementRewardItems({ playerId, progress, favoriteState, wallet }) {
  const grantIds = new Set(Array.isArray(wallet?.grantIds) ? wallet.grantIds : []);
  return achievementRewardCatalog(progress).map(reward => {
    const metricCurrent = achievementMetricValue(progress, reward, { favoriteState });
    const operationId = achievementRewardOperationId(playerId, reward.id);
    const sequential = reward.progression === 'sequential';
    const target = sequential ? Math.max(0, num(reward.displayTarget)) : Math.max(0, num(reward.target));
    const progressOffset = sequential ? Math.max(0, num(reward.progressOffset)) : 0;
    const current = sequential ? Math.max(0, Math.min(target, metricCurrent - progressOffset)) : metricCurrent;
    const operation = wallet?.operations?.[operationId] || null;
    return {
      id: reward.id,
      metric: reward.metric,
      channel: reward.channel || 'listening',
      target,
      current,
      cumulativeTarget: reward.target,
      progressOffset,
      progression: reward.progression || 'cumulative',
      amount: reward.amount,
      album: reward.album || '',
      validatorVersion: reward.validatorVersion,
      eligible: metricCurrent >= reward.target,
      awarded: grantIds.has(operationId),
      awardedAt: num(operation?.at),
      rewardsEnabled: achievementRewardEnabled(reward)
    };
  });
}
async function reconcileAchievementRewards(playerId, progressRaw, { metrics = null } = {}) {
  const progress = normalizeAchievementProgress(progressRaw, playerId);
  const metricFilter = Array.isArray(metrics) ? new Set(metrics.map(value => safe(value)).filter(Boolean)) : null;
  const grants = [];
  let latestWallet = null;
  let favoriteState;
  let knownGrants = new Set();
  for (const reward of achievementRewardCatalog(progress)) {
    if (metricFilter && !metricFilter.has(reward.metric)) {
      continue;
    }
    if (!achievementRewardEnabled(reward)) {
      continue;
    }
    if (knownGrants.has(achievementRewardOperationId(playerId, reward.id))) continue;
    if (reward.metric === 'favCount' && !favoriteState) {
      favoriteState = normalizeFavoriteState(payload(await kvGet(favoriteStateKey(playerId))), playerId);
    }
    if (achievementMetricValue(progress, reward, { favoriteState }) < reward.target) {
      continue;
    }
    const grant = await applyAchievementShardGrant({ playerId, achievementId: reward.id, amount: reward.amount, validatorVersion: reward.validatorVersion });
    latestWallet = grant.wallet;
    knownGrants = new Set(latestWallet.grantIds || []);
    if (!grant.duplicate) {
      grants.push({ achievementId: reward.id, amount: reward.amount, operationId: grant.operationId, validatorVersion: reward.validatorVersion });
    }
  }
  if (!latestWallet) {
    const registration = await ensureRegistrationShardGrant(playerId);
    latestWallet = registration.wallet;
  }
  return { enabled: !CFG.listeningReceiptsShadow || !CFG.listeningContextRewardsShadow || !CFG.favoriteRewardsShadow || !CFG.featureRewardsShadow, grants, wallet: latestWallet };
}
async function actionWalletGet(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const grant = await ensureRegistrationShardGrant(playerId);
  let wallet = grant.wallet;
  const recovery = { checked: 0, refunded: 0, pending: 0 };
  // Bounded by THIS wallet's locks, never a full-room scan. No runner required.
  for (const matchId of Object.keys(wallet.locks || {}).slice(0, 4)) {
    const row = await kvGet(rankedMatchKey(matchId));
    const match = payload(row);
    recovery.checked++;
    if (!row || !match.participants?.includes(playerId)) { recovery.pending++; continue; }
    try {
      if (['aborted', 'disputed', 'refunded'].includes(match.status)) {
        await reconcileRankedEconomy(match); recovery.refunded++;
      } else if (['pending', 'forfeit_pending'].includes(match.status) && !roomLifecycle.started(match) && roomLifecycle.preparationExpired(match, now())) {
        const current = await expireRankedPreparation(matchId);
        if (current.economy?.status === 'refunded') recovery.refunded++; else recovery.pending++;
      } else recovery.pending++;
    } catch (error) {
      recovery.pending++;
      console.error(JSON.stringify({ service: 'vi3-signaling', action: 'wallet_idle_recovery', error: safe(error?.message) }));
    }
  }
  if (recovery.refunded) wallet = (await getOrCreateShardWallet(playerId)).wallet;
  return { ok: true, recovery, registrationGrant: { amount: grant.amount, duplicate: grant.duplicate, operationId: grant.operationId }, wallet: publicShardWallet(wallet, { details: true }) };
}
async function actionWalletRegistrationBackfill(event, body) {
  const admin = headerValue(event, 'x-vi3-admin') || safe(body.adminSecret);
  if (!CFG.adminSecret || !timingSafeEqualText(admin, CFG.adminSecret)) {
    throw new Error('bad_admin_secret');
  }
  const limit = Math.max(1, Math.min(1000, Math.floor(num(body.limit, 1000))));
  const rows = await kvPrefix('player:', limit);
  const results = [];
  for (const row of rows) {
    const playerId = sanitizeId(payload(row)?.playerId || row.owner, 96);
    if (!playerId) continue;
    try {
      const grant = await ensureRegistrationShardGrant(playerId);
      results.push({ playerId, ok: true, duplicate: grant.duplicate, amount: grant.amount });
    } catch (error) {
      results.push({ playerId, ok: false, error: safe(error?.message) });
    }
  }
  return { ok: true, scanned: rows.length, granted: results.filter(item => item.ok && !item.duplicate).length, duplicates: results.filter(item => item.ok && item.duplicate).length, failed: results.filter(item => !item.ok).length, results };
}
async function actionWalletPurchaseAvatar(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const itemId = sanitizeId(body.itemId, 80);
  const purchaseId = sanitizeId(body.purchaseId, 120);
  if (!purchaseId || purchaseId.length < 16) throw new Error('wallet_purchase_id_required');
  const item = SHARD_AVATAR_CATALOG.find(candidate => candidate.id === itemId);
  if (!item) throw new Error('wallet_item_not_found');
  if (body.confirmed !== true || Number(body.expectedPrice) !== item.price) throw new Error('wallet_confirmation_required');
  const expiresAt = Number(body.expiresAt);
  const generation = Number(body.generation);
  if (!Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(generation) || generation < 0 ||
      !timingSafeEqualText(safe(body.quote), avatarQuote(playerId, item, generation, expiresAt))) throw new Error('wallet_quote_invalid');
  for (let attempt = 0; attempt < 8; attempt++) {
    const { row, wallet } = await getOrCreateShardWallet(playerId);
    const previous = wallet.avatarPurchases[item.id];
    // A retry after a lost response must return the recorded outcome, including a later refund.
    if (previous?.purchaseId === purchaseId) return { ok: true, duplicate: true, refunded: !!previous.refundedAt, item, wallet: publicShardWallet(wallet, { details: true }) };
    if (wallet.purchaseIds.includes(purchaseId)) throw new Error('wallet_purchase_id_reused');
    if (wallet.purchasedAvatarIds.includes(item.id)) return { ok: true, duplicate: true, owned: true, item, wallet: publicShardWallet(wallet, { details: true }) };
    const at = now();
    if (at >= expiresAt || expiresAt > at + AVATAR_QUOTE_MS || generation !== (previous?.generation || 0)) throw new Error('wallet_quote_expired');
    const spendable = Math.max(0, wallet.balance - wallet.locked);
    if (spendable < item.price) return { ok: false, reason: 'wallet_insufficient_shards', required: item.price, available: spendable, wallet: publicShardWallet(wallet, { details: true }) };
    const purchase = { purchaseId, amount: item.price, at, refundedAt: 0, generation: generation + 1 };
    const next = { ...wallet, balance: wallet.balance - item.price, spent: wallet.spent + item.price,
      purchasedAvatarIds: [...wallet.purchasedAvatarIds, item.id], purchaseIds: [...wallet.purchaseIds, purchaseId].slice(-100),
      avatarPurchases: { ...wallet.avatarPurchases, [item.id]: purchase },
      operations: trimWalletOperations({ ...wallet.operations, [`purchase:${purchaseId}`]: { kind: 'avatar_purchase', matchId: item.id, amount: item.price, at } }), updatedAt: Math.max(at, wallet.updatedAt + 1) };
    if (!(await kvCompareAndPut({ row, type: 'wallet', owner: playerId, data: next }))) continue;
    return { ok: true, duplicate: false, item, wallet: publicShardWallet(next, { details: true }) };
  }
  throw new Error('wallet_purchase_conflict');
}
async function actionWalletRefundAvatar(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const itemId = sanitizeId(body.itemId, 80);
  const purchaseId = sanitizeId(body.purchaseId, 120);
  if (body.confirmed !== true || !purchaseId) throw new Error('wallet_confirmation_required');
  for (let attempt = 0; attempt < 8; attempt++) {
    const { row, wallet } = await getOrCreateShardWallet(playerId);
    const purchase = wallet.avatarPurchases[itemId];
    if (!purchase || purchase.purchaseId !== purchaseId) throw new Error('wallet_purchase_not_found');
    if (purchase.refundedAt) return { ok: true, duplicate: true, wallet: publicShardWallet(wallet, { details: true }) };
    const at = now();
    if (at < purchase.at || at >= purchase.at + AVATAR_REFUND_MS) throw new Error('wallet_refund_expired');
    if (!wallet.purchasedAvatarIds.includes(itemId)) throw new Error('wallet_purchase_not_owned');
    const next = { ...wallet, balance: wallet.balance + purchase.amount, spent: Math.max(0, wallet.spent - purchase.amount),
      purchasedAvatarIds: wallet.purchasedAvatarIds.filter(id => id !== itemId),
      avatarPurchases: { ...wallet.avatarPurchases, [itemId]: { ...purchase, refundedAt: at, generation: purchase.generation + 1 } },
      operations: trimWalletOperations({ ...wallet.operations, [`refund:${purchaseId}`]: { kind: 'avatar_refund', matchId: itemId, amount: purchase.amount, at } }), updatedAt: Math.max(at, wallet.updatedAt + 1) };
    if (!(await kvCompareAndPut({ row, type: 'wallet', owner: playerId, data: next }))) continue;
    return { ok: true, duplicate: false, wallet: publicShardWallet(next, { details: true }) };
  }
  throw new Error('wallet_refund_conflict');
}
const RANKED_STAKE_AMOUNT = 100;
const ESCROW_VERSION = 1;
const ESCROW_OPERATION_HISTORY = 300;
function rankedEscrowKey(matchId) {
  return `escrow:${sanitizeId(matchId, 120)}`;
}
function walletOperationId(kind, matchId, playerId) {
  return [sanitizeId(kind, 30), sanitizeId(matchId, 120), sanitizeId(playerId, 96)].join(':');
}
function normalizeRankedEscrow(raw = {}) {
  const participants = [...new Set((Array.isArray(raw.participants) ? raw.participants : []).map(playerId => sanitizeId(playerId, 96)).filter(Boolean))].slice(0, 2);
  return {
    version: ESCROW_VERSION,
    matchId: sanitizeId(raw.matchId, 120),
    roomId: sanitizeId(raw.roomId, 120),
    participants,
    amountEach: Math.max(0, Math.floor(num(raw.amountEach, RANKED_STAKE_AMOUNT))),
    total: Math.max(0, Math.floor(num(raw.total, participants.length * RANKED_STAKE_AMOUNT))),
    status: sanitizeId(raw.status || 'locking', 30),
    locks: raw.locks && typeof raw.locks === 'object' ? raw.locks : {},
    operations: raw.operations && typeof raw.operations === 'object' ? raw.operations : {},
    winnerId: sanitizeId(raw.winnerId, 96),
    loserId: sanitizeId(raw.loserId, 96),
    createdAt: num(raw.createdAt) || now(),
    fundedAt: num(raw.fundedAt),
    paidAt: num(raw.paidAt),
    refundedAt: num(raw.refundedAt),
    updatedAt: num(raw.updatedAt) || now()
  };
}
function publicRankedEscrow(escrow) {
  const data = normalizeRankedEscrow(escrow);
  return {
    required: true,
    version: data.version,
    status: data.status,
    stakeEach: data.amountEach,
    escrow: data.total,
    lockedPlayers: data.participants.filter(playerId => data.locks?.[playerId]?.status === 'locked').length,
    participants: data.participants.length,
    fundedAt: data.fundedAt,
    paidAt: data.paidAt,
    refundedAt: data.refundedAt,
    updatedAt: data.updatedAt
  };
}
async function getOrCreateRankedEscrow(match) {
  const key = rankedEscrowKey(match.matchId);
  let row = await kvGet(key);
  if (row) {
    return { row, escrow: normalizeRankedEscrow(payload(row)) };
  }
  const createdAt = now();
  const escrow = normalizeRankedEscrow({ matchId: match.matchId, roomId: match.roomId, participants: match.participants, amountEach: RANKED_STAKE_AMOUNT, total: RANKED_STAKE_AMOUNT * 2, status: 'locking', locks: {}, operations: {}, createdAt, updatedAt: createdAt });
  try {
    await kvInsert({ pk: key, type: 'escrow', owner: match.roomId, expiresAt: Math.max(num(match.expiresAt), createdAt + 7 * 86400000), data: escrow });
  } catch {
    // Параллельный участник мог создать escrow первым.
  }
  row = await kvGet(key);
  if (!row) throw new Error('ranked_escrow_create_failed');
  return { row, escrow: normalizeRankedEscrow(payload(row)) };
}
function trimWalletOperations(operations = {}) {
  return Object.fromEntries(
    Object.entries(operations)
      .sort((a, b) => num(a[1]?.at) - num(b[1]?.at))
      .slice(-ESCROW_OPERATION_HISTORY)
  );
}
async function applyWalletEscrowOperation({ playerId, matchId, kind, amount, won = false }) {
  const operationKind = kind === 'payout' ? 'payout' : kind;
  const operationId = walletOperationId(operationKind, matchId, playerId);
  const stake = Math.max(0, Math.floor(num(amount)));
  if (!stake) throw new Error('wallet_operation_amount_invalid');
  for (let attempt = 0; attempt < 10; attempt++) {
    const { row, wallet } = await getOrCreateShardWallet(playerId);
    const refundDone = wallet.operations?.[walletOperationId('refund', matchId, playerId)];
    const payoutDone = wallet.operations?.[walletOperationId('payout', matchId, playerId)];
    if (kind === 'stake' && (refundDone || payoutDone)) throw rankedRpsError('wallet_stake_after_finalization');
    if ((kind === 'refund' && payoutDone) || (kind === 'payout' && refundDone)) throw rankedRpsError('wallet_settlement_direction_conflict');
    if (wallet.operations?.[operationId]) {
      return { ok: true, duplicate: true, operationId, wallet };
    }
    const locks = { ...(wallet.locks || {}) };
    const currentLock = Math.max(0, Math.floor(num(locks[matchId])));
    let nextBalance = wallet.balance;
    let nextLocked = wallet.locked;
    let nextEarned = wallet.earned;
    let nextSpent = wallet.spent;
    if (kind === 'stake') {
      if (currentLock > 0 && currentLock !== stake) {
        throw new Error('wallet_stake_lock_conflict');
      }
      if (!currentLock) {
        const spendable = Math.max(0, wallet.balance - wallet.locked);
        if (spendable < stake) {
          const error = new Error('wallet_insufficient_shards');
          error.httpStatus = 409;
          throw error;
        }
        locks[matchId] = stake;
        nextLocked += stake;
      }
    } else if (kind === 'payout') {
      if (currentLock < stake) {
        throw new Error('wallet_payout_lock_missing');
      }
      delete locks[matchId];
      nextLocked = Math.max(0, nextLocked - stake);
      if (won) {
        nextBalance += stake;
        nextEarned += stake;
      } else {
        if (nextBalance < stake) {
          throw new Error('wallet_payout_balance_invalid');
        }
        nextBalance -= stake;
        nextSpent += stake;
      }
    } else if (kind === 'refund') {
      if (currentLock > 0) {
        delete locks[matchId];
        nextLocked = Math.max(0, nextLocked - currentLock);
      }
    } else {
      throw new Error('wallet_operation_kind_invalid');
    }
    const at = now();
    const next = { ...wallet, balance: nextBalance, locked: nextLocked, locks, operations: trimWalletOperations({ ...(wallet.operations || {}), [operationId]: { kind, matchId, amount: stake, at, delta: nextBalance - wallet.balance } }), earned: nextEarned, spent: nextSpent, updatedAt: Math.max(at, wallet.updatedAt + 1) };
    const changed = await kvCompareAndPut({ row, type: 'wallet', owner: playerId, data: next });
    if (!changed) continue;
    return { ok: true, duplicate: false, operationId, wallet: next };
  }
  throw new Error('wallet_operation_conflict');
}
async function updateRankedEscrow(matchId, updater) {
  const key = rankedEscrowKey(matchId);
  for (let attempt = 0; attempt < 10; attempt++) {
    const row = await kvGet(key);
    if (!row) throw new Error('ranked_escrow_not_found');
    const escrow = normalizeRankedEscrow(payload(row));
    const next = normalizeRankedEscrow(updater(escrow) || escrow);
    if (stableStringify(next) === stableStringify(escrow)) {
      return escrow;
    }
    if (await kvCompareAndPut({ row, type: 'escrow', owner: escrow.roomId, expiresAt: num(row.expires_at), data: next })) {
      return next;
    }
  }
  throw new Error('ranked_escrow_conflict');
}
async function reconcileEscrowFunding(match) {
  await getOrCreateRankedEscrow(match);
  const walletLocks = {};
  for (const playerId of match.participants || []) {
    const { wallet } = await getOrCreateShardWallet(playerId);
    walletLocks[playerId] = Math.max(0, Math.floor(num(wallet.locks?.[match.matchId])));
  }
  return updateRankedEscrow(match.matchId, escrow => {
    if (['paying', 'paid', 'refunding', 'refunded'].includes(escrow.status)) {
      return escrow;
    }
    const locks = { ...(escrow.locks || {}) };
    escrow.participants.forEach(playerId => {
      if (walletLocks[playerId] >= escrow.amountEach) {
        locks[playerId] = { status: 'locked', amount: escrow.amountEach, operationId: walletOperationId('stake', escrow.matchId, playerId), lockedAt: num(locks[playerId]?.lockedAt) || now() };
      } else {
        delete locks[playerId];
      }
    });
    const funded = escrow.participants.length === 2 && escrow.participants.every(playerId => locks[playerId]?.status === 'locked');
    return { ...escrow, locks, status: funded ? 'funded' : 'locking', fundedAt: funded ? escrow.fundedAt || now() : 0, updatedAt: now() };
  });
}
async function updateRankedMatchEconomy(matchId, economy) {
  const key = rankedMatchKey(matchId);
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await kvGet(key);
    if (!row) throw new Error('ranked_match_not_found');
    const match = payload(row);
    if (isRankedTerminal(match.status) && ['locking', 'funded'].includes(economy?.status)) return match;
    const next = { ...match, economy, updatedAt: now() };
    if (await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: num(row.expires_at), data: next })) {
      return next;
    }
  }
  throw new Error('ranked_match_economy_conflict');
}
async function markEscrowOperation({ matchId, playerId, operationId, status }) {
  return updateRankedEscrow(matchId, escrow => ({ ...escrow, operations: { ...(escrow.operations || {}), [playerId]: { operationId, status, at: now() } }, updatedAt: now() }));
}
async function reconcileRankedEconomy(match) {
  if (match.economy?.required !== true) return match;
  let escrow = await reconcileEscrowFunding(match);
  if (!isRankedTerminal(match.status)) {
    return updateRankedMatchEconomy(match.matchId, publicRankedEscrow(escrow));
  }
  const payoutTerminal = ['settled', 'forfeited'].includes(match.status);
  const refundTerminal = ['aborted', 'disputed', 'refunded'].includes(match.status);
  if (!payoutTerminal && !refundTerminal) return match;
  if (payoutTerminal) {
    const winnerId = sanitizeId(match.settlement?.winnerId, 96);
    const loserId = sanitizeId(match.settlement?.loserId, 96);
    if (!winnerId || !loserId) {
      throw new Error('ranked_escrow_settlement_missing');
    }
    escrow = await updateRankedEscrow(match.matchId, current => ({ ...current, status: current.status === 'paid' ? 'paid' : 'paying', winnerId, loserId, updatedAt: now() }));
    if (escrow.status !== 'paid') {
      for (const playerId of [winnerId, loserId]) {
        const result = await applyWalletEscrowOperation({ playerId, matchId: match.matchId, kind: 'payout', amount: escrow.amountEach, won: playerId === winnerId });
        escrow = await markEscrowOperation({ matchId: match.matchId, playerId, operationId: result.operationId, status: 'paid' });
      }
      escrow = await updateRankedEscrow(match.matchId, current => ({ ...current, status: 'paid', paidAt: current.paidAt || now(), updatedAt: now() }));
    }
  }
  if (refundTerminal) {
    escrow = await updateRankedEscrow(match.matchId, current => ({ ...current, status: current.status === 'refunded' ? 'refunded' : 'refunding', updatedAt: now() }));
    if (escrow.status !== 'refunded') {
      for (const playerId of escrow.participants) {
        const result = await applyWalletEscrowOperation({ playerId, matchId: match.matchId, kind: 'refund', amount: escrow.amountEach });
        escrow = await markEscrowOperation({ matchId: match.matchId, playerId, operationId: result.operationId, status: 'refunded' });
      }
      escrow = await updateRankedEscrow(match.matchId, current => ({ ...current, status: 'refunded', refundedAt: current.refundedAt || now(), updatedAt: now() }));
    }
  }
  const finalMatch=await updateRankedMatchEconomy(match.matchId, publicRankedEscrow(escrow));
  if(isRankedTerminal(finalMatch.status)&&['paid','refunded','not_required'].includes(finalMatch.economy?.status))await closeFinalizedRoom(finalMatch);
  return finalMatch;
}
async function closeFinalizedRoom(match){
  if(!isRankedTerminal(match.status)||!['paid','refunded','not_required'].includes(match.economy?.status))return;
  const row=await kvGet(`room:${match.roomId}`),room=payload(row);
  if(!row)return;
  // Never close a room that has advanced to a different match.
  if(room.rankedMatchId!==match.matchId)return;
  if(room.status!=='closed'&&!await kvCompareAndPut({row,type:'room',owner:room.hostPlayerId,expiresAt:now()+600000,data:{...room,status:'closed',closedAt:now(),updatedAt:now(),closeReason:'match_finalized'}}))return;
  for(const p of [...new Set([room.hostPlayerId,room.guestPlayerId,room.invitedPlayerId].filter(Boolean))])await releaseAccountGame(p,match.roomId);
  await retirePrivateRoom(room);
}
async function actionRankedStakePrepare(event, body) {
  const { playerId, matchId, match } = await requireRankedMatchPlayer(event, body);
  if (isRankedTerminal(match.status)) {
    const current = await reconcileRankedEconomy(match);
    return { ok: true, duplicate: true, match: publicRankedMatch(current, playerId) };
  }
  if (match.status !== 'pending') {
    throw rankedRpsError('ranked_stake_match_not_pending');
  }
  if (sanitizeId(match.rps?.firstPlayerId, 96)) {
    throw rankedRpsError('ranked_stake_after_rps_forbidden');
  }
  const escrow = await getOrCreateRankedEscrow(match);
  const operation = await applyWalletEscrowOperation({ playerId, matchId, kind: 'stake', amount: escrow.escrow.amountEach });
  await markEscrowOperation({ matchId, playerId, operationId: operation.operationId, status: 'locked' });
  const funded = await reconcileEscrowFunding(match);
  const current = await updateRankedMatchEconomy(matchId, publicRankedEscrow(funded));
  return { ok: true, duplicate: operation.duplicate, playerId, operationId: operation.operationId, wallet: publicShardWallet(operation.wallet), escrow: publicRankedEscrow(funded), match: publicRankedMatch(current, playerId) };
}
const RANKED_GAME_ID = 'war_hearts';
const RANKED_BOARD_SIZE = 10;
const RANKED_FLEET = [4, 3, 3, 2, 2, 2, 1, 1, 1, 1];
const RANKED_MAX_TRANSCRIPT = 200;
const RANKED_SETTLEMENT_HISTORY = 100;
const RANKED_FORFEIT_GRACE_MS = 2 * 60 * 1000;
const RANKED_SUBMISSION_TIMEOUT_MS = 5 * 60 * 1000;
const RANKED_ABANDONED_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const RANKED_RPS_MAX_ROUNDS = 20;
const RANKED_RPS_CHOICES = new Set(['rock', 'scissors', 'paper']);
const RANKED_TERMINAL_STATUSES = new Set(['settled', 'forfeited', 'disputed', 'aborted', 'refunded']);
const RANKED_TRANSITIONS = Object.freeze({ pending: new Set(['forfeit_pending', 'settling', 'disputed', 'aborted']), forfeit_pending: new Set(['settling', 'disputed', 'aborted']), settling: new Set(['settled', 'forfeited', 'disputed', 'refunded']), disputed: new Set(['refunded']) });
function isRankedTerminal(status) {
  return RANKED_TERMINAL_STATUSES.has(safe(status));
}
function transitionRankedMatch(match, nextStatus, { reason = '', actorId = '', extra = {} } = {}) {
  const current = safe(match?.status || 'pending');
  const next = safe(nextStatus);
  if (current === next) return match;
  if (!RANKED_TRANSITIONS[current]?.has(next)) {
    throw new Error(`ranked_transition_forbidden:${current}:${next}`);
  }
  const at = now();
  return { ...match, ...extra, status: next, terminalReason: safe(reason).slice(0, 120), terminalActorId: sanitizeId(actorId, 96), updatedAt: at, ...(isRankedTerminal(next) ? { terminalAt: at } : {}) };
}
function rankedRpsCommitHash({ matchId, round, playerId, choice, salt }) {
  return hash([sanitizeId(matchId, 120), Math.max(1, Math.floor(num(round, 1))), sanitizeId(playerId, 96), sanitizeId(choice, 20), safe(salt).slice(0, 160)].join(':'));
}
function compareRankedRps(left, right) {
  if (left === right) return 'draw';
  if ((left === 'rock' && right === 'scissors') || (left === 'scissors' && right === 'paper') || (left === 'paper' && right === 'rock')) {
    return 'left';
  }
  return 'right';
}
function normalizeRankedRps(raw = {}) {
  const currentRound = Math.max(1, Math.min(RANKED_RPS_MAX_ROUNDS, Math.floor(num(raw.currentRound, 1))));
  const rounds = {};
  Object.entries(raw.rounds && typeof raw.rounds === 'object' ? raw.rounds : {}).forEach(([key, value]) => {
    const round = Math.floor(num(key));
    if (round < 1 || round > RANKED_RPS_MAX_ROUNDS || !value || typeof value !== 'object') return;
    rounds[round] = {
      round,
      status: sanitizeId(value.status || 'committing', 30),
      commits: value.commits && typeof value.commits === 'object' ? value.commits : {},
      reveals: value.reveals && typeof value.reveals === 'object' ? value.reveals : {},
      winnerId: sanitizeId(value.winnerId, 96),
      loserId: sanitizeId(value.loserId, 96),
      createdAt: num(value.createdAt),
      resolvedAt: num(value.resolvedAt)
    };
  });
  return { version: 1, status: sanitizeId(raw.status || 'waiting', 30), currentRound, firstPlayerId: sanitizeId(raw.firstPlayerId, 96), rounds, updatedAt: num(raw.updatedAt) };
}
function publicRankedRps(match, playerId) {
  const rps = normalizeRankedRps(match?.rps || {});
  const round = rps.rounds[rps.currentRound] || { round: rps.currentRound, status: 'committing', commits: {}, reveals: {} };
  const commits = Object.keys(round.commits || {});
  const reveals = Object.keys(round.reveals || {});
  const resolved = ['resolved', 'draw'].includes(round.status);
  return {
    version: rps.version,
    status: rps.status,
    round: rps.currentRound,
    roundStatus: round.status,
    committed: commits.includes(playerId),
    commits: commits.length,
    revealed: reveals.includes(playerId),
    reveals: reveals.length,
    canReveal: commits.length === 2 && !reveals.includes(playerId) && !resolved,
    winnerId: resolved ? round.winnerId : '',
    loserId: resolved ? round.loserId : '',
    firstPlayerId: rps.firstPlayerId,
    choices: resolved ? Object.fromEntries(Object.entries(round.reveals || {}).map(([id, reveal]) => [id, sanitizeId(reveal?.choice, 20)])) : {},
    updatedAt: rps.updatedAt
  };
}
function rankedRpsError(message, status = 409) {
  const error = new Error(message);
  error.httpStatus = status;
  return error;
}
async function requireRankedMatchPlayer(event, body, { checkExpiry = true } = {}) {
  const token = headerValue(event, 'x-vi3-session');
  if (!token) throw new Error('social_session_required');
  const claims = verifySocialSession(token);
  const requestedId = sanitizeId(body.playerId || body.userId || '');
  if (requestedId && requestedId !== claims.sub) throw new Error('player_identity_mismatch');
  const playerId = claims.sub;
  const matchId = sanitizeId(body.matchId, 120);
  if (!matchId) throw new Error('ranked_match_required');
  // Fresh point reads in one query; no auth, wallet or match cache.
  const rows = await kvGetBatch([`player:${playerId}`, rankedMatchKey(matchId)]);
  if (!rows.has(`player:${playerId}`)) throw new Error('player_not_registered');
  const row = rows.get(rankedMatchKey(matchId));
  if (!row) throw new Error('ranked_match_not_found');
  const match = payload(row);
  if (!match.participants?.includes(playerId)) throw new Error('ranked_match_forbidden');
  if (checkExpiry && roomLifecycle.preparationExpired(match, now()) && !isRankedTerminal(match.status)) {
    const checked = await expireRankedPreparation(matchId);
    if (isRankedTerminal(checked.status)) throw rankedRpsError('ranked_preparation_expired', 410);
  }
  return { playerId, matchId, row, match };
}
async function actionRankedRpsCommit(event, body) {
  const auth = await requireRankedMatchPlayer(event, body);
  const requestedRound = Math.max(1, Math.floor(num(body.round, 1)));
  const commit = safe(body.commit).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(commit)) {
    throw new Error('bad_ranked_rps_commit');
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = attempt === 0 ? auth.row : await kvGet(rankedMatchKey(auth.matchId));
    if (!row) throw new Error('ranked_match_not_found');
    const match = payload(row);
    if (roomLifecycle.preparationExpired(match, now()) && !isRankedTerminal(match.status)) { const checked = await expireRankedPreparation(auth.matchId); if (isRankedTerminal(checked.status)) throw rankedRpsError('ranked_preparation_expired', 410); }
    if (!match.participants?.includes(auth.playerId)) {
      throw new Error('ranked_match_forbidden');
    }
    if (isRankedTerminal(match.status)) {
      return { ok: true, duplicate: true, match: publicRankedMatch(match, auth.playerId) };
    }
    if (match.status !== 'pending') {
      throw rankedRpsError('ranked_rps_match_not_pending');
    }
    const escrow = await reconcileEscrowFunding(match);
    if (escrow.status !== 'funded') {
      throw rankedRpsError('ranked_escrow_not_funded');
    }
    const rps = normalizeRankedRps(match.rps);
    if (rps.firstPlayerId) {
      return { ok: true, duplicate: true, match: publicRankedMatch(match, auth.playerId) };
    }
    if (requestedRound !== rps.currentRound) {
      throw rankedRpsError('ranked_rps_round_mismatch');
    }
    const current = rps.rounds[requestedRound] || { round: requestedRound, status: 'committing', commits: {}, reveals: {}, winnerId: '', loserId: '', createdAt: now(), resolvedAt: 0 };
    const oldCommit = safe(current.commits?.[auth.playerId]);
    if (oldCommit) {
      if (oldCommit !== commit) {
        throw rankedRpsError('ranked_rps_commit_conflict');
      }
      return { ok: true, duplicate: true, match: publicRankedMatch(match, auth.playerId) };
    }
    const commits = { ...(current.commits || {}), [auth.playerId]: commit };
    const nextRound = { ...current, status: Object.keys(commits).length === 2 ? 'revealing' : 'committing', commits };
    const nextRps = { ...rps, status: Object.keys(commits).length === 2 ? 'revealing' : 'committing', rounds: { ...rps.rounds, [requestedRound]: nextRound }, updatedAt: now() };
    const next = { ...match, rps: nextRps, updatedAt: now() };
    if (!(await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: num(row.expires_at), data: next }))) {
      continue;
    }
    return { ok: true, duplicate: false, match: publicRankedMatch(next, auth.playerId) };
  }
  throw rankedRpsError('ranked_rps_commit_conflict');
}
async function actionRankedRpsReveal(event, body) {
  const auth = await requireRankedMatchPlayer(event, body);
  const requestedRound = Math.max(1, Math.floor(num(body.round, 1)));
  const choice = sanitizeId(body.choice, 20);
  const salt = safe(body.salt).slice(0, 160);
  if (!RANKED_RPS_CHOICES.has(choice) || !salt || salt.length < 16) {
    throw new Error('bad_ranked_rps_reveal');
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = attempt === 0 ? auth.row : await kvGet(rankedMatchKey(auth.matchId));
    if (!row) throw new Error('ranked_match_not_found');
    const match = payload(row);
    if (roomLifecycle.preparationExpired(match, now()) && !isRankedTerminal(match.status)) { const checked = await expireRankedPreparation(auth.matchId); if (isRankedTerminal(checked.status)) throw rankedRpsError('ranked_preparation_expired', 410); }
    if (!match.participants?.includes(auth.playerId)) {
      throw new Error('ranked_match_forbidden');
    }
    if (isRankedTerminal(match.status)) {
      return { ok: true, duplicate: true, match: publicRankedMatch(match, auth.playerId) };
    }
    if (match.status !== 'pending') {
      throw rankedRpsError('ranked_rps_match_not_pending');
    }
    const escrow = await reconcileEscrowFunding(match);
    if (escrow.status !== 'funded') {
      throw rankedRpsError('ranked_escrow_not_funded');
    }
    const rps = normalizeRankedRps(match.rps);
    if (rps.firstPlayerId) {
      return { ok: true, duplicate: true, match: publicRankedMatch(match, auth.playerId) };
    }
    if (requestedRound !== rps.currentRound) {
      throw rankedRpsError('ranked_rps_round_mismatch');
    }
    const current = rps.rounds[requestedRound];
    if (!current || Object.keys(current.commits || {}).length !== 2) {
      throw rankedRpsError('ranked_rps_reveal_not_ready');
    }
    const expectedCommit = rankedRpsCommitHash({ matchId: auth.matchId, round: requestedRound, playerId: auth.playerId, choice, salt });
    if (safe(current.commits?.[auth.playerId]) !== expectedCommit) {
      throw rankedRpsError('ranked_rps_reveal_mismatch');
    }
    const oldReveal = current.reveals?.[auth.playerId];
    if (oldReveal) {
      if (oldReveal.choice !== choice || oldReveal.salt !== salt) {
        throw rankedRpsError('ranked_rps_reveal_conflict');
      }
      return { ok: true, duplicate: true, match: publicRankedMatch(match, auth.playerId) };
    }
    const reveals = { ...(current.reveals || {}), [auth.playerId]: { choice, salt, revealedAt: now() } };
    let nextRound = { ...current, status: 'revealing', reveals };
    let nextRps = { ...rps, status: 'revealing', rounds: { ...rps.rounds, [requestedRound]: nextRound }, updatedAt: now() };
    if (Object.keys(reveals).length === 2) {
      const [leftId, rightId] = match.participants;
      const result = compareRankedRps(reveals[leftId].choice, reveals[rightId].choice);
      if (result === 'draw') {
        if (requestedRound >= RANKED_RPS_MAX_ROUNDS) {
          throw rankedRpsError('ranked_rps_round_limit');
        }
        nextRound = { ...nextRound, status: 'draw', resolvedAt: now() };
        nextRps = { ...nextRps, status: 'committing', currentRound: requestedRound + 1, rounds: { ...nextRps.rounds, [requestedRound]: nextRound }, updatedAt: now() };
      } else {
        const winnerId = result === 'left' ? leftId : rightId;
        const loserId = otherRankedPlayer(match.participants, winnerId);
        nextRound = { ...nextRound, status: 'resolved', winnerId, loserId, resolvedAt: now() };
        nextRps = { ...nextRps, status: 'resolved', firstPlayerId: winnerId, rounds: { ...nextRps.rounds, [requestedRound]: nextRound }, updatedAt: now() };
      }
    }
    const updatedAt = now();
    const next = { ...match, rps: nextRps, battleStartedAt: nextRps.firstPlayerId ? num(match.battleStartedAt) || updatedAt : num(match.battleStartedAt), updatedAt };
    if (!(await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: num(row.expires_at), data: next }))) {
      continue;
    }
    return { ok: true, duplicate: false, match: publicRankedMatch(next, auth.playerId) };
  }
  throw rankedRpsError('ranked_rps_reveal_conflict');
}
function rankedMatchKey(matchId) {
  return `rankedMatch:${sanitizeId(matchId, 120)}`;
}
function rankedPoint(raw) {
  return { x: Math.floor(num(raw?.x, -1)), y: Math.floor(num(raw?.y, -1)) };
}
function rankedPointKey(point) {
  return `${point.x}:${point.y}`;
}
function isRankedPoint(point) {
  return Number.isInteger(point.x) && Number.isInteger(point.y) && point.x >= 0 && point.y >= 0 && point.x < RANKED_BOARD_SIZE && point.y < RANKED_BOARD_SIZE;
}
function normalizeRankedReveal(raw) {
  const points = (Array.isArray(raw?.ships) ? raw.ships : [])
    .map(rankedPoint)
    .filter(isRankedPoint)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  return { size: RANKED_BOARD_SIZE, ships: points };
}
function canonicalRankedReveal(reveal) {
  return JSON.stringify(normalizeRankedReveal(reveal));
}
function collectRankedShips(reveal) {
  const points = normalizeRankedReveal(reveal).ships;
  const all = new Set(points.map(rankedPointKey));
  const seen = new Set();
  const ships = [];
  for (const point of points) {
    const firstKey = rankedPointKey(point);
    if (seen.has(firstKey)) continue;
    const stack = [point];
    const cells = [];
    while (stack.length) {
      const current = stack.pop();
      const key = rankedPointKey(current);
      if (seen.has(key) || !all.has(key)) continue;
      seen.add(key);
      cells.push(current);
      [
        { x: current.x + 1, y: current.y },
        { x: current.x - 1, y: current.y },
        { x: current.x, y: current.y + 1 },
        { x: current.x, y: current.y - 1 }
      ].forEach(next => {
        if (isRankedPoint(next) && all.has(rankedPointKey(next))) {
          stack.push(next);
        }
      });
    }
    ships.push(cells);
  }
  return ships;
}
function validateRankedReveal(reveal) {
  const normalized = normalizeRankedReveal(reveal);
  const pointKeys = normalized.ships.map(rankedPointKey);
  if (num(reveal?.size, RANKED_BOARD_SIZE) !== RANKED_BOARD_SIZE) {
    return { ok: false, reason: 'ranked_bad_board_size' };
  }
  if (pointKeys.length !== 20 || new Set(pointKeys).size !== pointKeys.length) {
    return { ok: false, reason: 'ranked_bad_ship_cells' };
  }
  const ships = collectRankedShips(normalized);
  const sizes = ships.map(ship => ship.length).sort((a, b) => b - a);
  if (sizes.join(',') !== RANKED_FLEET.join(',')) {
    return { ok: false, reason: 'ranked_bad_fleet_composition' };
  }
  const shipByCell = new Map();
  for (let index = 0; index < ships.length; index++) {
    const ship = ships[index];
    const xs = new Set(ship.map(point => point.x));
    const ys = new Set(ship.map(point => point.y));
    if (xs.size > 1 && ys.size > 1) {
      return { ok: false, reason: 'ranked_bent_ship' };
    }
    const sorted = ship.slice().sort((a, b) => (xs.size === 1 ? a.y - b.y : a.x - b.x));
    for (let i = 1; i < sorted.length; i++) {
      const previous = sorted[i - 1];
      const current = sorted[i];
      const continuous = xs.size === 1 ? current.x === previous.x && current.y === previous.y + 1 : current.y === previous.y && current.x === previous.x + 1;
      if (!continuous) {
        return { ok: false, reason: 'ranked_ship_has_gap' };
      }
    }
    ship.forEach(point => {
      shipByCell.set(rankedPointKey(point), index);
    });
  }
  for (const [key, shipIndex] of shipByCell) {
    const [x, y] = key.split(':').map(Number);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const other = shipByCell.get(`${x + dx}:${y + dy}`);
        if (other !== undefined && other !== shipIndex) {
          return { ok: false, reason: 'ranked_ships_touch' };
        }
      }
    }
  }
  return { ok: true, reveal: normalized, ships };
}
function normalizeRankedTranscript(raw) {
  if (!Array.isArray(raw) || raw.length > RANKED_MAX_TRANSCRIPT) {
    throw new Error('bad_ranked_transcript');
  }
  return raw.map((item, index) => {
    const sunkCells = (Array.isArray(item?.sunkCells) ? item.sunkCells : [])
      .map(rankedPoint)
      .filter(isRankedPoint)
      .sort((a, b) => a.y - b.y || a.x - b.x);
    return { turn: Math.floor(num(item?.turn, index + 1)), shotId: sanitizeId(item?.shotId, 140), shooterId: sanitizeId(item?.shooterId, 96), x: Math.floor(num(item?.x, -1)), y: Math.floor(num(item?.y, -1)), result: sanitizeId(item?.result, 20), sunkCells };
  });
}
function normalizeRankedSubmission(raw, playerId) {
  const submission = raw && typeof raw === 'object' ? raw : {};
  const transcript = normalizeRankedTranscript(submission.transcript);
  const normalized = {
    playerId,
    result: sanitizeId(submission.result, 20),
    firstPlayerId: sanitizeId(submission.firstPlayerId, 96),
    boardReveal: normalizeRankedReveal(submission.boardReveal),
    boardSalt: safe(submission.boardSalt).slice(0, 160),
    boardCommit: safe(submission.boardCommit).slice(0, 128),
    transcript,
    transcriptHash: safe(submission.transcriptHash).slice(0, 128),
    submittedAt: now()
  };
  if (!['win', 'loss'].includes(normalized.result)) {
    throw new Error('bad_ranked_result');
  }
  const actualTranscriptHash = hash(stableStringify(normalized.transcript));
  if (!normalized.transcriptHash || normalized.transcriptHash !== actualTranscriptHash) {
    throw new Error('bad_ranked_transcript_hash');
  }
  if (!normalized.boardSalt || !normalized.boardCommit || !normalized.firstPlayerId) {
    throw new Error('bad_ranked_submission');
  }
  return normalized;
}
function otherRankedPlayer(participants, playerId) {
  return participants.find(id => id !== playerId) || '';
}
function sameRankedCellSet(left, right) {
  const a = new Set((left || []).map(rankedPointKey));
  const b = new Set((right || []).map(rankedPointKey));
  return a.size === b.size && [...a].every(key => b.has(key));
}
function validateRankedTranscript({ transcript, participants, firstPlayerId, boards }) {
  if (!transcript.length) {
    return { ok: false, reason: 'ranked_empty_transcript' };
  }
  if (!participants.includes(firstPlayerId)) {
    return { ok: false, reason: 'ranked_bad_first_player' };
  }
  const boardData = new Map();
  const fired = new Map();
  for (const playerId of participants) {
    const check = validateRankedReveal(boards[playerId]);
    if (!check.ok) return check;
    boardData.set(playerId, { points: new Set(check.reveal.ships.map(rankedPointKey)), ships: check.ships });
    fired.set(playerId, new Set());
  }
  let expectedShooter = firstPlayerId;
  let winnerId = '';
  for (let index = 0; index < transcript.length; index++) {
    const event = transcript[index];
    if (event.turn !== index + 1) {
      return { ok: false, reason: 'ranked_turn_sequence_invalid' };
    }
    if (!event.shotId || event.shooterId !== expectedShooter || !participants.includes(event.shooterId) || !isRankedPoint(event) || !['miss', 'hit', 'sunk'].includes(event.result)) {
      return { ok: false, reason: 'ranked_shot_invalid' };
    }
    const targetId = otherRankedPlayer(participants, event.shooterId);
    const targetBoard = boardData.get(targetId);
    const shooterShots = fired.get(event.shooterId);
    const shotKey = rankedPointKey(event);
    if (shooterShots.has(shotKey)) {
      return { ok: false, reason: 'ranked_duplicate_shot' };
    }
    const hasShip = targetBoard.points.has(shotKey);
    shooterShots.add(shotKey);
    let expectedResult = 'miss';
    let expectedSunkCells = [];
    if (hasShip) {
      const ship = targetBoard.ships.find(cells => cells.some(point => rankedPointKey(point) === shotKey)) || [];
      const sunk = ship.length > 0 && ship.every(point => shooterShots.has(rankedPointKey(point)));
      expectedResult = sunk ? 'sunk' : 'hit';
      expectedSunkCells = sunk ? ship : [];
    }
    if (event.result !== expectedResult) {
      return { ok: false, reason: 'ranked_shot_result_mismatch' };
    }
    if (expectedResult === 'sunk' && !sameRankedCellSet(event.sunkCells, expectedSunkCells)) {
      return { ok: false, reason: 'ranked_sunk_cells_mismatch' };
    }
    const targetDefeated = [...targetBoard.points].every(key => shooterShots.has(key));
    if (targetDefeated) {
      if (index !== transcript.length - 1) {
        return { ok: false, reason: 'ranked_transcript_after_finish' };
      }
      winnerId = event.shooterId;
      break;
    }
    expectedShooter = event.result === 'miss' ? targetId : event.shooterId;
  }
  if (!winnerId) {
    return { ok: false, reason: 'ranked_match_not_finished' };
  }
  return { ok: true, winnerId, loserId: otherRankedPlayer(participants, winnerId), turns: transcript.length };
}
function validateRankedSubmissions(match) {
  const participants = Array.isArray(match.participants) ? match.participants : [];
  if (participants.length !== 2 || new Set(participants).size !== 2) {
    return { ok: false, reason: 'ranked_participants_invalid' };
  }
  const left = match.submissions?.[participants[0]];
  const right = match.submissions?.[participants[1]];
  if (!left || !right) {
    return { ok: false, reason: 'ranked_submissions_pending' };
  }
  const serverFirstPlayerId = sanitizeId(match.rps?.firstPlayerId, 96);
  if (!serverFirstPlayerId || left.firstPlayerId !== serverFirstPlayerId || right.firstPlayerId !== serverFirstPlayerId || left.transcriptHash !== right.transcriptHash || stableStringify(left.transcript) !== stableStringify(right.transcript)) {
    return { ok: false, reason: 'ranked_transcripts_disagree' };
  }
  if (left.result === right.result) {
    return { ok: false, reason: 'ranked_results_disagree' };
  }
  for (const submission of [left, right]) {
    const layout = validateRankedReveal(submission.boardReveal);
    if (!layout.ok) return layout;
    const expectedCommit = hash(`${submission.boardSalt}:${canonicalRankedReveal(submission.boardReveal)}`);
    if (expectedCommit !== submission.boardCommit) {
      return { ok: false, reason: 'ranked_board_commit_mismatch' };
    }
  }
  const transcriptCheck = validateRankedTranscript({ transcript: left.transcript, participants, firstPlayerId: left.firstPlayerId, boards: { [participants[0]]: left.boardReveal, [participants[1]]: right.boardReveal } });
  if (!transcriptCheck.ok) return transcriptCheck;
  if (match.submissions[transcriptCheck.winnerId]?.result !== 'win' || match.submissions[transcriptCheck.loserId]?.result !== 'loss') {
    return { ok: false, reason: 'ranked_winner_result_mismatch' };
  }
  return transcriptCheck;
}
function rankedPlayerMatchStats({ match, playerId, settlement }) {
  const transcript = Array.isArray(match?.submissions?.[match?.participants?.[0]]?.transcript) ? match.submissions[match.participants[0]].transcript : [];
  const opponentId = otherRankedPlayer(match.participants || [], playerId);
  const shots = transcript.filter(event => event.shooterId === playerId);
  const opponentShots = transcript.filter(event => event.shooterId === opponentId);
  const hits = shots.filter(event => event.result === 'hit' || event.result === 'sunk').length;
  const misses = shots.filter(event => event.result === 'miss').length;
  const sunk = shots.filter(event => event.result === 'sunk').length;
  const shipsLost = opponentShots.filter(event => event.result === 'sunk').length;
  let sunkStreak = 0;
  let bestSunkStreak = 0;
  shots.forEach(event => {
    if (event.result === 'sunk') {
      sunkStreak++;
      bestSunkStreak = Math.max(bestSunkStreak, sunkStreak);
    } else if (event.result === 'miss') {
      sunkStreak = 0;
    }
  });
  const startedAt = Math.max(num(match.battleStartedAt), num(match.createdAt));
  const finishedAt = Math.max(num(match.terminalAt), num(match.settledAt), now());
  return {
    version: 1,
    matchId: sanitizeId(match.matchId, 120),
    roomId: sanitizeId(match.roomId, 120),
    playerId,
    opponentId,
    result: settlement.winnerId === playerId ? 'win' : 'loss',
    outcome: safe(settlement.outcome || 'completed'),
    shots: shots.length,
    hits,
    misses,
    sunk,
    shipsLost,
    shipDifference: sunk - shipsLost,
    accuracy: shots.length > 0 ? Math.round((hits / shots.length) * 100) : 0,
    bestSunkStreak,
    turns: Math.max(0, Math.floor(num(settlement.turns))),
    startedAt,
    finishedAt,
    durationMs: startedAt > 0 ? Math.max(0, finishedAt - startedAt) : 0,
    stakeEach: Math.max(0, Math.floor(num(settlement.economy?.stakeEach, RANKED_STAKE_AMOUNT))),
    fairPlayStatus: settlement.outcome === 'completed' ? 'server_validated' : 'server_forfeit'
  };
}
function normalizeRankedStats(raw = {}) {
  return {
    version: 1,
    matches: Math.max(0, Math.floor(num(raw.matches))),
    wins: Math.max(0, Math.floor(num(raw.wins))),
    losses: Math.max(0, Math.floor(num(raw.losses))),
    shots: Math.max(0, Math.floor(num(raw.shots))),
    hits: Math.max(0, Math.floor(num(raw.hits))),
    misses: Math.max(0, Math.floor(num(raw.misses))),
    sunk: Math.max(0, Math.floor(num(raw.sunk))),
    shipsLost: Math.max(0, Math.floor(num(raw.shipsLost))),
    bestSunkStreak: Math.max(0, Math.floor(num(raw.bestSunkStreak))),
    totalDurationMs: Math.max(0, Math.floor(num(raw.totalDurationMs))),
    forfeitsWon: Math.max(0, Math.floor(num(raw.forfeitsWon))),
    forfeitsLost: Math.max(0, Math.floor(num(raw.forfeitsLost))),
    updatedAt: Math.max(0, num(raw.updatedAt))
  };
}
function applyRankedStatsMatch(statsRaw, matchStats) {
  const stats = normalizeRankedStats(statsRaw);
  const won = matchStats.result === 'win';
  const forfeit = matchStats.outcome === 'forfeit';
  return normalizeRankedStats({
    ...stats,
    matches: stats.matches + 1,
    wins: stats.wins + (won ? 1 : 0),
    losses: stats.losses + (won ? 0 : 1),
    shots: stats.shots + matchStats.shots,
    hits: stats.hits + matchStats.hits,
    misses: stats.misses + matchStats.misses,
    sunk: stats.sunk + matchStats.sunk,
    shipsLost: stats.shipsLost + matchStats.shipsLost,
    bestSunkStreak: Math.max(stats.bestSunkStreak, matchStats.bestSunkStreak),
    totalDurationMs: stats.totalDurationMs + matchStats.durationMs,
    forfeitsWon: stats.forfeitsWon + (forfeit && won ? 1 : 0),
    forfeitsLost: stats.forfeitsLost + (forfeit && !won ? 1 : 0),
    updatedAt: now()
  });
}
function publicRankedStats(profile = {}) {
  const stats = normalizeRankedStats(profile.rankedStats);
  const history = (Array.isArray(profile.rankedHistory) ? profile.rankedHistory : []).slice(0, 50);
  return { ...stats, rating: Math.max(100, num(profile.rating, 1000)), accuracy: stats.shots > 0 ? Math.round((stats.hits / stats.shots) * 100) : 0, averageDurationMs: stats.matches > 0 ? Math.round(stats.totalDurationMs / stats.matches) : 0, history };
}
async function buildRankedSettlementPlan({ match, winnerId, loserId, outcome = 'completed', turns = 0 }) {
  if (!match?.participants?.includes(winnerId) || !match?.participants?.includes(loserId) || winnerId === loserId) {
    throw new Error('ranked_settlement_players_invalid');
  }
  const [winnerProfile, loserProfile] = await Promise.all([kvGet(`profile:${winnerId}`), kvGet(`profile:${loserId}`)]);
  if (!winnerProfile || !loserProfile) {
    throw new Error('ranked_profile_not_found');
  }
  const winnerRating = Math.max(100, num(payload(winnerProfile).rating, 1000));
  const loserRating = Math.max(100, num(payload(loserProfile).rating, 1000));
  const expected = 1 / (1 + Math.pow(10, (loserRating - winnerRating) / 400));
  const winnerDelta = Math.max(1, Math.round(24 * (1 - expected)));
  return {
    id: `settlement:${match.matchId}`,
    outcome,
    winnerId,
    loserId,
    winnerDelta,
    loserDelta: -winnerDelta,
    turns: Math.max(0, num(turns)),
    economy: { required: match.economy?.required === true, status: safe(match.economy?.status || 'locking'), stakeEach: Math.max(0, Math.floor(num(match.economy?.stakeEach, RANKED_STAKE_AMOUNT))), escrow: Math.max(0, Math.floor(num(match.economy?.escrow, RANKED_STAKE_AMOUNT * 2))) },
    createdAt: now()
  };
}
async function applyRankedProfileSettlement({ playerId, matchId, won, delta, match, settlement }) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await kvGet(`profile:${playerId}`);
    if (!row) {
      throw new Error('ranked_profile_not_found');
    }
    const profile = payload(row);
    const settled = Array.isArray(profile.rankedSettlements) ? profile.rankedSettlements.map(value => sanitizeId(value, 120)) : [];
    const currentRating = Math.max(100, num(profile.rating, 1000));
    const matches = Math.max(num(profile.rankedMatches), num(profile.matches));
    if (settled.includes(matchId)) {
      return { ok: true, duplicate: true, rating: currentRating, matches, stats: publicRankedStats(profile) };
    }
    const nextRating = Math.max(100, Math.min(3000, currentRating + delta));
    const matchStats = rankedPlayerMatchStats({ match, playerId, settlement });
    matchStats.ratingBefore = currentRating;
    matchStats.ratingAfter = nextRating;
    matchStats.ratingDelta = nextRating - currentRating;
    const oldHistory = Array.isArray(profile.rankedHistory) ? profile.rankedHistory : [];
    const rankedHistory = [matchStats, ...oldHistory.filter(item => item?.matchId !== matchId)].sort((left, right) => num(right.finishedAt) - num(left.finishedAt)).slice(0, 50);
    const rankedStats = applyRankedStatsMatch(profile.rankedStats, matchStats);
    const next = {
      ...profile,
      rating: nextRating,
      rankedMatches: matches + 1,
      rankedWins: Math.max(num(profile.rankedWins), num(profile.wins)) + (won ? 1 : 0),
      rankedLosses: Math.max(num(profile.rankedLosses), num(profile.losses)) + (won ? 0 : 1),
      rankedStats,
      rankedHistory,
      rankedV2: true,
      rankedUpdatedAt: now(),
      rankedSettlements: [...settled, matchId].slice(-RANKED_SETTLEMENT_HISTORY)
    };
    const changed = await kvCompareAndPut({ row, type: 'profile', owner: playerId, data: next });
    if (changed) {
      return { ok: true, duplicate: false, rating: next.rating, matches: next.rankedMatches, stats: publicRankedStats(next) };
    }
  }
  throw new Error('ranked_profile_settlement_conflict');
}
async function settleRankedMatch(matchId) {
  const key = rankedMatchKey(matchId);
  for (let attempt = 0; attempt < 10; attempt++) {
    const row = await kvGet(key);
    if (!row) throw new Error('ranked_match_not_found');
    const match = payload(row);
    if (isRankedTerminal(match.status)) {
      return reconcileRankedEconomy(match);
    }
    if (match.status === 'pending') {
      if (Object.keys(match.submissions || {}).length < 2) {
        return match;
      }
      const check = validateRankedSubmissions(match);
      if (!check.ok) {
        const disputed = transitionRankedMatch(match, 'disputed', { reason: check.reason, extra: { validation: check } });
        if (await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: num(row.expires_at), data: disputed })) {
          return reconcileRankedEconomy(disputed);
        }
        continue;
      }
      const settlement = await buildRankedSettlementPlan({ match, winnerId: check.winnerId, loserId: check.loserId, outcome: 'completed', turns: check.turns });
      const settling = transitionRankedMatch(match, 'settling', { reason: 'validated', extra: { validation: check, settlement } });
      if (!(await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: num(row.expires_at), data: settling }))) {
        continue;
      }
      continue;
    }
    if (match.status === 'forfeit_pending') {
      if (!roomLifecycle.started(match)) return expireRankedPreparation(matchId, { cancel: true, actorId: match.forfeit?.loserId || '' });
      const forfeit = match.forfeit || {};
      if (num(forfeit.deadlineAt) > now() || !match.participants?.includes(forfeit.loserId)) {
        return match;
      }
      const loserId = forfeit.loserId;
      const winnerId = otherRankedPlayer(match.participants, loserId);
      const settlement = await buildRankedSettlementPlan({ match, winnerId, loserId, outcome: 'forfeit', turns: 0 });
      const settling = transitionRankedMatch(match, 'settling', { reason: forfeit.reason || 'forfeit', actorId: loserId, extra: { validation: { ok: true, reason: 'server_issued_forfeit', winnerId, loserId, turns: 0 }, settlement } });
      if (!(await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: num(row.expires_at), data: settling }))) {
        continue;
      }
      continue;
    }
    if (match.status !== 'settling') {
      return match;
    }
    const settlement = match.settlement;
    if (!settlement?.winnerId || !settlement?.loserId) {
      const disputed = transitionRankedMatch(match, 'disputed', { reason: 'ranked_settlement_plan_missing' });
      if (await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: num(row.expires_at), data: disputed })) {
        return disputed;
      }
      continue;
    }
    const settledAt = now();
    const finalSettlement = { ...settlement, settledAt };
    const [winner, loser] = await Promise.all([
      applyRankedProfileSettlement({ playerId: settlement.winnerId, matchId, won: true, delta: num(settlement.winnerDelta), match, settlement: finalSettlement }),
      applyRankedProfileSettlement({ playerId: settlement.loserId, matchId, won: false, delta: num(settlement.loserDelta), match, settlement: finalSettlement })
    ]);
    const terminalStatus = settlement.outcome === 'forfeit' ? 'forfeited' : 'settled';
    const completed = transitionRankedMatch(match, terminalStatus, {
      reason: settlement.outcome === 'forfeit' ? 'server_issued_forfeit' : 'settled',
      actorId: settlement.outcome === 'forfeit' ? settlement.loserId : '',
      extra: { settlement: { ...finalSettlement, winnerRating: winner.rating || 0, loserRating: loser.rating || 0 }, settledAt }
    });
    if (await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: num(row.expires_at), data: completed })) {
      return reconcileRankedEconomy(completed);
    }
  }
  throw new Error('ranked_settlement_conflict');
}
async function touchRoomLease(roomId, row, playerId) {
  const room = payload(row);
  if (!row || room.status === 'closed' || roomLifecycle.idleExpired(room, now())) return false;
  if (!isRoomParticipant(room, playerId)) return false;
  if (now() - num(room.lastRoomActivityAt) < 60000) return true;
  const at = now();
  const next = { ...room, lastRoomActivityAt: at, idleDeadlineAt: at + roomLifecycle.PREPARATION_MS,
    preparationDeadlineAt: at + roomLifecycle.PREPARATION_MS, reconnectUntil: at + roomLifecycle.PREPARATION_MS, updatedAt: at };
  // A lost CAS is NOT retried using a stale room snapshot.
  return kvCompareAndPut({ row, type: 'room', owner: room.hostPlayerId, expiresAt: next.idleDeadlineAt, data: next });
}
function rankedPreparationKey(value) {
  return `rankedPrep:${String(roomLifecycle.deadline(value)).padStart(16, '0')}:${sanitizeId(value.roomId)}`;
}
async function expireRankedPreparation(matchId, { cancel = false, actorId = '' } = {}) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await kvGet(rankedMatchKey(matchId));
    if (!row) throw new Error('ranked_match_not_found');
    const match = payload(row);
    // A completed RPS is the server-confirmed first-turn boundary.
    // Never replace an existing payout plan, including legacy broken settlements.
    if (!['pending', 'forfeit_pending'].includes(match.status) || roomLifecycle.started(match)) return match;
    if (!cancel) {
      const roomRow = match.roomId ? await kvGet(`room:${match.roomId}`) : null;
      const room = payload(roomRow);
      if (roomRow && room.status !== 'closed' && !roomLifecycle.idleExpired(room, now())) return match;
      if (!roomRow && !roomLifecycle.preparationExpired(match, now())) return match;
    }
    const next = transitionRankedMatch(match, 'aborted', {
      reason: cancel ? 'preparation_cancelled' : 'preparation_timeout', actorId,
      extra: { preparationDeadlineAt: roomLifecycle.deadline(match) }
    });
    if (!await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: Math.max(num(row.expires_at), now() + 7 * 86400000), data: next })) continue;
    return reconcileRankedEconomy(next);
  }
  throw rankedRpsError('ranked_abort_conflict');
}
async function checkRoomPreparation(roomId, initialRow = null) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = attempt === 0 && initialRow ? initialRow : await kvGet(`room:${roomId}`);
    if (!row) return null;
    const room = payload(row);
    if (room.gameId !== RANKED_GAME_ID || room.status === 'closed' || !roomLifecycle.idleExpired(room, now())) return room;
    if (room.rankedMatchId) {
      let match = payload(await kvGet(rankedMatchKey(room.rankedMatchId)));
      if (!match.matchId) {
        // Do not close a room while prepare is publishing its reservation.
        if (!roomLifecycle.preparationExpired(room, now())) return room;
      } else {
        if (!roomLifecycle.started(match)) {
          match = await expireRankedPreparation(match.matchId);
          if (!isRankedTerminal(match.status)) return room;
        }
      }
    } else if (!roomLifecycle.preparationExpired(room, now())) return room;
    const closed = { ...room, status: 'closed', closedAt: now(), updatedAt: now(), closeReason: 'preparation_timeout' };
    if (await kvCompareAndPut({ row, type: 'room', owner: room.hostPlayerId, expiresAt: Math.max(num(row.expires_at), now() + 7 * 86400000), data: closed })) return closed;
  }
  throw rankedRpsError('ranked_room_cleanup_conflict');
}
async function reconcileRankedMatch(matchId) {
  await expireRankedPreparation(matchId);
  const key = rankedMatchKey(matchId);
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await kvGet(key);
    if (!row) throw new Error('ranked_match_not_found');
    const match = payload(row);
    if (isRankedTerminal(match.status) || match.status === 'settling') {
      return match.status === 'settling' ? settleRankedMatch(matchId) : reconcileRankedEconomy(match);
    }
    if (match.status === 'forfeit_pending') {
      return num(match.forfeit?.deadlineAt) <= now() ? settleRankedMatch(matchId) : match;
    }
    if (match.status !== 'pending') return match;
    const submissions = Object.values(match.submissions || {});
    const age = now() - num(match.createdAt);
    if (submissions.length === 1) {
      const submittedAt = num(submissions[0]?.submittedAt);
      if (submittedAt > 0 && now() - submittedAt >= RANKED_SUBMISSION_TIMEOUT_MS) {
        const disputed = transitionRankedMatch(match, 'disputed', { reason: 'ranked_peer_submission_timeout', extra: { validation: { ok: false, reason: 'ranked_peer_submission_timeout' } } });
        if (await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: num(row.expires_at), data: disputed })) {
          return reconcileRankedEconomy(disputed);
        }
        continue;
      }
    }
    if (submissions.length === 0 && age >= RANKED_ABANDONED_TIMEOUT_MS) {
      const aborted = transitionRankedMatch(match, 'aborted', { reason: 'ranked_abandoned' });
      if (await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: num(row.expires_at), data: aborted })) {
        return reconcileRankedEconomy(aborted);
      }
      continue;
    }
    return match;
  }
  throw new Error('ranked_reconcile_conflict');
}
function publicRankedMatch(match, playerId) {
  return {
    matchId: match.matchId,
    roomId: match.roomId,
    gameId: match.gameId,
    status: match.status,
    terminal: isRankedTerminal(match.status),
    terminalReason: safe(match.terminalReason || ''),
    terminalActorId: safe(match.terminalActorId || ''),
    participants: match.participants,
    submitted: !!match.submissions?.[playerId],
    submissions: Object.keys(match.submissions || {}).length,
    validation: match.validation || null,
    settlement: match.settlement || null,
    rps: publicRankedRps(match, playerId),
    forfeit: match.forfeit ? { loserId: match.forfeit.loserId, reason: match.forfeit.reason, requestedAt: num(match.forfeit.requestedAt), deadlineAt: num(match.forfeit.deadlineAt) } : null,
    economy: match.economy || { required: false, status: 'not_required' },
    createdAt: num(match.createdAt),
    updatedAt: num(match.updatedAt),
    preparationDeadlineAt: roomLifecycle.deadline(match),
    battleStartedAt: num(match.battleStartedAt),
    terminalAt: num(match.terminalAt),
    settledAt: num(match.settledAt),
    refundedAt: num(match.refundedAt)
  };
}
async function actionRankedMatchPrepare(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const roomId = sanitizeId(body.roomId);
  const roomSecret = safe(body.roomSecret);
  const roomRow = roomId ? await kvGet(`room:${roomId}`) : null;
  const room = payload(roomRow);
  if (!roomRow || room.roomSecretHash !== hash(roomSecret)) {
    return { ok: false, reason: 'room_not_found' };
  }
  if (room.gameId === RANKED_GAME_ID && roomLifecycle.preparationExpired(room, now())) {
    const checked = await checkRoomPreparation(roomId, roomRow);
    if (checked?.status === 'closed') return { ok: false, reason: 'room_closed' };
  }
  if (room.gameId !== RANKED_GAME_ID || room.ranked !== true || room.matchMode !== 'ranked') {
    return { ok: false, reason: 'ranked_room_required' };
  }
  if (!isRoomParticipant(room, playerId)) {
    return { ok: false, reason: 'room_forbidden' };
  }
  const participants = [sanitizeId(room.hostPlayerId), sanitizeId(room.guestPlayerId)].filter(Boolean);
  if (participants.length !== 2 || new Set(participants).size !== 2) {
    return { ok: false, reason: 'ranked_two_players_required' };
  }
  let matchId = '';
  for (let attempt = 0; attempt < 8; attempt++) {
    const currentRoomRow = attempt === 0 ? roomRow : await kvGet(`room:${roomId}`);
    if (!currentRoomRow) {
      throw new Error('room_not_found');
    }
    const currentRoom = payload(currentRoomRow);
    if (currentRoom.status === 'closed') throw rankedRpsError('room_closed', 410);
    if (!currentRoom.rankedMatchId && roomLifecycle.preparationExpired(currentRoom, now())) throw rankedRpsError('room_preparation_expired', 410);
    const currentMatchId = sanitizeId(currentRoom.rankedMatchId, 120);
    const currentMatchRow = currentMatchId ? await kvGet(rankedMatchKey(currentMatchId)) : null;
    const currentMatch = payload(currentMatchRow);
    if (currentMatchId && !currentMatchRow) {
      const reservationAge = now() - num(currentRoom.rankedPreparedAt);
      if (reservationAge < 3000) {
        await new Promise(resolve => setTimeout(resolve, 100));
        continue;
      }
      const cleared = await kvCompareAndPut({ row: currentRoomRow, type: 'room', owner: currentRoom.hostPlayerId, expiresAt: num(currentRoomRow.expires_at), data: { ...currentRoom, rankedMatchId: '', rankedPreparedAt: 0, updatedAt: now() } });
      if (!cleared) continue;
      continue;
    }
    const terminal = isRankedTerminal(currentMatch.status);
    if (currentMatchRow && !terminal) {
      matchId = currentMatchId;
      break;
    }
    const candidate = rid('ranked');
    const preparedAt = now();
    const candidateKey = rankedMatchKey(candidate);
    const candidateExpiresAt = Math.max(num(currentRoom.reconnectUntil), preparedAt + 7 * 86400000);
    try {
      await kvInsert({
        pk: candidateKey,
        type: 'rankedMatch',
        owner: roomId,
        expiresAt: candidateExpiresAt,
        data: {
          version: 2,
          expiresAt: candidateExpiresAt,
          matchId: candidate,
          roomId,
          gameId: RANKED_GAME_ID,
          participants,
          status: 'pending',
          preparationDeadlineAt: terminal ? now() + roomLifecycle.PREPARATION_MS : roomLifecycle.deadline(currentRoom),
          rps: { version: 1, status: 'waiting', currentRound: 1, firstPlayerId: '', rounds: {}, updatedAt: preparedAt },
          submissions: {},
          economy: { required: true, status: 'locking', stakeEach: RANKED_STAKE_AMOUNT, escrow: RANKED_STAKE_AMOUNT * 2, lockedPlayers: 0, participants: 2, fundedAt: 0, paidAt: 0, refundedAt: 0, updatedAt: preparedAt },
          createdAt: preparedAt,
          updatedAt: preparedAt
        }
      });
    } catch {
      continue;
    }
    const changed = await kvCompareAndPut({ row: currentRoomRow, type: 'room', owner: currentRoom.hostPlayerId, expiresAt: num(currentRoomRow.expires_at), data: { ...currentRoom, rankedMatchId: candidate, rankedPreparedAt: preparedAt, updatedAt: preparedAt } });
    if (!changed) {
      await kvDelete(candidateKey).catch(() => null);
      continue;
    }
    matchId = candidate;
    break;
  }
  if (!matchId) {
    throw new Error('ranked_match_prepare_conflict');
  }
  const matchRow = await kvGet(rankedMatchKey(matchId));
  const match = payload(matchRow);
  if (!matchRow) {
    throw new Error('ranked_match_not_ready');
  }
  await getOrCreateRankedEscrow(match);
  return { ok: true, playerId, peerPlayerId: otherRankedPlayer(participants, playerId), match: publicRankedMatch(match, playerId) };
}
async function actionRankedMatchSubmit(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const matchId = sanitizeId(body.matchId, 120);
  const key = rankedMatchKey(matchId);
  if (!matchId) throw new Error('ranked_match_required');
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await kvGet(key);
    if (!row) throw new Error('ranked_match_not_found');
    const match = payload(row);
    if (!match.participants?.includes(playerId)) {
      throw new Error('ranked_match_forbidden');
    }
    if (isRankedTerminal(match.status)) {
      return { ok: true, duplicate: true, match: publicRankedMatch(match, playerId) };
    }
    if (match.status !== 'pending') {
      throw rankedRpsError('ranked_submission_match_not_pending');
    }
    if (!sanitizeId(match.rps?.firstPlayerId, 96)) {
      throw rankedRpsError('ranked_rps_not_resolved');
    }
    const submission = normalizeRankedSubmission(body.submission || body, playerId);
    const old = match.submissions?.[playerId];
    if (old) {
      if (old.transcriptHash !== submission.transcriptHash || old.boardCommit !== submission.boardCommit || old.result !== submission.result) {
        throw new Error('ranked_submission_conflict');
      }
      const settled = await settleRankedMatch(matchId);
      return { ok: true, duplicate: true, match: publicRankedMatch(settled, playerId) };
    }
    const next = { ...match, submissions: { ...(match.submissions || {}), [playerId]: submission }, updatedAt: now() };
    if (!(await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: num(row.expires_at), data: next }))) {
      continue;
    }
    const settled = await settleRankedMatch(matchId);
    return { ok: true, duplicate: false, match: publicRankedMatch(settled, playerId) };
  }
  throw new Error('ranked_submission_conflict');
}
async function actionRankedMatchAbort(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const matchId = sanitizeId(body.matchId, 120);
  const reason = sanitizeId(body.reason || 'disconnect', 80);
  if (!matchId) throw new Error('ranked_match_required');
  const key = rankedMatchKey(matchId);
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await kvGet(key);
    if (!row) throw new Error('ranked_match_not_found');
    const match = payload(row);
    if (!match.participants?.includes(playerId)) {
      throw new Error('ranked_match_forbidden');
    }
    if (isRankedTerminal(match.status)) {
      const current = await reconcileRankedEconomy(match);
      return { ok: true, duplicate: true, match: publicRankedMatch(current, playerId) };
    }
    if (['pending', 'forfeit_pending'].includes(match.status) && !roomLifecycle.started(match)) {
      const current = await expireRankedPreparation(matchId, { cancel: true, actorId: playerId });
      return { ok: true, match: publicRankedMatch(current, playerId) };
    }
    if (match.status === 'settling') {
      const current = await settleRankedMatch(matchId);
      return { ok: true, duplicate: true, match: publicRankedMatch(current, playerId) };
    }
    const explicit = ['surrender', 'user_exit'].includes(reason);
    const requestedAt = now();
    const deadlineAt = explicit ? requestedAt : requestedAt + RANKED_FORFEIT_GRACE_MS;
    const next = transitionRankedMatch(match, 'forfeit_pending', { reason, actorId: playerId, extra: { forfeit: { loserId: playerId, winnerId: otherRankedPlayer(match.participants, playerId), reason, explicit, requestedAt, deadlineAt } } });
    if (!(await kvCompareAndPut({ row, type: 'rankedMatch', owner: match.roomId, expiresAt: num(row.expires_at), data: next }))) {
      continue;
    }
    const current = explicit ? await settleRankedMatch(matchId) : next;
    return { ok: true, duplicate: false, match: publicRankedMatch(current, playerId) };
  }
  throw new Error('ranked_abort_conflict');
}
async function actionRankedMatchAudit(event, body) {
  const admin = headerValue(event, 'x-vi3-admin') || safe(body.adminSecret);
  if (!CFG.adminSecret || !timingSafeEqualText(admin, CFG.adminSecret)) throw rankedRpsError('ranked_audit_forbidden', 403);
  const matchId = sanitizeId(body.matchId, 120);
  if (!matchId) throw new Error('ranked_match_required');
  const row = await kvGet(rankedMatchKey(matchId));
  if (!row) throw new Error('ranked_match_not_found');
  const match = payload(row);
  const escrow = payload(await kvGet(rankedEscrowKey(matchId)));
  const wallets = [];
  for (const playerId of match.participants || []) {
    // Deliberately read-only: unlike getOrCreateShardWallet this never writes.
    const wallet = payload(await kvGet(walletKey(playerId)));
    const operations = {};
    for (const kind of ['stake', 'payout', 'refund']) {
      const op = wallet.operations?.[walletOperationId(kind, matchId, playerId)];
      operations[kind] = op ? { kind: op.kind, amount: op.amount, delta: op.delta, at: op.at } : null;
    }
    wallets.push({ playerId, lock: num(wallet.locks?.[matchId]), operations });
  }
  return { ok: true, readOnly: true, match: { matchId, status: match.status,
    terminalReason: match.terminalReason, battleStartedAt: num(match.battleStartedAt),
    preparationDeadlineAt: roomLifecycle.deadline(match), firstPlayerId: match.rps?.firstPlayerId || '',
    economy: match.economy, settlement: match.settlement }, escrow, wallets };
}
async function actionRankedMatchCleanup(event, body) {
  const admin = headerValue(event, 'x-vi3-admin') || safe(body.adminSecret);
  const scheduler = headerValue(event, 'x-vi3-scheduler') || safe(body.schedulerSecret);
  const adminAllowed = !!CFG.adminSecret && timingSafeEqualText(admin, CFG.adminSecret);
  const schedulerAllowed = !!CFG.schedulerSecret && timingSafeEqualText(scheduler, CFG.schedulerSecret);
  if (!adminAllowed && !schedulerAllowed) {
    const error = new Error('bad_ranked_cleanup_secret');
    error.httpStatus = 403;
    throw error;
  }
  const limit = Math.max(1, Math.min(100, Math.floor(num(body.limit, 30))));
  const checkpoint = payload(await kvGet('maintenance:ranked_cleanup_v12'));
  const results = [];
  const cursors = {};
  const due = await kvPrefixOrdered('rankedPrep:', limit, '', `rankedPrep:${String(now() + 1).padStart(16, '0')}:`);
  for (const row of due) {
    const item = payload(row);
    try {
      const room = await checkRoomPreparation(item.roomId);
      if (room?.rankedMatchId) {
        const match = payload(await kvGet(rankedMatchKey(room.rankedMatchId)));
        if (isRankedTerminal(match.status) && !['paid', 'refunded', 'not_required'].includes(match.economy?.status)) {
          await reconcileRankedEconomy(match);
        }
      }
      await kvDelete(row.pk);
      results.push({ kind: 'deadline', to: room?.status || 'gone' });
    } catch (error) {
      results.push({ kind: 'deadline', to: 'error', error: safe(error?.message) });
    }
  }
  let scanned = due.length;
  for (const [kind, prefix] of [['matches', 'rankedMatch:'], ['rooms', 'room:']]) {
    const after = safe(checkpoint[kind]);
    const scanLimit = Math.min(limit, 10);
    const rows = await kvPrefixOrdered(prefix, scanLimit, after.startsWith(prefix) ? after : '');
    scanned += rows.length;
    let failed = false;
    for (const row of rows) {
      const item = payload(row);
      if (kind === 'rooms' && item.gameId !== RANKED_GAME_ID) continue;
      if (kind === 'matches' && (!item.matchId || (isRankedTerminal(item.status) && ['paid', 'refunded', 'not_required'].includes(item.economy?.status)))) continue;
      try {
        const current = kind === 'matches' ? await reconcileRankedMatch(item.matchId) : await checkRoomPreparation(item.roomId);
        if (current && (current.status !== item.status || current.economy?.status !== item.economy?.status)) results.push({ kind, from: item.status, to: current.status, economy: current.economy?.status || '' });
      } catch (error) {
        failed = true;
        results.push({ kind, to: 'error', error: safe(error?.message) });
      }
    }
    // Persist traversal even on broken legacy matches; otherwise one old error starves all future rooms.
    cursors[kind] = rows.length === scanLimit ? safe(rows[rows.length - 1]?.pk) : '';
  }
  await kvPut({ pk: 'maintenance:ranked_cleanup_v12', type: 'maintenance', owner: '', data: { ...cursors, updatedAt: now() } });
  return { ok: true, revision: '20261214-stability-14', scanned, changed: results.filter(r => r.to !== 'error').length, errors: results.filter(r => r.to === 'error').length, more: due.length === limit || !!(cursors.matches || cursors.rooms), results };
}

async function actionRankedMatchStatus(event, body) {
  const { playerId, matchId, match } = await requireRankedMatchPlayer(event, body, { checkExpiry: false });
  if (isRankedTerminal(match.status) || match.status === 'settling') {
    return { ok: true, match: publicRankedMatch(match, playerId), settlementPending: !['paid','refunded','not_required'].includes(match.economy?.status) };
  }
  const submissions = Object.values(match.submissions || {});
  const noSubmissionDue = submissions.length === 0 && now() - num(match.createdAt) < RANKED_ABANDONED_TIMEOUT_MS;
  const oneSubmissionNotDue = submissions.length === 1 && num(submissions[0]?.submittedAt) > 0 && now() - num(submissions[0].submittedAt) < RANKED_SUBMISSION_TIMEOUT_MS;
  if (match.status === 'pending' && (roomLifecycle.started(match) || !roomLifecycle.preparationExpired(match, now())) && (noSubmissionDue || oneSubmissionNotDue)) {
    return { ok: true, match: publicRankedMatch(match, playerId), nextPollMs: 6000 };
  }
  const current = await reconcileRankedMatch(matchId);
  return { ok: true, match: publicRankedMatch(current, playerId), nextPollMs: 6000 };
}
async function actionRankedStatsGet(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const profile = payload(await kvGet(`profile:${playerId}`));
  return { ok: true, source: 'server_validated', stats: publicRankedStats(profile) };
}
async function actionLeaderboardV2Get(event, body) {
  await requirePlayer(event, body);
  const rows = await kvPrefix('profile:', 1000);
  const leaders = rows
    .map(payload)
    .filter(profile => num(profile.rankedMatches) > 0)
    .sort((a, b) => num(b.rating, 1000) - num(a.rating, 1000) || num(b.rankedWins) - num(a.rankedWins))
    .slice(0, 50)
    .map(profile => ({ playerId: profile.friendId, displayName: profile.displayName, avatarUrl: profile.avatarUrl, rating: num(profile.rating, 1000), wins: num(profile.rankedWins), losses: num(profile.rankedLosses), matches: num(profile.rankedMatches) }));
  return { ok: true, version: 2, legacyFrozen: false, leaders };
}
async function actionRtcConfig(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const iceServers = [{ urls: 'stun:stun.sipnet.ru:3478' }, { urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }];
  const temporaryTurn = !CFG.turnDisabled && CFG.turnUrls.length && CFG.turnSharedSecret;
  const staticTurn = !CFG.turnDisabled && CFG.turnUrls.length && CFG.turnUsername && CFG.turnCredential;
  if (temporaryTurn) {
    const expires = Math.floor(Date.now() / 1000) + CFG.turnCredentialTtlSec;
    const username = `${expires}:${playerId}`;
    const credential = crypto.createHmac('sha1', CFG.turnSharedSecret).update(username).digest('base64');
    iceServers.unshift({ urls: CFG.turnUrls, username, credential });
  } else if (staticTurn) {
    iceServers.unshift({ urls: CFG.turnUrls, username: CFG.turnUsername, credential: CFG.turnCredential });
  }
  const hasTurn = !!(temporaryTurn || staticTurn);
  return { ok: true, iceServers, hasTurn, temporaryCredentials: !!temporaryTurn, expiresInSec: temporaryTurn ? CFG.turnCredentialTtlSec : 0, turnDisabled: CFG.turnDisabled };
}
function webPushEndpointKey(endpointHash) {
  return `webPushEndpoint:${sanitizeId(endpointHash, 64)}`;
}

async function deleteWebPushSubscriptionRow(row) {
  if (!row?.pk || !row?.payload_json) return false;
  const data = payload(row);
  const endpointHash = sanitizeId(data.endpointHash, 64);
  const deleted = await kvDeleteIfPayload(row.pk, row.payload_json).catch(() => false);
  if (!deleted) return false;

  const remaining = await kvGet(row.pk).catch(() => null);
  if (remaining || !endpointHash) return !remaining;

  const indexKey = webPushEndpointKey(endpointHash);
  const indexRow = await kvGet(indexKey).catch(() => null);
  const index = payload(indexRow);
  const sameGeneration =
    safe(index.subscriptionKey) === safe(row.pk) &&
    num(index.updatedAt) === num(data.updatedAt) &&
    num(index.leaseExpiresAt) === num(data.leaseExpiresAt);

  if (indexRow?.payload_json && sameGeneration) {
    await kvDeleteIfPayload(indexKey, indexRow.payload_json).catch(() => false);
  }
  return true;
}

async function removeDeviceWebPushSubscriptions(playerId, deviceId, exceptEndpointHash = '') {
  const cleanPlayerId = sanitizeId(playerId, 96);
  const cleanDeviceId = sanitizeId(deviceId, 120);
  const except = sanitizeId(exceptEndpointHash, 64);
  if (!cleanPlayerId || !cleanDeviceId) return 0;
  const rows = await kvPrefix(`webPushSub:${cleanPlayerId}:`, 100);
  const targets = rows.filter(row => {
    const data = payload(row);
    return sanitizeId(data.deviceId, 120) === cleanDeviceId && sanitizeId(data.endpointHash, 64) !== except;
  });
  let removed = 0;
  for (const row of targets) {
    if (await deleteWebPushSubscriptionRow(row)) removed++;
  }
  return removed;
}

async function actionWebPushConfig(event, body) {
  return { ok: true, vapidPublicKey: CFG.vapidPublicKey, enabled: !!CFG.vapidPublicKey };
}
async function actionWebPushSubscribe(event, body) {
  const auth = await requirePlaybackDevice(event, body);
  const sub = body.subscription || {};
  const endpoint = safe(sub.endpoint || '');
  if (!endpoint) throw new Error('push_endpoint_required');

  const endpointHash = hash(endpoint).slice(0, 32);
  const subscriptionKey = `webPushSub:${auth.playerId}:${endpointHash}`;
  const endpointKey = webPushEndpointKey(endpointHash);
  const [oldRow, endpointRow] = await Promise.all([kvGet(subscriptionKey), kvGet(endpointKey)]);
  const old = payload(oldRow);
  const endpointOwner = payload(endpointRow);
  const at = now();
  const leaseExpiresAt = at + WEB_PUSH_LEASE_MS;

  const data = {
    ...old,
    playerId: auth.playerId,
    deviceId: auth.deviceId,
    endpointHash,
    subscription: sub,
    userAgent: safe(body.userAgent || '').slice(0, 220),
    createdAt: old.createdAt || at,
    updatedAt: at,
    leaseExpiresAt
  };

  await kvPut({
    pk: subscriptionKey,
    type: 'webPushSub',
    owner: auth.playerId,
    expiresAt: leaseExpiresAt,
    data
  });

  await kvPut({
    pk: endpointKey,
    type: 'webPushEndpoint',
    owner: auth.playerId,
    expiresAt: leaseExpiresAt,
    data: {
      endpointHash,
      playerId: auth.playerId,
      deviceId: auth.deviceId,
      subscriptionKey,
      updatedAt: at,
      leaseExpiresAt
    }
  });

  const previousSubscriptionKey = safe(endpointOwner.subscriptionKey);
  if (previousSubscriptionKey && previousSubscriptionKey !== subscriptionKey) {
    const previousRow = await kvGet(previousSubscriptionKey).catch(() => null);
    if (previousRow) await deleteWebPushSubscriptionRow(previousRow).catch(() => false);
  }

  const replacedForDevice = await removeDeviceWebPushSubscriptions(auth.playerId, auth.deviceId, endpointHash);

  return {
    ok: true,
    endpointHash,
    deviceId: auth.deviceId,
    leaseExpiresAt,
    replacedForDevice,
    transferredEndpoint: !!previousSubscriptionKey && previousSubscriptionKey !== subscriptionKey
  };
}
async function actionWebPushUnsubscribe(event, body) {
  const auth = await requirePlayer(event, body);
  const endpoint = safe(body.endpoint || body.subscription?.endpoint || '');
  if (!endpoint) return { ok: true, removed: false };
  const endpointHash = hash(endpoint).slice(0, 32);
  const row = await kvGet(`webPushSub:${auth.playerId}:${endpointHash}`);
  if (!row) return { ok: true, removed: false };
  const removed = await deleteWebPushSubscriptionRow(row);
  return { ok: true, removed };
}
function nearbyCode() {
  return String(crypto.randomInt(100000, 999999));
}
async function actionNearbyFriendCreate(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const inv = await actionFriendInviteCreate(event, body);
  const code = nearbyCode();
  const expiresAt = now() + CFG.nearbyTtlMs;
  await kvPut({ pk: `nearbyFriend:${code}`, type: 'nearbyFriend', owner: playerId, expiresAt, data: { code, fromPlayerId: playerId, inviteId: inv.inviteId, secret: inv.secret, createdAt: now(), expiresAt } });
  return { ok: true, code, inviteId: inv.inviteId, secret: inv.secret, expiresAt };
}
async function actionNearbyFriendJoin(event, body) {
  await requirePlayer(event, body);
  const code = safe(body.code || '')
    .replace(/\D/g, '')
    .slice(0, 6);
  if (!code) throw new Error('nearby_code_required');
  const row = await kvGet(`nearbyFriend:${code}`);
  const data = payload(row);
  if (!row || !data.inviteId || !data.secret) return { ok: false, reason: 'nearby_code_not_found' };
  return actionFriendInviteAccept(event, { ...body, inviteId: data.inviteId, secret: data.secret });
}
async function actionNearbyGameCreate(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const gameId = sanitizeId(body.gameId || 'war_hearts');
  let roomId = sanitizeId(body.roomId || '');
  let roomSecret = safe(body.roomSecret || body.secret || body.key || '');
  if (roomId && roomSecret) {
    const row = await kvGet(`room:${roomId}`);
    const room = payload(row);
    if (!row || room.roomSecretHash !== hash(roomSecret)) return { ok: false, reason: 'room_not_found' };
    if (room.hostPlayerId !== playerId) return { ok: false, reason: 'room_owner_forbidden' };
  } else {
    const room = await actionRoomCreate(event, body);
    roomId = room.roomId;
    roomSecret = room.roomSecret;
  }
  const code = nearbyCode();
  const expiresAt = now() + CFG.nearbyTtlMs;
  await kvPut({ pk: `nearbyGame:${code}`, type: 'nearbyGame', owner: playerId, expiresAt, data: { code, gameId, fromPlayerId: playerId, roomId, roomSecret, createdAt: now(), expiresAt } });
  return { ok: true, code, gameId, roomId, roomSecret, expiresAt };
}
async function actionNearbyGameJoin(event, body) {
  await requirePlayer(event, body);
  const code = safe(body.code || '')
    .replace(/\D/g, '')
    .slice(0, 6);
  if (!code) throw new Error('nearby_game_code_required');
  const row = await kvGet(`nearbyGame:${code}`);
  const data = payload(row);
  if (!row || !data.roomId || !data.roomSecret) return { ok: false, reason: 'nearby_game_not_found' };
  return { ok: true, gameId: sanitizeId(data.gameId || 'war_hearts'), roomId: data.roomId, roomSecret: data.roomSecret, expiresAt: data.expiresAt };
}
// ─── LAN Wi-Fi: регистрация и разрешение кодов комнат ───────────────────────
async function actionLanCodeRegister(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const code = safe(body.code || '')
    .replace(/\D/g, '')
    .slice(0, 6);
  const roomId = sanitizeId(body.roomId);
  const roomSecret = safe(body.roomSecret);
  if (code.length !== 6) throw new Error('lan_code_required');
  if (!roomId || !roomSecret) throw new Error('room_data_required');
  const roomRow = await kvGet(`room:${roomId}`);
  const room = payload(roomRow);
  if (!roomRow || room.roomSecretHash !== hash(roomSecret)) return { ok: false, reason: 'room_not_found' };
  if (room.hostPlayerId !== playerId) return { ok: false, reason: 'room_owner_forbidden' };
  if (room.status === 'closed') return { ok: false, reason: 'room_closed' };
  const isWarHearts = room.gameId === 'war_hearts';
  if (isWarHearts && body.ranked !== true) return { ok: false, reason: 'war_hearts_ranked_required' };
  const codeKey = `lanCode:${code}`;
  if (await kvGet(codeKey)) return { ok: false, reason: 'lan_code_taken' };
  const ranked = isWarHearts || body.ranked === true;
  const localOnly = isWarHearts || body.localOnly === true;
  const ttlMs = Math.min(600000, Math.max(60000, num(body.ttlMs, 300000)));
  const createdAt = now();
  const expiresAt = createdAt + ttlMs;
  const matchMode = ranked ? 'ranked' : 'casual';
  const modeChanged = room.ranked !== ranked || room.localOnly !== localOnly || room.matchMode !== matchMode;
  if (modeChanged) {
    room.ranked = ranked;
    room.localOnly = localOnly;
    room.matchMode = matchMode;
    room.updatedAt = createdAt;
    if (!await kvCompareAndPut({ row: roomRow, type: 'room', owner: room.hostPlayerId || playerId, expiresAt: num(roomRow.expires_at), data: room })) throw rankedRpsError('room_mode_conflict');
  }
  try {
    await kvInsert({ pk: codeKey, type: 'lanCode', owner: playerId, expiresAt, data: { code, roomId, roomSecret, gameId: room.gameId, ranked, localOnly, matchMode, hostPlayerId: playerId, createdAt, expiresAt } });
  } catch {
    return { ok: false, reason: 'lan_code_taken' };
  }
  return { ok: true, code, ranked, localOnly, matchMode: room.matchMode, expiresAt };
}
async function actionLanCodeResolve(event, body) {
  const { playerId } = await requirePlayer(event, body);
  const code = safe(body.code || '')
    .replace(/\D/g, '')
    .slice(0, 6);
  if (code.length !== 6) throw new Error('lan_code_required');
  const row = await kvGet(`lanCode:${code}`);
  const data = payload(row);
  if (!row || !data.roomId || !data.roomSecret) return { ok: false, reason: 'lan_room_not_found' };
  if (data.hostPlayerId === playerId) return { ok: false, reason: 'lan_self_join_forbidden' };
  const roomRow = await kvGet(`room:${sanitizeId(data.roomId)}`);
  const room = payload(roomRow);
  if (!roomRow || room.roomSecretHash !== hash(data.roomSecret)) return { ok: false, reason: 'lan_room_not_found' };
  if (room.status === 'closed' || num(room.closedAt) > 0) return { ok: false, reason: 'room_closed' };
  if (room.gameId === 'war_hearts' && room.ranked !== true) return { ok: false, reason: 'war_hearts_ranked_required' };
  return {
    ok: true,
    code: data.code,
    roomId: data.roomId,
    roomSecret: data.roomSecret,
    gameId: room.gameId,
    ranked: room.gameId === 'war_hearts' || data.ranked === true,
    localOnly: room.gameId === 'war_hearts' || data.localOnly === true,
    matchMode: room.gameId === 'war_hearts' ? 'ranked' : safe(data.matchMode || 'casual'),
    hostPlayerId: data.hostPlayerId,
    expiresAt: data.expiresAt
  };
}
function loyaltyNotificationForDue(due, state) {
  if (due.kind === 'LOYALTY_VACATION_ENDING') {
    return { title: '🛡️ Пауза скоро закончится', body: 'Остались сутки. После окончания у вас будет 24 часа, чтобы сохранить Преданность ⚡', tag: `loyalty-vacation-ending-${state.cycleId}`, requireInteraction: false };
  }
  if (due.kind === 'LOYALTY_VACATION_ENDED') {
    return { title: '⚡ Преданность снова активна', body: 'Пауза закончилась. Зайдите в течение 24 часов и проявите активность, чтобы сохранить прогресс.', tag: `loyalty-vacation-ended-${state.cycleId}`, requireInteraction: true };
  }
  return { title: '⚡ Сохраните Преданность', body: `До окончания текущего дня Преданности остался один час. Проявите активность, чтобы сохранить серию и получить следующий бонус.`, tag: `loyalty-reminder-${state.cycleId}`, requireInteraction: false };
}
async function retryLoyaltyDue(row, due) {
  if (due.attempts >= LOYALTY_DUE_RETRY_LIMIT) {
    await kvDelete(row.pk).catch(() => null);
    return false;
  }
  const retryAt = now() + LOYALTY_DUE_BUCKET_MS;
  await kvPut({ pk: loyaltyDueKey({ ...due, targetAt: retryAt }), type: 'loyaltyDue', owner: due.playerId, expiresAt: retryAt + 24 * 60 * 60 * 1000, data: { ...due, targetAt: retryAt, attempts: due.attempts + 1 } });
  await kvDelete(row.pk).catch(() => null);
  return true;
}
async function actionLoyaltyDueRun(event, body) {
  const secret = headerValue(event, 'x-vi3-scheduler') || safe(body.schedulerSecret);
  if (!CFG.schedulerSecret || !timingSafeEqualText(secret, CFG.schedulerSecret)) {
    const error = new Error('bad_scheduler_secret');
    error.httpStatus = 403;
    throw error;
  }
  const currentBucket = Math.ceil(now() / LOYALTY_DUE_BUCKET_MS);
  const runLimit = Math.max(1, Math.min(100, Math.floor(num(body.limit, 50))));
  const rows = await kvPrefixOrdered('loyaltyDue:', Math.max(runLimit * 2, 100));
  const dueRows = rows.filter(row => normalizeLoyaltyDue(payload(row)).targetAt <= now()).slice(0, runLimit);
  let sent = 0;
  let stale = 0;
  let retried = 0;
  for (const row of dueRows) {
    const due = normalizeLoyaltyDue(payload(row));
    if (!due.playerId || due.targetAt > now()) {
      continue;
    }
    const { row: stateRow, state: stored } = await getOrCreateLoyaltyState(due.playerId);
    const materialized = materializeLoyaltyVacation(stored);
    let state = materialized.state;
    if (materialized.changed) {
      const changed = await kvCompareAndPut({ row: stateRow, type: 'loyaltyState', owner: due.playerId, data: state });
      if (!changed) {
        await retryLoyaltyDue(row, due);
        retried++;
        continue;
      }
    }
    const windowState = loyaltyWindowSnapshot(state);
    const relevant =
      state.reminderEnabled &&
      due.revision === state.scheduleRevision &&
      ((due.kind === 'LOYALTY_REMINDER' && !state.vacation.active && !windowState.activityAccounted && windowState.deadlineAt > now()) ||
        (due.kind === 'LOYALTY_VACATION_ENDING' && state.vacation.active && state.vacation.endsAt > now()) ||
        (due.kind === 'LOYALTY_VACATION_ENDED' && !state.vacation.active && state.vacation.resumeDeadlineAt > 0));
    if (!relevant) {
      await kvDelete(row.pk).catch(() => null);
      stale++;
      continue;
    }
    const message = loyaltyNotificationForDue(due, state);
    const push = await sendSystemWebPush({ toPlayerId: due.playerId, ...message, url: './?openLoyalty=1', kind: due.kind });
    if (push?.ok === true) {
      await kvDelete(row.pk).catch(() => null);
      sent++;
    } else {
      await retryLoyaltyDue(row, due);
      retried++;
    }
  }
  return { ok: true, scanned: rows.length, due: dueRows.length, sent, stale, retried, bucket: currentBucket };
}
const privateInviteActions = require('./private-invites')({requirePlayer,requireFriendship,kvGet,kvGetBatch,kvPut,kvInsert,kvCompareAndPut,kvDeleteIfPayload,kvPrefixOrdered,payload,now,rid,hash,safe,sanitizeId,enforceRateLimit,sendSystemWebPush,actionRoomCreate,claimAccountGame,releaseAccountGame,bumpInboxHead,chatHeadEnabled:CFG.chatHeadEnabled});
const ACTIONS = {
  social_session_issue: actionSocialSessionIssue,
  timezone_policy_get: actionTimezonePolicyGet,
  timezone_policy_set: actionTimezonePolicySet,
  account_device_list: actionAccountDeviceList,
  account_device_update: actionAccountDeviceUpdate,
  account_device_initialize: actionAccountDeviceInitialize,
  backup_device_authorize: actionBackupDeviceAuthorize,
  backup_sync_claim: actionBackupSyncClaim,
  backup_sync_authorize: actionBackupSyncAuthorize,
  backup_sync_renew: actionBackupSyncRenew,
  backup_sync_complete: actionBackupSyncComplete,
  backup_sync_release: actionBackupSyncRelease,
  backup_sync_status: actionBackupSyncStatus,
  playback_state_get: actionPlaybackStateGet,
  playback_claim: actionPlaybackClaim,
  playback_release: actionPlaybackRelease,
  playback_transfer_prepare: actionPlaybackTransferPrepare,
  playback_transfer_commit: actionPlaybackTransferCommit,
  player_register: actionPlayerRegister,
  presence_heartbeat: actionHeartbeat,
  friend_status_check: actionFriendStatus,
  friend_invite_create: actionFriendInviteCreate,
  friend_invite_get: actionFriendInviteGet,
  friend_invite_accept: actionFriendInviteAccept,
  game_reset_waiting: actionGameResetWaiting,
  game_draft: actionGameDraft,
  game_resume: actionGameResume,
  game_invite_decline: actionGameInviteDecline,
  game_invite_create_v2: privateInviteActions.game_invite_create_v2,
  game_invite_get_v2: privateInviteActions.game_invite_get_v2,
  game_invite_list_v2: privateInviteActions.game_invite_list_v2,
  game_invite_respond_v2: privateInviteActions.game_invite_respond_v2,
  game_invite_connect_v2: privateInviteActions.game_invite_connect_v2,
  game_invite_blocks_v2: privateInviteActions.game_invite_blocks_v2,
  game_invite_block_v2: privateInviteActions.game_invite_block_v2,

  game_invite_sweep: actionGameInviteSweep,
  game_legacy_purge: actionGameLegacyPurge,
  room_create: actionRoomCreate,
  room_join: actionRoomJoin,
  room_join_token_create: actionRoomJoinTokenCreate,
  room_join_token_redeem: actionRoomJoinTokenRedeem,
  room_get: actionRoomGet,
  room_close: actionRoomClose,
  room_set_mode: actionRoomSetMode,
  signal_send: actionSignalSend,
  signal_poll: actionSignalPoll,
  ranked_match_prepare: actionRankedMatchPrepare,
  ranked_stake_prepare: actionRankedStakePrepare,
  ranked_rps_commit: actionRankedRpsCommit,
  ranked_rps_reveal: actionRankedRpsReveal,
  ranked_match_submit: actionRankedMatchSubmit,
  ranked_match_status: actionRankedMatchStatus,
  ranked_match_abort: actionRankedMatchAbort,
  ranked_match_cleanup: actionRankedMatchCleanup,
  ranked_match_audit: actionRankedMatchAudit,
  leaderboard_v2_get: actionLeaderboardV2Get,
  ranked_stats_get: actionRankedStatsGet,
  wallet_get: actionWalletGet,
  wallet_registration_backfill: actionWalletRegistrationBackfill,
  wallet_purchase_avatar: actionWalletPurchaseAvatar,
  wallet_refund_avatar: actionWalletRefundAvatar,
  favorite_state_get: actionFavoriteStateGet,
  favorite_state_mutate: actionFavoriteStateMutate,
  favorite_state_reconcile: actionFavoriteStateReconcile,
  listen_session_start: actionListenSessionStart,
  listen_session_heartbeat: actionListenSessionHeartbeat,
  listen_session_complete: actionListenSessionComplete,
  logical_listen_get: actionLogicalListenGet,
  achievement_reward_status: actionAchievementRewardStatus,
  loyalty_preference_set: actionLoyaltyPreferenceSet,
  loyalty_vacation_set: actionLoyaltyVacationSet,
  loyalty_due_run: actionLoyaltyDueRun,
  music_feature_use: actionMusicFeatureUse,
  pwa_install_intent: actionPwaInstallIntent,
  pwa_launch_verify: actionPwaLaunchVerify,
  sleep_timer_start: actionSleepTimerStart,
  sleep_timer_complete: actionSleepTimerComplete,
  sleep_timer_cancel: actionSleepTimerCancel,
  rtc_config: actionRtcConfig,
  webpush_config: actionWebPushConfig,
  webpush_subscribe: actionWebPushSubscribe,
  webpush_unsubscribe: actionWebPushUnsubscribe,
  nearby_friend_create: actionNearbyFriendCreate,
  nearby_friend_join: actionNearbyFriendJoin,
  nearby_game_create: actionNearbyGameCreate,
  nearby_game_join: actionNearbyGameJoin,
  lan_code_register: actionLanCodeRegister,
  lan_code_resolve: actionLanCodeResolve,
  push_ack: actionPushAck,
  signal_ack: actionSignalAck,
  crypto_device_register: actionCryptoDeviceRegister,
  crypto_device_list: actionCryptoDeviceList,
  crypto_device_self_list: actionCryptoDeviceSelfList,
  crypto_device_revoke: actionCryptoDeviceRevoke,
  crypto_device_reset: actionCryptoDeviceReset,
  chat_settings_get: actionChatSettingsGet,
  chat_settings_set: actionChatSettingsSet,
  chat_purge_both: actionChatPurgeBoth,
  // ===== FRIENDS / E2EE V2 =====
  profile_set: actionProfileSet,
  profile_get: actionProfileGet,
  friends_snapshot: actionFriendsSnapshot,
  friend_list: actionFriendList,
  friend_remove: actionFriendRemove,
  presence_batch: actionPresenceBatch,
  push_send: actionPushSend,
  push_poll: actionPushPoll,
  chat_peer_register: actionChatPeerRegister,
  chat_peer_signal_send: actionChatPeerSignalSend,
  chat_peer_signal_poll: actionChatPeerSignalPoll,
  chat_peer_signal_ack: actionChatPeerSignalAck,
  chat_send_v2: actionChatSendV2,
  chat_send_batch_v2: actionChatSendBatchV2,
  chat_update_v2: actionChatUpdateV2,
  chat_delete_v2: actionChatDeleteV2,
  chat_sync: actionChatSync,
  chat_poll: actionChatPoll,
  chat_message_get: actionChatMessageGet,
  chat_clear: actionChatClear,
  chat_delivery: actionChatDelivered,
  chat_read: actionChatRead,
  voice_history: actionVoiceHistory,
  voice_call_create: actionVoiceCallCreate,
  voice_call_join: actionVoiceCallJoin,
  voice_call_end: actionVoiceCallEnd
};
const handleRequest = async event => {
  const method = safe(event.httpMethod || event.requestContext?.http?.method || event.requestContext?.httpMethod || '').toUpperCase();
  if (method === 'OPTIONS') return { statusCode: 200, headers: corsHeaders(event), body: '' };
  const body = parseBody(event);
  const action = safe(body.action || body.mode || event.queryStringParameters?.action || event.queryStringParameters?.mode || 'ping');
  const usage = currentUsage();
  if (usage) {
    usage.action = /^[a-zA-Z0-9_:-]{1,100}$/.test(action) ? action : 'unknown';
    const trace = safe(headerValue(event, 'x-vi3-correlation'));
    usage.correlationKey = /^cu_[a-f0-9]{32}$/.test(trace) ? trace : '';
  }
  try {
    if (action === 'ping') {
      return reply(event, 200, {
        ok: true,
        service: 'vi3-signaling',
        gameLifecycle: { revision: '20261214-stability-14', preparationTtlMs: roomLifecycle.PREPARATION_MS, battleBoundary: 'server_rps_resolved', expiryPolicy: 'idle_lease_no_runner', cleanupAction: 'ranked_match_cleanup' },
        ydbConfigured: !!(CFG.endpoint && CFG.database),
        ydbMetadataAuthAvailable,
        table: TABLE,
        actions: Object.keys(ACTIONS).length,
        turnDisabled: CFG.turnDisabled,
        webPushConfigured: !!(CFG.webPushFunctionUrl && CFG.webPushSecret),
        vapidPublicConfigured: !!CFG.vapidPublicKey,
        socialSessionConfigured: !!CFG.socialSessionSecret,
        authMode: 'signed-social-session-only',
        backupDeviceAuthorization: {
          enabled: true,
          action: 'backup_device_authorize',
          version: 2,
          authority: 'server_account_device',
          initializationAction: 'account_device_initialize',
          initializationModes: ['new', 'inherit'],
          compatibleSettingsInheritance: true,
          identityInheritance: false
        },
        chatE2eeV2: CFG.chatE2eeV2,
        chatHeadEnabled: CFG.chatHeadEnabled,
        chatMode: 'e2ee-v2-only',
        temporaryTurnConfigured: !!CFG.turnSharedSecret,
        listeningReceipts: {
          enabled: true,
          shadow: CFG.listeningReceiptsShadow,
          validListenMinSec: LISTEN_VALID_MIN_SEC,
          catalogConfigured: LISTEN_TRACK_CATALOG.size > 0,
          catalogTracks: LISTEN_TRACK_CATALOG.size,
          catalogSources: LISTEN_TRACK_CATALOG_SOURCE_STATS.length,
          catalogAlbumVariables: LISTEN_TRACK_CATALOG_ENV_KEYS,
          catalogSourceStats: LISTEN_TRACK_CATALOG_SOURCE_STATS,
          catalogReady: LISTEN_TRACK_CATALOG.size === 77,
          rewardEntries: achievementRewardCatalog({}).length,
          heartbeatMinMs: CFG.listenHeartbeatMinMs,
          heartbeatMaxGapMs: CFG.listenHeartbeatMaxGapMs,
          backgroundMaxGapMs: CFG.listenBackgroundMaxGapMs,
          sessionMaxMs: CFG.listenSessionMaxMs,
          activeRetentionMs: LISTEN_ACTIVE_RETENTION_MS,
          persistentSegmentReceipts: false,
          logicalSessionRequired: true
        },
        accountDevices: {
          archiveAfterMs: ACCOUNT_DEVICE_ARCHIVE_MS,
          activeWindowMs: ACCOUNT_DEVICE_ACTIVE_MS
        },
        backupCoordinator: {
          enabled: true,
          version: 1,
          leaseMs: BACKUP_COORDINATOR_LEASE_MS,
          actions: ['backup_sync_claim', 'backup_sync_authorize', 'backup_sync_renew', 'backup_sync_complete', 'backup_sync_release', 'backup_sync_status'],
          accountWideDiskBlock: true,
          activePeerOnlyQueue: true,
          automaticRetryMs: 60000,
          manualRetryMs: 15000
        },
        webPushSubscriptions: { endpointIndex: true, leaseMs: WEB_PUSH_LEASE_MS, oneEndpointOwner: true, oneSubscriptionPerDevice: true },
        favoriteMirror: { enabled: true, rewardsShadow: CFG.favoriteRewardsShadow, catalogTracks: LISTEN_TRACK_CATALOG.size },
        listeningContextRewards: {
          enabled: true,
          shadow: CFG.listeningContextRewardsShadow,
          contextVersion: 2,
          streakDayMode: 'account_timezone_v2',
          metrics: ['earlyFullPlays', 'nightFullPlays', 'weekendValidPlays', 'shuffleFullPlays', 'exactStart1111', 'favoriteOrderedFullRun', 'favoriteShuffleUniqueRun', 'midnightTriple']
        },
        continuousListeningRewards: { enabled: true, shadow: CFG.listeningReceiptsShadow, metric: 'speedRunnerObservedMs', targetMs: 10800000, transitionGapMs: 30000 },
        featureRewards: { enabled: true, shadow: CFG.featureRewardsShadow, actions: ['music_feature_use', 'pwa_install_intent', 'pwa_launch_verify', 'sleep_timer_start', 'sleep_timer_complete', 'sleep_timer_cancel'], metrics: ['lyricsUsed', 'pwaInstalled', 'sleepTimerTriggers'] },
        ts: now()
      });
    }
    if (action === 'init_schema') {
      if (!CFG.adminSecret || safe(body.adminSecret) !== CFG.adminSecret) return reply(event, 403, { ok: false, error: 'bad_admin_secret' });
      return reply(event, 200, await initSchema());
    }
    const fn = ACTIONS[action];
    if (!fn) return reply(event, 400, { ok: false, error: 'bad_action', allowed: Object.keys(ACTIONS).concat(['ping', 'init_schema']) });
    if (['ranked_match_prepare','ranked_stake_prepare','ranked_rps_commit','ranked_rps_reveal','ranked_match_submit','ranked_match_abort','room_set_mode','room_join_token_create'].includes(action)) {
      const auth=await requirePlayer(event,body);
      const match=body.matchId ? payload(await kvGet(rankedMatchKey(body.matchId))) : null;
      const ownedRoom=sanitizeId(body.roomId || match?.roomId);
      if(ownedRoom) await assertAccountGame(auth.playerId,ownedRoom,body.instanceId);
    }
    return reply(event, 200, await fn(event, body));
  } catch (e) {
    const msg = safe(e?.message || 'server_error');
    let status = num(e?.httpStatus);
    if (!status && /^private_invite_/.test(msg)) status = /wrong_role|unavailable/.test(msg) ? 403 : /not_found/.test(msg) ? 404 : 409;
    if (!status && /^(account_game_|private_invite_|game_resume_|game_draft_|room_closed|ranked_settlement_pending)/.test(msg)) status = /forbidden|wrong_role/.test(msg) ? 403 : 409;
    if (!status) {
      if (/RESOURCE_EXHAUSTED|resource_exhausted|Too many|overload|rate_limit/i.test(msg)) {
        status = 429;
      } else if (/social_session|yandex_oauth/i.test(msg)) {
        status = 401;
      } else if (/forbidden|identity_mismatch/i.test(msg)) {
        status = 403;
      } else if (/listen_session_expired|playback_transfer_expired/i.test(msg)) {
        status = 410;
      } else if (/listen_session_not_found/i.test(msg)) {
        status = 404;
      } else if (/listen_session_(not_active|not_completable)|playback_.*(?:conflict|mismatch|state_changed|disabled|not_active|owner_changed|grant_required)|chat_revision_conflict|ranked_.*conflict|crypto_.*(?:missing|not_ready|conflict)|chat_e2ee_disabled/i.test(msg)) {
        status = 409;
      } else if (/required|bad_|not_found|invalid|timezone_|account_device_/i.test(msg)) {
        status = 400;
      } else {
        status = 500;
      }
    }
    console.error(JSON.stringify({ service: 'vi3-signaling', revision: '20261214-stability-14', action, status, error: msg }));
    return reply(event, status, { ok: false, error: msg, errorCode: status === 429 ? (currentUsage()?.failureSource || 'server_rate_limited') : '', retryAfterMs: status === 429 ? 15000 : 0 });
  }
};

exports.handler = event => usageStorage.run({
  startedAt: now(), queryCount: 0, casAttempts: 0, casConflicts: 0,
  internalWebPushCalls: 0, ydbCost: createCostState()
}, async () => {
  let result;
  try { result = await handleRequest(event); return result; }
  finally {
    // No network or DB work here. Exactly one small cost record per invocation.
    // Set YDB_COST_LOG=0 to disable; response RU fields remain available.
    const ctx = currentUsage();
    if (process.env.YDB_COST_LOG !== '0' && ctx?.queryCount) {
      try { console.info(JSON.stringify({
        event: 'ydb_cost', revision: '20261218-ru-2', action: ctx.action,
        correlationKey: ctx.correlationKey || '',
        background: ctx.action === 'game_invite_sweep',
        status: result?.statusCode || 500, queryCount: ctx.queryCount,
        durationMs: Math.max(0, now() - ctx.startedAt), ...snapshotCost(ctx.ydbCost)
      })); } catch {} // logging must not change the result
    }
  }
});
