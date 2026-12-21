'use strict';
// No SQL, parameters, tokens, identities or extra database calls are recorded.
const crypto = require('crypto');
const finite = value => Number.isFinite(Number(value)) && Number(value) >= 0;
const amount = value => finite(value) ? Number(value) : 0;
const normalizedSql = sql => String(sql).replace(/\s+/g, ' ').trim();
const fingerprint = sql => crypto.createHash('sha256').update(normalizedSql(sql)).digest('hex').slice(0, 16);
const families = new Set(['gameInviteDue','room','activeGame','privateInvite','pi','piIn','piOut','rateBucket','presence','signal','push','chat','profile','wallet','listenSession','chatPref','chatRoom','chatReceipt','chatClient','chatById','piIndex','rankedMatch','rankedEscrow','accountGame','player','cryptoDevice','walletLedger','rateLimit','friend','roomJoinToken','privateInviteIndex','pushAck','rating','gameDraft','friendInvite','voice','voiceReceipt','backup','achievement','featureReward','listeningReceipt','favoriteState','timezonePolicy','playback','profileIndex','session','socialSession']);
const familyOf = params => {
  const prefixes = [];
  for (const [key, typed] of Object.entries(params || {})) {
    if (!/^\$(?:pk|from|to|after|before|key\d+)$/.test(key)) continue;
    const text = typed?.value?.textValue;
    if (typeof text !== 'string') continue;
    const prefix = text.split(':', 1)[0];
    if (families.has(prefix)) prefixes.push(prefix);
  }
  const unique = [...new Set(prefixes)];
  return unique.length === 1 ? unique[0] : unique.length > 1 ? 'mixed' : 'other';
};
const createCostState = () => ({ attempts: 0, reported: 0, ru: 0, entries: new Map(), overflow: false });
const snapshotCost = state => {
  const value = state || createCostState();
  return {
    ydbConsumedRu: value.reported ? value.ru : null,
    ydbRuAttempts: value.attempts,
    ydbRuReportedAttempts: value.reported,
    ydbRuComplete: value.attempts === value.reported,
    ydbQueryOverflow: value.overflow,
    ydbQueries: [...value.entries.values()].map(row => ({ ...row }))
  };
};
const readRu = metadata => {
  try {
    const values = metadata?.get?.('x-ydb-consumed-units') || [];
    if (!values.length) return null;
    const text = String(values[values.length - 1]);
    return text.trim() && finite(text) ? Number(text) : null;
  } catch { return null; }
};
async function executeMeasured({ session, sdk, sql, params, state, collectStats = false, txControl = undefined }) {
  const id = fingerprint(sql);
  let row = state.entries.get(id);
  if (!row && state.entries.size < 32) {
    row = { fingerprint: id, family: familyOf(params), attempts: 0, reported: 0, consumedRu: 0, errors: 0, durationMs: 0, rowsRead: 0 };
    state.entries.set(id, row);
  }
  if (!row) state.overflow = true;
  state.attempts++;
  if (row) row.attempts++;
  const settings = new sdk.ExecuteQuerySettings();
  settings.withOperationParams(new sdk.OperationParams().withReportCostInfo());
  if (collectStats) settings.withCollectStats(sdk.Ydb.Table.QueryStatsCollection.Mode.STATS_COLLECTION_BASIC);
  let recorded = false;
  settings.onResponseMetadata = metadata => {
    // Diagnostics must never reject business operations, including error replies.
    try {
      const ru = readRu(metadata);
      if (ru === null || recorded) return;
      recorded = true;
      state.reported++;
      state.ru += ru;
      if (row) { row.reported++; row.consumedRu += ru; }
    } catch {}
  };
  const started = Date.now();
  try {
    // Leave AUTO_TX, idempotency, session retries and SQL unchanged.
    const result = await session.executeQuery(sql, params, txControl, settings);
    if (collectStats && row) {
      try {
        for (const phase of result?.queryStats?.queryPhases || []) {
          for (const table of phase.tableAccess || []) row.rowsRead += amount(table.reads?.rows);
        }
      } catch {} // optional statistics must never change business results
    }
    return result;
  } catch (error) {
    if (row) row.errors++;
    throw error;
  } finally {
    if (row) row.durationMs += Math.max(0, Date.now() - started);
  }
}
module.exports = { createCostState, snapshotCost, executeMeasured, fingerprint, familyOf, readRu };
