// Builds a standalone, non-connected visual preview from the real Ghost markup
// and styles. Only fictitious display data; no API/Telegram/telephony code.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatDestination } from '../public/phone-number.js';
import { dialingRegion } from '../public/dialing-regions.js';
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = path => readFileSync(resolve(project,path),'utf8');
const source = read('public/ghost/app.js');
const snippet = (first,last) => source.slice(source.indexOf(first), source.indexOf(last,source.indexOf(first)));
const dial = new Function("formatDestination", "dialingRegion", `
 const esc=x=>String(x??'').replace(/[&<>"']/g,'');
 const icon=name=>'<img class="mini-icon" src="/ghost/assets/ui-icons/svg/'+name+'-violet.svg" alt="">';
 const usd=cents=>'$'+(Number(cents)/100).toFixed(2);
 const availableDtkText=()=> '25.00';
 const videoMode=false, lockedCallerId=null, lockedDestination=null;
 const dialerCallerId='', dialerDestination='+12025550148';
 const config={standardVoiceRateMilli:50000,videoEnabled:true};
 ${snippet('function dialKeys()','function presetPanel()')}
 ${snippet('function dialer()','function updateActiveField()')}
 return dialer();
`)(formatDestination,dialingRegion);
const nav = [['dialer','call','Dialer'],['stats','recents','Call stats'],['wallet','contacts','Wallet'],['profile','settings','Profile']];
const header = read('public/index.html').match(/<header class="top">[\s\S]*?<\/header>/)[0]
 .replace('DY</span>', 'DU</span>').replace('Dysco<small>loading</small>','Demo User<small>Personal</small>')
 .replace('<div class="top-right">','<div class="top-right"><span class="gpu-badge" data-state="off"><i></i>GPU OFF</span>');
const styles=['public/ghost/brand.css','public/ghost/ghost-extra.css','public/brand-logo.css','public/viewport.css','public/ghost/polish.css','public/user-guide.css','public/ghost/command.css'].map(read).join('\n');
const fontFallback = `@font-face{font-family:PreviewMono;src:url('/ghost/assets/fonts/DejaVuSansMono.ttf')}@font-face{font-family:PreviewDisplay;src:url('/ghost/assets/fonts/SpaceGrotesk_700Bold.ttf')} :root{--mono:PreviewMono,monospace;--display:PreviewDisplay,sans-serif} body.ghost-ui{background:radial-gradient(ellipse at 12% 12%,#28203c55,transparent 50%),radial-gradient(ellipse at 88% 83%,#231b3a66,transparent 52%),#090b10}`;
const raw = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Dysco — visual preview</title><style>${styles}\n${fontFallback}</style></head>
<body class="ghost-ui dialer-page">${header}<div class="shell"><main id="main">${dial}</main><aside></aside></div><footer><nav id="nav" aria-label="Main navigation">${nav.map(([id,glyph,label],i)=>`<button data-tab="${id}" ${i===0?'aria-current="page"':''}><img src="/ghost/assets/ui-icons/svg/${glyph}-violet.svg" alt="">${label}</button>`).join('')}</nav></footer>
<script>
${read('public/phone-number.js').replace(/\bexport /g,'')}
${read('public/user-guide.js').replace(/\bexport /g,'')}
let draft='+12025550148';
const number=document.getElementById('number');
number.classList.add('active');
document.querySelector('[data-field-wrap="destination"]').classList.add('active');
document.querySelectorAll('.dial-pad .key').forEach(b=>b.addEventListener('click',()=>{draft=b.dataset.action==='backspace'?deleteDestinationDigit(draft):appendDestinationDigit(draft,b.dataset.value);number.value=formatDestination(draft);}));
window.resetPreviewNumber=()=>{draft=DEFAULT_DESTINATION;number.value=formatDestination(draft)};
window.openPreviewGuide=()=>openUserGuide({cloudEnabled:true,meterConfigured:false});
window.setPreviewInsets=(top,bottom)=>{document.documentElement.style.setProperty('--tg-content-safe-area-inset-top',top+'px');document.documentElement.style.setProperty('--tg-content-safe-area-inset-bottom',bottom+'px')};
</script></body></html>`;
const types={'.svg':'image/svg+xml','.webp':'image/webp','.ttf':'font/ttf','.png':'image/png'};
const inline=raw.replace(/(\/(?:ghost\/assets|assets)\/[\w.\/-]+\.(?:svg|webp|ttf|png))/g, path=>{
 const extension=path.slice(path.lastIndexOf('.'));
 return 'data:'+types[extension]+';base64,'+readFileSync(resolve(project,'public'+path)).toString('base64');
});
const escapeAttr = s=>s.replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const standalone = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dysco dialer — responsive preview</title><style>
*{box-sizing:border-box}body{margin:0;padding:20px 10px 28px;background:#080a10;color:#f0eafa;font:14px system-ui,sans-serif}header{max-width:720px;margin:0 auto 14px;text-align:center}h1{font-size:21px;margin:0 0 6px}p{color:#a9a1ba;line-height:1.4;margin:0 0 12px}label{font-size:12px;color:#d5c7ed}select,button{font:inherit;background:#201a2c;color:#efe6ff;border:1px solid #514363;border-radius:9px;padding:9px 12px} .toolbar{display:flex;flex-wrap:wrap;justify-content:center;gap:10px;align-items:center}.frame{margin:auto;width:fit-content;max-width:100%;border:1px solid #554267;border-radius:16px;overflow:hidden;box-shadow:0 12px 60px #0009}iframe{display:block;border:0;width:min(390px,calc(100vw - 24px));height:740px;background:#090b10}.notice{font-size:12px;color:#a598b9;text-align:center;margin-top:12px}
</style></head><body><header><h1>Dysco · Dialer preview</h1><p>Original interface, refined proportions. Demo data only — no calls or payments.</p><div class="toolbar"><label for="size">Telegram window</label><select id="size"><option value="320,480">320 × 480 · very short</option><option value="320,568">320 × 568 · compact</option><option value="360,640">360 × 640 · short</option><option value="375,667">375 × 667 · standard</option><option value="390,740" selected>390 × 740 · expanded</option><option value="414,820">414 × 820 · tall</option><option value="430,932">430 × 932 · extra tall</option><option value="844,390">844 × 390 · landscape</option></select><label><input type="checkbox" id="insets"> Simulate safe areas</label><button type="button" id="reset">Reset number</button><button type="button" id="guide">Open user guide</button></div></header><div class="frame"><iframe title="Dysco visual preview" id="device" sandbox="allow-scripts allow-same-origin" srcdoc="${escapeAttr(inline)}"></iframe></div><div class="notice">Try the numbered keys. Reset the +1 prefix, try the keypad or open the guide. Calls and payments are disabled in this offline preview.</div><script>
const size=document.getElementById('size'),device=document.getElementById('device'),insets=document.getElementById('insets');function resize(){const [w,h]=size.value.split(',').map(Number);device.style.width='min('+w+'px,calc(100vw - 24px))';device.style.height=h+'px';device.contentWindow?.setPreviewInsets?.(insets.checked?24:0,insets.checked?20:0);}size.onchange=resize;insets.onchange=resize;device.onload=resize;document.getElementById('reset').onclick=()=>device.contentWindow?.resetPreviewNumber?.();document.getElementById('guide').onclick=()=>device.contentWindow?.openPreviewGuide?.();
</script></body></html>`;
const path = process.argv[2] || resolve(project,'dysco-dialer-preview.html');
writeFileSync(path,standalone);
if(process.argv[3])writeFileSync(process.argv[3],inline);
console.log('Saved standalone offline preview:',path);
