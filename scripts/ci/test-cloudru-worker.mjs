import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const base = 'https://apel-s-in.github.io/vi3na1bita-music/';
const cloud = 'https://vi3na1bita.s3.cloud.ru/';
const stores = new Map(), listeners = new Map(), calls = [];
let fail = new Set(), invalidJson = false;
const key = x => typeof x === 'string' ? x : x.url;
const cache = () => {
  const entries = new Map();
  return { match: async r => entries.get(key(r))?.clone(), put: async (r,v) => entries.set(key(r),v.clone()) };
};
const context = vm.createContext({ console, URL, Request, Response, Headers, Blob, AbortController, DOMException, setTimeout, clearTimeout, TextEncoder,
  location: new URL(base + 'service-worker.js'), registration: { scope: base },
  clients: { matchAll: async () => [], claim: async () => {} },
  addEventListener: (name,fn) => { if (!listeners.has(name)) listeners.set(name,[]); listeners.get(name).push(fn); },
  caches: { open: async name => { if (!stores.has(name)) stores.set(name,cache()); return stores.get(name); }, keys: async () => [...stores.keys()], delete: async name => stores.delete(name), match: async request => { for (const store of stores.values()) { const response = await store.match(request); if (response) return response; } } },
  fetch: async input => {
    const url = key(input); calls.push(url);
    const provider = url.includes('jsdelivr.net') ? 'jsdelivr' : url.includes('archive.org') ? 'archive' : url.includes('cloud.ru') ? 'cloudru' : url.includes('storage.yandexcloud.net') ? 'yandex' : 'github';
    if (fail.has(provider)) return new Response('unavailable',{status:503});
    if (invalidJson && provider === 'jsdelivr') return new Response('{"unexpected":true}',{headers:{'content-type':'application/json'}});
    const path = new URL(url).pathname;
    return new Response(path.endsWith('.json') ? (path.endsWith('/config.json') ? '{"tracks":[]}' : '[]') : 'asset', { headers: { 'content-type': path.endsWith('.webp') || path.endsWith('.png') ? 'image/webp' : path.endsWith('.svg') ? 'application/octet-stream' : path.endsWith('.txt') ? 'text/plain' : 'application/json' } });
  }
});
context.self = context;
context.importScripts = (...paths) => paths.forEach(path => vm.runInContext(fs.readFileSync(path.replace(/^\.\//,''),'utf8'),context));
vm.runInContext(fs.readFileSync('service-worker.js','utf8'),context);
const run = code => vm.runInContext(code,context);
async function request(path, options={}) {
  let response;
  const pending=[];
  for (const listener of listeners.get('fetch')) listener({request:new Request(new URL(path,base),options), respondWith:p=>{ response=Promise.resolve(p); },waitUntil:p=>pending.push(p)});
  const result=response ? await response : null;
  await Promise.all(pending); return result;
}
async function policy(value) {
  const pending=[];
  for (const listener of listeners.get('message')) listener({ports:[],data:{type:'DATA_SOURCES_POLICY',policy:value},waitUntil:p=>pending.push(p)});
  await Promise.all(pending);
}
let count=0;
let response=await request('albums/gallery/01/01-cover-01.webp');
assert.equal(response.status,200);assert.match(calls[0],/^https:\/\/cdn\.jsdelivr\.net\/gh\//);count++;
calls.length=0;fail=new Set(['jsdelivr','github']);
response=await request('albums/gallery/01/01-cover-02.webp');
assert.equal(response.status,200);assert.equal(calls.length,3);assert.equal(calls[2],'https://archive.org/download/mezhdu-zlom-i-dobrom/01-cover-02.webp');count++;
// Gallery blobs are kept by GalleryManager, not accumulated in a worker disk cache.
calls.length=0;response=await request('albums/gallery/01/01-cover-02.webp');assert.equal(calls.length,3);count++;
fail.clear();calls.length=0;
response=await request('albums/mezhdu-zlom-i-dobrom/lyrics/01.txt');assert.equal(response.status,200);count++;
calls.length=0;response=await request('https://archive.org/download/mezhdu-zlom-i-dobrom/01.txt');assert.equal(response.status,200);assert.equal(calls.length,0);count++;
vm.runInContext('isAirplaneMode=true',context);calls.length=0;
response=await request('albums/mezhdu-zlom-i-dobrom/lyrics/01.txt');assert.equal(response.status,200);assert.equal(calls.length,0);count++;
response=await request('albums/mezhdu-zlom-i-dobrom/lyrics/02.txt');assert.equal(response.status,503);assert.equal(calls.length,0);count++;
vm.runInContext('isAirplaneMode=false',context);
// A worker must preserve device preferences and skip disabled providers.
await policy({mode:'manual',order:['yandex','cloudru','archive','github','jsdelivr'],enabled:['yandex']});calls.length=0;
response=await request('albums/gallery/02/02-cover-01.webp');assert.equal(response.status,200);assert.equal(calls.length,1);assert.match(calls[0],/^https:\/\/storage.yandexcloud.net/);count++;
assert.equal(stores.has('vi3-data-policy-v1'),true);count++;
await policy({mode:'auto'});calls.length=0;invalidJson=true;
response=await request('albums/golos-dushi/lyrics/01.json');assert.equal(response.status,200);assert.equal(calls.length,2);assert.match(calls[1],/github.io/);count++;
invalidJson=false;calls.length=0;
// Explicit page resolver requests bypass a second worker failover loop.
const cdn=run("StaticMedia.candidates('"+cloud+"albums/gallery/03/03-cover-01.webp')[0]");
response=await request(cdn+'?__vi3_direct=1');assert.equal(response.status,200);assert.deepEqual(calls,[cdn]);count++;
calls.length=0;
response=await request('icons/ui-sprite.svg');assert.equal(response.headers.get('content-type'),'image/svg+xml');count++;
assert.equal(await request(cloud+'albums/demo/audio_low/01.mp3',{headers:{Range:'bytes=0-1023'}}),null);count++;
assert.equal(run("StaticMedia.assetPath('https://functions.yandexcloud.net/example')"),null);
assert.equal(run("StaticMedia.assetPath('"+base+"data/private.json')"),null);count++;
console.log(`Worker data routing: ${count} behavioral scenarios passed`);
