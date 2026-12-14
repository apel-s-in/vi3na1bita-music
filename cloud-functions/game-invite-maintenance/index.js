// Deploy as a separate private timer function, service account invokes every minute.
exports.handler = async () => {
  const url = process.env.SIGNALING_URL;
  const secret = process.env.GAME_MAINTENANCE_SECRET;
  if (!url || !secret) throw new Error('game_maintenance_config_required');
  const response = await fetch(url, { method:'POST', headers:{'Content-Type':'application/json','x-game-maintenance-secret':secret}, body:JSON.stringify({action:'game_invite_sweep'}) });
  if (!response.ok) throw new Error('game_maintenance_failed_'+response.status);
  const result=await response.json();
  if(!result.ok) throw new Error('game_maintenance_rejected');
  return {statusCode:200,body:JSON.stringify({ok:true,closed:result.closed})};
};
