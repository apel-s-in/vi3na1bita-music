from pathlib import Path
import threading, http.server, functools, json, base64
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parents[2]
class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        if self.path.startswith('/harness.html'):
            body=b"""<div id="data-source-indicator"></div><script>window.addEventListener('dataSources:active',e=>document.getElementById('data-source-indicator').className='si-'+e.detail.provider)</script><script src="/scripts/core/static-media-catalog.js"></script><script src="/scripts/core/static-media.js"></script>"""
            self.send_response(200); self.send_header('Content-Type','text/html'); self.end_headers(); self.wfile.write(body)
        else: super().do_GET()
server = http.server.ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Handler,directory=str(ROOT)))
threading.Thread(target=server.serve_forever,daemon=True).start()
origin=f'http://127.0.0.1:{server.server_port}'
pixel=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=')
logs=[]
with sync_playwright() as p:
    browser=p.chromium.launch(headless=True,args=['--no-sandbox'])
    context=browser.new_context()
    def remote(route):
        url=route.request.url;logs.append(url)
        headers={'Access-Control-Allow-Origin':'*'}
        if 'cdn.jsdelivr.net' in url:
            route.fulfill(status=503,body='down',headers=headers)
        elif '.webp' in url or '.png' in url:
            route.fulfill(content_type='image/png',body=pixel,headers=headers)
        elif '.svg' in url:
            route.fulfill(content_type='image/svg+xml',body='<svg xmlns="http://www.w3.org/2000/svg"/>',headers=headers)
        else:
            route.fulfill(content_type='application/json',body='[{"time":0}]',headers=headers)
    context.route('https://**/*',remote)
    page=context.new_page()
    errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
    page.goto(origin+'/harness.html')
    page.evaluate("async()=>{await navigator.serviceWorker.register('/service-worker.js');await navigator.serviceWorker.ready;}")
    page.wait_for_function('!!navigator.serviceWorker.controller',timeout=60000)
    logs.clear()
    # A normal fetch is intercepted by the real installed SW.
    value=page.evaluate("async()=>await (await fetch(StaticMedia.CLOUD+'albums/mezhdu-zlom-i-dobrom/lyrics/12.json')).json()")
    assert value == [{'time':0}]
    assert len(logs)==2 and 'cdn.jsdelivr.net' in logs[0] and 'github.io' in logs[1],logs
    page.wait_for_function("document.querySelector('#data-source-indicator').classList.contains('si-github')")
    logs.clear()
    value=page.evaluate("async()=>await (await StaticMedia.fetchResponse(StaticMedia.CLOUD+'albums/mezhdu-zlom-i-dobrom/lyrics/12.json')).json()")
    assert value == [{'time':0}] and not logs
    # Page helper with SW control still makes just one request per provider.
    logs.clear()
    page.evaluate("async()=>await (await StaticMedia.fetchResponse(StaticMedia.CLOUD+'albums/mezhdu-zlom-i-dobrom/lyrics/13.json')).json()")
    assert len(logs)==2,logs
    logs.clear()
    page.evaluate("StaticMedia.setPolicy({mode:'manual',order:['archive'],enabled:['archive']})")
    page.wait_for_timeout(150)
    page.evaluate("async()=>await (await fetch(StaticMedia.CLOUD+'albums/mezhdu-zlom-i-dobrom/lyrics/14.json')).json()")
    assert len(logs)==1 and 'archive.org/download/mezhdu-zlom-i-dobrom/14.json' in logs[0],logs
    # Offline reads are served before the network policy is consulted.
    context.set_offline(True)
    page.evaluate("async()=>await (await StaticMedia.fetchResponse(StaticMedia.CLOUD+'albums/mezhdu-zlom-i-dobrom/lyrics/12.json')).json()")
    assert not errors,errors
    print(json.dumps({'result':'PASS','checks':['real Service Worker install and activation','SW fallback CDN → Pages','SW actual-source indicator','shared page/SW cache','no nested fallback requests','manual policy delivered to worker','offline cached JSON']},ensure_ascii=False,indent=2))
    browser.close()
server.shutdown()
