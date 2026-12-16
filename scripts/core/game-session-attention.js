// Local presentation + bounded diagnostics only. Never fetches or stores transport secrets.
let state={known:false,attention:false,roomStatus:'unknown',matchStatus:'unknown',economyStatus:'unknown'},events=[];
const counts={updates:0,resume:0,clear:0,retry:0,refresh:0,terminal:0};
export const noteSessionAction=(action,outcome='start')=>{if(action in counts)counts[action]++;events.push({at:Date.now(),action,outcome:String(outcome).slice(0,48)});events=events.slice(-80);};
export const publishSessionAttention=value=>{
 const r=value?.recovery||{};state={known:true,attention:!!(value?.roomId||value?.draft),roomStatus:r.roomStatus||'unknown',matchStatus:r.matchStatus||'unknown',economyStatus:r.economyStatus||'unknown'};
 counts.updates++;document.documentElement.toggleAttribute('data-game-session-attention',state.attention);
};
export const getSessionAttentionDiagnostics=()=>({state:{...state},counts:{...counts},capacity:80,events:events.map(x=>({...x})),networkPolling:false});
const style=document.createElement('style');style.id='vi3-session-attention-style';
style.textContent=`html[data-game-session-attention] .album-icon[data-album="__friends__"],html[data-game-session-attention] [data-social-tab="invites"]{position:relative;overflow:visible!important}html[data-game-session-attention] .album-icon[data-album="__friends__"]::after,html[data-game-session-attention] [data-social-tab="invites"]::after{content:"!";position:absolute;right:-4px;top:-5px;z-index:5;display:grid;place-items:center;width:15px;height:15px;border-radius:50%;background:#e12e46;color:white;border:2px solid #151522;font:bold 11px/1 sans-serif;pointer-events:none}`;
if(!document.getElementById(style.id))document.head.append(style);
window.GameSessionDebug=Object.freeze({snapshot:getSessionAttentionDiagnostics});
