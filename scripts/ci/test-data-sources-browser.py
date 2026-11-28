import asyncio, json, threading, functools, base64, io
from pathlib import Path
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from playwright.async_api import async_playwright
from PIL import Image
ROOT = Path(__file__).resolve().parents[2]
class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *args): pass
server = ThreadingHTTPServer(('127.0.0.1',0), functools.partial(Handler, directory=str(ROOT)))
threading.Thread(target=server.serve_forever, daemon=True).start()
ORIGIN = f'http://127.0.0.1:{server.server_port}'
b = io.BytesIO(); Image.new('RGB',(8,8),'blue').save(b,format='PNG'); IMAGE=b.getvalue()
HARNESS = '''<!doctype html><html><body>
<div id="cover-wrap" style="width:300px;height:300px;position:relative"><div id="cover-slot"></div></div>
<button id="cover-gallery-arrow-left"></button><button id="cover-gallery-arrow-right"></button>
<div id="data-settings"></div><script src="/scripts/core/static-media-catalog.js"></script>
<script src="/scripts/core/static-media.js"></script><script type="module">
import gallery from '/scripts/app/gallery.js';
import { renderDataSourcesSettingsSection, bindDataSourcesSettingsSection } from '/scripts/app/profile/settings-data-sources-section.js';
document.getElementById('data-settings').innerHTML = renderDataSourcesSettingsSection();
bindDataSourcesSettingsSection(document.getElementById('data-settings'));
gallery.initialize(); window.ready = true;
</script></body></html>'''
async def main():
    checks=[]; calls=[]; active=0; peak=0; fail=set(); delay=0.025
    async with async_playwright() as p:
        browser=await p.chromium.launch(headless=True, args=['--no-sandbox'])
        context=await browser.new_context()
        page=await context.new_page(); errors=[]
        page.on('pageerror',lambda e:errors.append(str(e)))
        async def route(r):
            nonlocal active,peak
            u=r.request.url
            if u==ORIGIN+'/__test__': return await r.fulfill(body=HARNESS,content_type='text/html')
            if u.endswith('/gallery-recommendation-cards.js'):
                return await r.fulfill(content_type='text/javascript',body='export const buildGalleryRecommendationCards=async()=>[];export const recordGalleryRecommendationClicked=async()=>{};export const recordGalleryRecommendationShown=async()=>{};export const renderGalleryRecommendationCard=()=>"";')
            if u.startswith(ORIGIN):return await r.continue_()
            calls.append(u);active+=1;peak=max(peak,active)
            await asyncio.sleep(delay)
            active-=1
            provider='jsdelivr' if 'jsdelivr.net' in u else 'github' if 'github.io' in u else 'archive' if 'archive.org' in u else 'cloudru' if 'cloud.ru' in u else 'yandex'
            if provider in fail:return await r.fulfill(status=503,headers={'Access-Control-Allow-Origin':'*'},body='failed')
            if '.webp' in u:return await r.fulfill(body=IMAGE,content_type='image/png',headers={'Access-Control-Allow-Origin':'*'})
            return await r.fulfill(body='[{"line":"test","time":0}]' if '.json' in u else 'sample text',content_type='application/json' if '.json' in u else 'text/plain',headers={'Access-Control-Allow-Origin':'*'})
        await context.route('**/*',route)
        await page.goto(ORIGIN+'/__test__');await page.wait_for_function('window.ready')
        order=await page.evaluate('StaticMedia.getOrder()')
        assert order==['jsdelivr','github','archive','cloudru','yandex'];checks.append('default data chain')
        # Canonical identity in both directions, including flat Archive filenames.
        mappings=await page.evaluate('''() => {
          const inputs=['https://vi3na1bita.s3.cloud.ru/albums/gallery/01/01-cover-01.webp','https://storage.yandexcloud.net/vi3na1bita/albums/gallery/01/01-cover-01.webp',...StaticMedia.candidates('https://vi3na1bita.s3.cloud.ru/albums/gallery/01/01-cover-01.webp')];
          return inputs.map(u=>StaticMedia.assetPath(u));
        }''')
        assert set(mappings)=={'albums/gallery/01/01-cover-01.webp'},mappings
        checks.append('same gallery identity across five providers')
        fail.update(['jsdelivr','github'])
        await page.evaluate("StaticMedia.fetchResponse('https://vi3na1bita.s3.cloud.ru/albums/mezhdu-zlom-i-dobrom/lyrics/01.txt').then(r=>r.text())")
        assert [x for x in calls if '01.txt' in x][-1].startswith('https://archive.org/')
        n=len(calls)
        await page.evaluate("StaticMedia.fetchResponse('https://archive.org/download/mezhdu-zlom-i-dobrom/01.txt').then(r=>r.text())")
        assert len(calls)==n;assert await page.evaluate('StaticMedia.getLastSource().provider')=='cache'
        checks.extend(['fallback to Archive for TXT','provider-independent cache hit with no network'])
        fail.clear();calls.clear();peak=0
        await page.evaluate("GalleryManager.loadGallery('mezhdu-zlom-i-dobrom')")
        await page.wait_for_function('GalleryManager.pre.size === 4')
        assert peak==1,peak
        assert len(calls)==4,calls
        assert await page.locator('#cover-slot img[src^="blob:"]').count()>=1
        n=len(calls)
        await page.evaluate('GalleryManager.show(2)');await page.wait_for_timeout(120)
        assert len(calls)==n
        checks.extend(['four gallery images fetched sequentially','gallery navigation reuses four blobs'])
        # A hidden gallery must not fetch the newly selected album.
        await page.evaluate("document.getElementById('cover-wrap').style.display='none'")
        await page.wait_for_timeout(80);n=len(calls)
        await page.evaluate("GalleryManager.loadGallery('golos-dushi')")
        await page.wait_for_timeout(120);assert len(calls)==n
        assert await page.evaluate('GalleryManager.pre.size')==0
        await page.evaluate("document.getElementById('cover-wrap').style.display='' ")
        await page.wait_for_function('GalleryManager.pre.size === 4')
        assert await page.evaluate("[...GalleryManager.pre.keys()].every(k=>k.includes('/02/'))")
        checks.extend(['no hidden-gallery network','old album blobs released','reopening loads only the new album'])
        # Abort an active load, then reopen without poisoning the pending queue.
        delay=.25
        await page.evaluate("GalleryManager.loadGallery('neizvestniy')")
        await page.wait_for_timeout(40)
        await page.evaluate("document.getElementById('cover-wrap').style.display='none'")
        await page.wait_for_timeout(100)
        await page.evaluate("document.getElementById('cover-wrap').style.display='' ")
        await page.wait_for_function('GalleryManager.pre.size === 4')
        assert await page.evaluate("[...GalleryManager.pre.keys()].every(k=>k.includes('/05/'))")
        checks.append('abort and reopen resumes successfully')
        # Settings use actual rendered controls, with the same classes as audio.
        await page.locator('input[name="data-source-mode"][value="manual"]').check()
        await page.locator('[data-source-move="yandex"][data-dir="-1"]').click()
        assert (await page.evaluate('StaticMedia.getOrder()'))[-2:] == ['yandex','cloudru']
        for provider in ['github','archive','yandex','cloudru']:
            await page.locator(f'#data-source-settings input[data-source="{provider}"]').uncheck()
        await page.locator('#data-source-settings input[data-source="jsdelivr"]').click()
        assert await page.locator('#data-source-settings input[data-source="jsdelivr"]').is_checked()
        await page.reload();await page.wait_for_function('window.ready')
        assert await page.evaluate('StaticMedia.getOrder()')==['jsdelivr']
        assert await page.locator('#data-source-settings .audio-source-modes').count()==1
        checks.extend(['manual controls reorder and disable providers','last provider cannot be disabled','policy survives reload; audio settings remain independent'])
        assert not errors,errors
        checks.append('no uncaught browser errors')
        await browser.close()
    server.shutdown()
    print(json.dumps({'passed':len(checks),'checks':checks},ensure_ascii=False,indent=2))
asyncio.run(main())
