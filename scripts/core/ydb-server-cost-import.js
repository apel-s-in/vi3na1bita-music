// Local-only Monium import. Keeps cost fields, never raw messages or credentials.
const KEY = 'vi3:ydb-server-cost:v1';
const MAX = 2000;
const amount = v => Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0;
const safeAction = v => /^[a-zA-Z0-9_:-]{1,100}$/.test(v || '') ? v : 'unknown';
const readRows = () => {
  try { const raw=JSON.parse(localStorage.getItem(KEY)||'[]'); return Array.isArray(raw)?raw.slice(-MAX):[]; } catch { return []; }
};
const digest = async text => [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(b=>b.toString(16).padStart(2,'0')).join('').slice(0,32);
export async function importYdbServerCosts(text) {
  if (text.length > 20*1024*1024) throw new Error('Лимит импорта: 20 МБ');
  let input;
  try { const raw=JSON.parse(text); input=Array.isArray(raw)?raw:raw.entries||raw.logs||[raw]; }
  catch { input=text.split(/\r?\n/).filter(l=>l.trim()).map(l=>JSON.parse(l)); }
  const previous=readRows(), map=new Map(previous.map(row=>[row.id,row]));
  let accepted=0, duplicates=0, ignored=0;
  for (const raw of input) {
    let payload=raw;
    if(typeof raw.message==='string') { try {payload=JSON.parse(raw.message);} catch {ignored++;continue;} }
    if(!['ydb_cost','game_invite_sweep'].includes(payload.event)) {ignored++;continue;}
    const family=payload.event==='ydb_cost'?'server_cost':'maintenance_summary';
    const rawTime=String(raw.time||raw.timestamp||'');
    // This Monium export uses offsetless Moscow times; explicit offsets are preserved.
    const time=/^\d{4}-\d{2}-\d{2}T/.test(rawTime)?Date.parse(/[zZ]|[+-]\d{2}:\d{2}$/.test(rawTime)?rawTime:rawTime+'+03:00'):NaN;
    if(!Number.isFinite(time)) {ignored++;continue;}
    const id=await digest(raw.log_id||JSON.stringify([rawTime,family,payload.action,payload.correlationKey,raw.labels,raw.meta]));
    if(map.has(id)) {duplicates++;continue;}
    const queries=(Array.isArray(payload.ydbQueries)?payload.ydbQueries:[]).slice(0,32).filter(q=>/^[a-f0-9]{16}$/.test(q.fingerprint||'')).map(q=>({fingerprint:q.fingerprint,consumedRu:amount(q.consumedRu),attempts:amount(q.attempts),reported:amount(q.reported),errors:amount(q.errors),rowsRead:amount(q.rowsRead)}));
    map.set(id,{id,at:time,family,action:family==='maintenance_summary'?'game_invite_sweep':safeAction(payload.action),ru:payload.ydbConsumedRu!=null&&Number.isFinite(Number(payload.ydbConsumedRu))?amount(payload.ydbConsumedRu):null,complete:payload.ydbRuComplete===true,attempts:amount(payload.ydbRuAttempts),reported:amount(payload.ydbRuReportedAttempts),queryCount:amount(payload.queryCount),status:amount(payload.status),closed:amount(payload.closed),queries}); accepted++;
  }
  const rows=[...map.values()].sort((a,b)=>a.at-b.at), dropped=Math.max(0,rows.length-MAX);
  localStorage.setItem(KEY,JSON.stringify(rows.slice(-MAX)));
  return {accepted,duplicates,ignored,dropped};
}
export function getYdbServerCosts() {
  const rows=readRows(), group=new Map();
  for(const row of rows) {
    const key=row.family+':'+row.action;
    let g=group.get(key);
    if(!g) {g={family:row.family,action:row.action,calls:0,ru:0,missing:0,incomplete:0,attempts:0,reported:0,closed:0,firstAt:row.at,lastAt:row.at};group.set(key,g);}
    g.calls++;g.ru+=amount(row.ru);g.missing+=row.ru==null?1:0;g.incomplete+=!row.complete?1:0;
    g.attempts+=amount(row.attempts);g.reported+=amount(row.reported);g.closed+=amount(row.closed);g.firstAt=Math.min(g.firstAt,row.at);g.lastAt=Math.max(g.lastAt,row.at);
  }
  return {scope:'manual_server_log_import_not_client_traffic', timezoneForOffsetless:'Europe/Moscow',capacity:MAX,rows,groups:[...group.values()].sort((a,b)=>b.ru-a.ru),
    note:'server_cost и maintenance_summary перекрываются; не складывать друг с другом или с браузерными событиями'};
}
export function clearYdbServerCosts() { localStorage.removeItem(KEY); }
