// Diagnostic metadata only: no message bodies, URLs, SDP or candidates.
const KEY='vi3:measurement-segments:v1', PREV='vi3:last-export-summary:v1';
const n=x=>Number.isFinite(Number(x))?Number(x):0;
const read=k=>{try{return JSON.parse(localStorage.getItem(k)||'null');}catch{return null;}};
const save=(k,v)=>{try{localStorage.setItem(k,JSON.stringify(v));return true;}catch{return false;}};
const sessions=()=>{const x=read(KEY);return Array.isArray(x)?x:[];};
export function startMeasurement(scenario='idle'){
 const at=Date.now(),rows=sessions();for(const r of rows)if(!r.endAt)r.endAt=at;
 rows.push({id:`segment_${at}`,scenario:['idle','chat','battle','music'].includes(scenario)?scenario:'idle',startAt:at,endAt:null});save(KEY,rows.slice(-100));
 window.dispatchEvent(new CustomEvent('cloud-usage:updated'));
}
export function stopMeasurement(){const at=Date.now(),rows=sessions();for(const r of rows)if(!r.endAt)r.endAt=at;save(KEY,rows);window.dispatchEvent(new CustomEvent('cloud-usage:updated'));}
const quant=(xs,p)=>{const a=xs.slice().sort((a,b)=>a-b);return a.length?a[Math.ceil(a.length*p)-1]:null;};
function stats(events){
 const out={calls:0,queries:0,ru:0,ruMissingCalls:0,ruIncompleteCalls:0,bytes:0};
 for(const e of events){if(e.suppressed)continue;out.calls++;const u=e.serverUsage||{};out.queries+=n(u.queryCount);out.ru+=n(u.ydbConsumedRu);out.bytes+=n(e.responseBytes);if(e.serverUsagePresent&&u.ydbConsumedRu==null)out.ruMissingCalls++;if(e.serverUsagePresent&&u.ydbRuComplete!==true)out.ruIncompleteCalls++;}
 out.ydbRub=out.ru*24.64/1e6;return out;
}
export function diagnosticSummary(events,battles=[],retention={}){
 const paid=events.filter(e=>!e.suppressed),minutes=new Map(),actions=new Map();
 for(const e of paid){const minute=Math.floor(e.at/60000)*60000;if(!minutes.has(minute))minutes.set(minute,[]);minutes.get(minute).push(e);const key=`${e.service}:${e.action||e.operation}`;if(!actions.has(key))actions.set(key,[]);actions.get(key).push(e);}
 const byAction=[...actions].map(([action,rows])=>{
  const modes={};for(const e of rows){const mode=e.serverUsage?.notModified?'notModified':e.rpcMode||'unknown';(modes[mode]||=[]).push(e);}
  const latency=rows.map(e=>n(e.durationMs)),ru=rows.filter(e=>e.serverUsage?.ydbConsumedRu!=null).map(e=>n(e.serverUsage.ydbConsumedRu));
  return {action,...stats(rows),byMode:Object.fromEntries(Object.entries(modes).map(([k,v])=>[k,stats(v)])),latencyMs:{p50:quant(latency,.5),p95:quant(latency,.95),max:latency.length?Math.max(...latency):null},ruPerCall:{p50:quant(ru,.5),p95:quant(ru,.95),max:ru.length?Math.max(...ru):null}};
 }).sort((a,b)=>b.ru-a.ru);
 const timeline=[...minutes].sort((a,b)=>a[0]-b[0]).map(([minute,rows])=>({minute,...stats(rows)}));
 const segments=sessions().map(s=>{const endAt=s.endAt||Date.now(),rows=paid.filter(e=>e.at>=s.startAt&&e.at<endAt),total=stats(rows),durationMs=endAt-s.startAt;return {...s,observedEndAt:endAt,durationMs,retentionTruncated:(retention.cloudDropped>0||s.startAt<Date.now()-86400000),...total,ruPerScenarioHour:durationMs>0?total.ru*3600000/durationMs:null,coverageStartAt:rows.length?Math.min(...rows.map(e=>e.at)):null};});
 const battleCosts=(Array.isArray(battles)?battles:[]).map(b=>{const ev=b.events||[],startAt=ev.length?Math.min(...ev.map(e=>e.at)):null,finished=ev.find(e=>e.phase==='finished'),endAt=finished?.at||b.updatedAt;if(!startAt)return null;const rows=paid.filter(e=>e.at>=startAt&&e.at<=endAt),total=stats(rows),groups={};for(const e of rows){const k=/^signal_/.test(e.action)?'signaling':/invite/.test(e.action)?'invitations':/^ranked_/.test(e.action)?'ranked':/^chat_/.test(e.action)?'chat':'other';(groups[k]||=[]).push(e);}return {matchId:b.matchId,startAt,endAt,attribution:'time_window_estimate_overlaps_possible',...total,byCategory:Object.fromEntries(Object.entries(groups).map(([k,v])=>{const x=stats(v);return[k,{...x,ruPercent:total.ru?100*x.ru/total.ru:0}];}))};}).filter(Boolean);
 const totals=stats(paid),previous=read(PREV),top5=byAction.slice(0,5);
 const resourceGroups={};for(const e of paid.filter(e=>e.service==='object_storage')){const k=e.resourceClass||'unknown';const x=resourceGroups[k]||={calls:0,cacheHits:0,bytes:0};x.calls++;x.cacheHits+=e.cached?1:0;x.bytes+=n(e.responseBytes);}for(const x of Object.values(resourceGroups))x.cacheHitRatio=x.calls?x.cacheHits/x.calls:null;
 return {schema:'vi3-diagnostic-summary-v1',scope:'retained_device_events_not_account_billing',resourceGroups,timeline,segments,byAction,battleCosts,top5,totals,activeMinutes:timeline.length,activeMinutesDefinition:'minutes_containing_observed_requests_not_user_activity',ruPerRequestActiveHour:timeline.length?totals.ru*60/timeline.length:null,ydbRubPerRequestActiveHour:timeline.length?totals.ydbRub*60/timeline.length:null,previousExport:previous,comparison:previous?{kind:'raw_cumulative_totals_not_equal_scenarios',ruDelta:totals.ru-n(previous.ru),callsDelta:totals.calls-n(previous.calls)}:null,dataLoss:retention};
}
export function rememberDiagnosticExport(summary){save(PREV,{at:Date.now(),ru:summary.totals.ru,calls:summary.totals.calls,activeMinutes:summary.activeMinutes});}
export async function readPushJournal(){
 return new Promise(resolve=>{let done=false;const finish=x=>{if(!done){done=true;resolve(x);}};const timer=setTimeout(()=>finish({available:false,reason:'timeout',events:[]}),2000);
 try{const q=indexedDB.open('vi3-push-decisions',1);q.onupgradeneeded=()=>{if(!q.result.objectStoreNames.contains('events'))q.result.createObjectStore('events',{keyPath:'id',autoIncrement:true});};q.onerror=()=>{clearTimeout(timer);finish({available:false,reason:'idb_unavailable',events:[]});};q.onsuccess=()=>{const db=q.result,tx=db.transaction('events'),r=tx.objectStore('events').getAll();r.onsuccess=()=>{clearTimeout(timer);finish({available:true,capacity:300,events:r.result});};r.onerror=()=>{clearTimeout(timer);finish({available:false,reason:'read_failed',events:[]});};tx.oncomplete=()=>db.close();};}catch{clearTimeout(timer);finish({available:false,reason:'idb_unavailable',events:[]});}});
}
