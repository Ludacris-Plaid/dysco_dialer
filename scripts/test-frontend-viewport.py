import os, sys, json, threading
from pathlib import Path
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / 'public'
OUT = Path(os.environ.get('DYSCO_VIEWPORT_OUTPUT', str(ROOT / 'viewport-test-output')))
OUT.mkdir(exist_ok=True)
class Handler(SimpleHTTPRequestHandler):
    def __init__(self,*a,**kw): super().__init__(*a,directory=str(PUBLIC),**kw)
    def log_message(self,*args): pass
server=ThreadingHTTPServer(('127.0.0.1',0), Handler)
threading.Thread(target=server.serve_forever,daemon=True).start()
base=f'http://127.0.0.1:{server.server_port}'
coins={k:{'symbol':v} for k,v in [('btc','BTC'),('ltc','LTC'),('usdttrc20','USDT'),('eth','ETH'),('sol','SOL'),('trx','TRX')]}
config={'live':False,'devAuth':True,'videoEnabled':True,'videoCallMeterConfigured':False,'standardVoiceRateMilli':50000,'coins':coins}
user={'id':'demo-local','name':'Demo User','telegram_id':'900000001','locked_destination':'+12025550148'}
wallet={'balance_milli':2500000,'reserved_milli':0,'unlimited':False}
tenant={'name':'Personal','role':'owner','tier':'customer'}
presets=[{'key':k,'label':label,'app':k} for k,label in [('telegram','Telegram'),('whatsapp','WhatsApp'),('signal','Signal'),('meet','Meet'),('zoom','Zoom'),('discord','Discord'),('teams','Teams'),('instagram','Instagram')]]
tgjs="""(()=>{const events={};const wa={initData:'demo',ready(){},expand(){},setHeaderColor(){},setBackgroundColor(){},lockOrientation(){},onEvent(k,fn){(events[k]??=[]).push(fn)},BackButton:{show(){},hide(){}},HapticFeedback:{impactOccurred(){}},viewportStableHeight:innerHeight,safeAreaInset:{top:0,bottom:0,left:0,right:0},contentSafeAreaInset:{top:0,bottom:0,left:0,right:0}};window.Telegram={WebApp:wa};window.setDemoViewport=(h,top=0,bottom=0)=>{wa.viewportStableHeight=h;document.documentElement.style.setProperty('--tg-viewport-stable-height',h+'px');document.documentElement.style.setProperty('--tg-content-safe-area-inset-top',top+'px');document.documentElement.style.setProperty('--tg-content-safe-area-inset-bottom',bottom+'px');for(const fn of events.viewportChanged||[])fn({isStateStable:true});};setDemoViewport(innerHeight);addEventListener('resize',()=>setDemoViewport(innerHeight));})();"""
def intercept(route,admin=False,active=False):
    url=route.request.url
    if url.startswith('https://telegram.org/js/'): return route.fulfill(status=200,content_type='text/javascript',body=tgjs)
    if not url.startswith(base): return route.abort()
    path=url[len(base):].split('?')[0]
    if path=='/health': return route.fulfill(json={'ok':True})
    if not path.startswith('/api/'): return route.continue_()
    if path=='/api/me/photo': return route.fulfill(status=404,body='')
    if route.request.method not in ('GET','HEAD') and path!='/api/auth': return route.fulfill(status=403,json={'error':'Preview: all state-changing actions disabled'})
    responses={
        '/api/config':config,'/api/auth':{'token':'local-demo-only'},'/api/me':{'user':user,'tenant':tenant,'wallet':wallet,'admin':admin},
        '/api/calls':[], '/api/contacts':[], '/api/video/gpu-status':{'state':'off'},
        '/api/video/sessions':[], '/api/video/presets':presets, '/api/recordings':[],
        '/api/packages':[{'id':'starter','name':'Starter','milli_tokens':500000,'usd_cents':500},{'id':'pro','name':'Pro','milli_tokens':1200000,'usd_cents':1200}],
        '/api/orders':[], '/api/wallet':{'ledger':[],**wallet}, '/api/admin':{'stats':{},'devices':[],'orders':[],'mismatches':[],'rates':[]},
        '/api/admin/users':{'users':[]},'/api/admin/vouchers':[], '/api/admin/finance':{}, '/api/admin/audit':{'events':[]}, '/api/admin/health':{},'/api/admin/vast':{'state':'off'},
    }
    return route.fulfill(json=responses.get(path,{}))
def setup(browser,w,h,admin=False):
    page=browser.new_page(viewport={'width':w,'height':h},device_scale_factor=1,is_mobile=True,has_touch=True,reduced_motion='reduce')
    errors=[]; page.on('pageerror',lambda e: errors.append(str(e)))
    page.route('**/*',lambda route: intercept(route,admin))
    page.goto(base+'/',wait_until='domcontentloaded')
    page.wait_for_selector('#start',timeout=10000)
    page.wait_for_timeout(250)
    return page,errors
def metrics(page):
    return page.evaluate("""()=>{const r=s=>{const e=document.querySelector(s);if(!e)return null;const b=e.getBoundingClientRect();return {top:Math.round(b.top),bottom:Math.round(b.bottom),height:Math.round(b.height),width:Math.round(b.width),scrollHeight:e.scrollHeight,clientHeight:e.clientHeight,scrollWidth:e.scrollWidth,clientWidth:e.clientWidth}};return {viewport:innerHeight,body:r('body'),header:r('.top'),main:r('#main'),dial:r('.dial'),keypad:r('.dial-pad'),key:r('.dial-pad .key'),call:r('#start'),footer:r('footer'),nav:r('#nav'),horizontal:document.documentElement.scrollWidth>innerWidth}}""")
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.environ.get('CHROMIUM_EXECUTABLE') or None, headless=True,args=['--disable-dev-shm-usage'])
    results=[]
    for w,h in [(320,480),(320,568),(360,640),(375,667),(390,740),(414,820),(430,932),(844,390)]:
        page,errors=setup(browser,w,h)
        m=metrics(page);m.update(width=w,height=h,errors=errors);results.append(m)
        assert not errors, errors
        assert not m['horizontal'], m
        assert m['footer']['bottom'] <= h + 1, m
        assert m['key']['height'] >= 43, m
        assert page.locator('#number').input_value() == '+1 202-555-0148'
        page.locator('#start').scroll_into_view_if_needed()
        end=metrics(page)
        assert end['call']['bottom'] <= end['footer']['top'] + 1, end
        if (w,h) in [(320,568),(390,740),(430,932)]:
            page.locator('#main').evaluate('(e)=>e.scrollTop=0')
            page.screenshot(path=str(OUT/f'dialer-{w}x{h}.png'),animations='disabled')
        assert page.locator('#nav [data-tab="admin"]').count() == 0
        page.locator('#nav [data-tab="profile"]').click()
        page.locator('[data-action="user-guide"]').wait_for()
        page.locator('[data-action="user-guide"]').click()
        page.locator('#dysco-user-guide[open]').wait_for()
        page.locator('[data-guide-page="1"]').click()
        assert '+1 202-555-0148' in page.locator('.guide-content').inner_text()
        page.locator('.guide-close').click()
        assert page.locator('#dysco-user-guide').count() == 0
        assert not errors, errors
        page.close()
    page,errors=setup(browser,390,740,admin=True)
    assert page.locator('#nav [data-tab="admin"]').count()==1
    page.evaluate('setDemoViewport(545,24,20)')
    page.wait_for_timeout(80)
    summary=metrics(page)
    assert summary['footer']['bottom'] <= 546, summary
    page.locator('#start').scroll_into_view_if_needed()
    assert metrics(page)['call']['bottom'] <= metrics(page)['footer']['top'] + 1
    page.close()
    print(json.dumps(results,indent=2)); (OUT/'layout-results.json').write_text(json.dumps(results,indent=2))
    browser.close()
server.shutdown()
