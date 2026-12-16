import { getSessionAttentionDiagnostics } from './game-session-attention.js';
const rows = [];
let verbose = false;
export const traceFriends = (stage, info = {}) => {
  const row = {at:Date.now(),stage:String(stage).slice(0,60),action:String(info.action || '').slice(0,64),outcome:String(info.outcome || '').slice(0,64),durationMs:Math.round(Number(info.durationMs)||0),source:String(info.source || '').slice(0,64),status:Number(info.status)||0,code:/^(?:private_invite_|account_game_|room_|game_|chat_|crypto_)[a-z0-9_]{1,80}$/.test(String(info.code||''))?String(info.code):''};
  rows.push(row); if(rows.length>500) rows.splice(0,rows.length-500);
  if(verbose) console.debug('[Friends]',row);
  return row;
};
const summarizeRequests=()=>{
 const actions={};for(const row of rows){if(!['rpc_end','rpc_error','rpc_start'].includes(row.stage)||!row.action)continue;
 const a=actions[row.action]||(actions[row.action]={starts:0,completed:0,errors:0,totalMs:0,maxMs:0});
 if(row.stage==='rpc_start'){a.starts++;continue;}a.completed++;if(row.outcome==='error'||row.stage==='rpc_error')a.errors++;a.totalMs+=row.durationMs;a.maxMs=Math.max(a.maxMs,row.durationMs);
 }return {scope:'last_500_friends_events_not_global_network',actions:Object.fromEntries(Object.entries(actions).map(([k,a])=>[k,{...a,averageMs:a.completed?Math.round(a.totalMs/a.completed):0}]))};
};
export const getFriendsDiagnostics = () => ({version:3,sessionRecovery:getSessionAttentionDiagnostics(),requestSummary:summarizeRequests(),capacity:500,events:rows.map(row=>({...row}))});
window.FriendsDiagnostics={snapshot:getFriendsDiagnostics,verbose(value=true){verbose=!!value;},clear(){rows.length=0;}};
