const rows = [];
let verbose = false;
export const traceFriends = (stage, info = {}) => {
  const row = {at:Date.now(),stage:String(stage).slice(0,60),action:String(info.action || '').slice(0,64),outcome:String(info.outcome || '').slice(0,64),durationMs:Math.round(Number(info.durationMs)||0),source:String(info.source || '').slice(0,64),status:Number(info.status)||0,code:/^(?:private_invite_|account_game_|room_|game_|chat_|crypto_)[a-z0-9_]{1,80}$/.test(String(info.code||''))?String(info.code):''};
  rows.push(row); if(rows.length>500) rows.splice(0,rows.length-500);
  if(verbose) console.debug('[Friends]',row);
  return row;
};
export const getFriendsDiagnostics = () => ({version:2,capacity:500,events:rows.map(row=>({...row}))});
window.FriendsDiagnostics={snapshot:getFriendsDiagnostics,verbose(value=true){verbose=!!value;},clear(){rows.length=0;}};
