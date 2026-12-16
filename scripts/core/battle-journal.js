const KEY='vi3:battle-journal:v1';
let battles=[];
const prune=()=>{battles=battles.filter(b=>Date.now()-b.updatedAt<7*86400000).slice(-20);};
const bools=['myLayoutOk','enemyLayoutOk','enemyCommitOk','enemyTranscriptOk','turnOk','awaitingReveal','connected'];
const nums=['rejectedEvents','synchronizationWarnings','recoveryAttempts','playerShots','opponentShots'];
const strs=['phase','result','endReason','serverStatus','economyStatus','submitStatus','lastViolation','lastSynchronizationWarning','wakeLock'];
export const recordBattleAudit = input => {
 if(!input||!/^[A-Za-z0-9._:-]{1,120}$/.test(input.matchId||''))return;
 const row={at:Date.now()};
 for(const k of bools)row[k]=typeof input[k]==='boolean'?input[k]:null;
 for(const k of nums)row[k]=Math.min(100000,Math.max(0,Number(input[k])||0));
 for(const k of strs)row[k]=String(input[k]||'').replace(/[^A-Za-z0-9_ .:-]/g,'').slice(0,80);
 prune();let battle=battles.find(b=>b.matchId===input.matchId);
 if(!battle){battle={matchId:input.matchId,updatedAt:row.at,events:[]};battles.push(battle);}
 const old=battle.events.at(-1);if(old&&JSON.stringify({...old,at:0})===JSON.stringify({...row,at:0}))return;
 battle.updatedAt=row.at;battle.events.push(row);battle.events=battle.events.slice(-60);prune();
 try{localStorage.setItem(KEY,JSON.stringify(battles));}catch{}
};
export const getBattleJournal = ()=>{prune();return JSON.parse(JSON.stringify(battles));};
try{const stored=JSON.parse(localStorage.getItem(KEY)||'[]');if(Array.isArray(stored)){
 for(const b of stored.slice(-20)){
  if(!/^[A-Za-z0-9._:-]{1,120}$/.test(b.matchId||'')||!Array.isArray(b.events))continue;
  const clean={matchId:b.matchId,updatedAt:Number(b.updatedAt)||0,events:[]};
  for(const e of b.events.slice(-60)){const r={at:Number(e.at)||0};for(const k of bools)r[k]=typeof e[k]==='boolean'?e[k]:null;for(const k of nums)r[k]=Math.min(100000,Math.max(0,Number(e[k])||0));for(const k of strs)r[k]=String(e[k]||'').replace(/[^A-Za-z0-9_ .:-]/g,'').slice(0,80);clean.events.push(r);}
  battles.push(clean);
 }prune();
}}catch{}
