'use strict';
// Private Cloud Function. Timer -> this function -> vi3-signaling game_invite_sweep.
exports.handler = async () => {
  const url = String(process.env.SIGNALING_URL || '').trim();
  const secret = String(process.env.GAME_MAINTENANCE_SECRET || '').trim();
  if (!url || !secret) throw new Error('game_maintenance_config_required');
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') throw new Error('game_maintenance_https_required');
  const startedAt = Date.now();
  const response = await fetch(parsed.href, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45000),
    headers: {'Content-Type': 'application/json', 'x-game-maintenance-secret': secret},
    body: JSON.stringify({action: 'game_invite_sweep'})
  });
  if (!response.ok) {
    console.error(JSON.stringify({event:'game_invite_sweep_failed',status:response.status,durationMs:Date.now()-startedAt}));
    throw new Error('game_maintenance_http_' + response.status);
  }
  const result = await response.json();
  if (result.ok !== true) throw new Error('game_maintenance_rejected');
  const summary = {ok:true,closed:Math.max(0,Number(result.closed)||0),durationMs:Date.now()-startedAt,
    ydbConsumedRu:result.usage?.ydbConsumedRu??null,
    ydbRuAttempts:result.usage?.ydbRuAttempts??null,
    ydbRuReportedAttempts:result.usage?.ydbRuReportedAttempts??null,
    ydbRuComplete:result.usage?.ydbRuComplete===true};
  console.info(JSON.stringify({event:'game_invite_sweep',...summary}));
  return {statusCode:200,body:JSON.stringify(summary)};
};
