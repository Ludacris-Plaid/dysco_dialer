// Standalone visual review of the production call template and CSS. No
// application boot, media permission, telephony, auth, payment or remote API.
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {formatDestination} from '../public/phone-number.js';
const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const read=p=>readFileSync(resolve(project,p),'utf8');
const source=read('public/ghost/app.js');
const start=source.indexOf('function callScreen()'),end=source.indexOf('function qualitySummary(',start);
const markup=new Function('formatDestination',`
  const current={destination:'+12025550148',caller_id:'Authorized line',state:'connected',rate_milli_per_min:50000,max_seconds:600};
  const config={live:true},media={session:true};
  const esc=x=>String(x??'').replace(/[&<>"']/g,'');
  const clock=s=>String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0');
  const usd=c=>'$'+(c/100).toFixed(2),fmtDtk=n=>(n/100000).toFixed(3),projectedMilli=()=>128334,callElapsed=()=>154;
  const stateLabel=()=> '● CALL CONNECTED', availableDtkText=()=> '25.00';
  const head=()=>'',btn=(label,action,cls='',extra='')=>'<button class="'+cls+'" data-action="'+action+'" '+extra+' disabled>'+label+'</button>';
  const muted=false,held=false,dtmfOpen=false,fxOpen=false,busy=false,voiceIndicators=false,fxActive=()=>false;
  ${source.slice(start,end)}
  return callScreen();
`)(formatDestination);
const styles=['public/ghost/brand.css','public/ghost/ghost-extra.css','public/viewport.css','public/ghost/polish.css','public/ghost/command.css'].map(read).join('\n');
const acoustics=read('public/acoustic-metrics.js').replace(/\bexport /g,'');
const scope=read('public/ghost/audio.js').replace(/^import[^\n]*\n/,'');
const html=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dysco · Call command preview</title><style>${styles}
body.ghost-ui.call-page{max-width:550px;margin:auto;background:radial-gradient(ellipse at top,#211532,#090b10 65%)}body.call-page .shell{display:block!important;height:var(--dysco-viewport);min-height:0;overflow:hidden}body.call-page main{height:100%;overflow-y:auto!important;padding-top:44px!important}.preview-label{position:fixed;top:0;left:0;right:0;z-index:99;text-align:center;padding:8px;background:#362148;color:#f4eaff;font:11px system-ui;border-bottom:1px solid #704c92}body.call-page .active-call .danger.wide{opacity:.65} .active-call button{pointer-events:none}.preview-note{font-size:11px;color:#b9a9d5;text-align:center;padding:8px}
</style></head><body class="ghost-ui call-page"><div class="preview-label">OFFLINE DESIGN PREVIEW · EXAMPLE CALL DATA · NO LIVE AUDIO</div><div class="shell"><main>${markup}<p class="preview-note">This is an isolated interface example. IRIS remains unavailable without a real connected microphone.</p></main></div><script>
${acoustics}
${scope}
const view=new AudioScope(document.getElementById('scope'));view.setAnalysisEnabled(false);view.enabled=!matchMedia('(prefers-reduced-motion: reduce)').matches;
const text=(id,value)=>{const el=document.getElementById(id);if(el)el.textContent=value;};
text('call-cost-usd','$1.28');text('call-remaining','07:26');text('metric-energy','7,522');text('metric-rtt','24 ms');text('metric-jitter','4 ms');text('metric-loss','0.2%');text('metric-codec','OPUS');text('network-quality','Example metrics');text('iris-status','No live microphone in preview');
document.getElementById('call-budget-bar').style.width='25.7%';
document.querySelectorAll('button').forEach(b=>b.disabled=true);
</script></body></html>`;
writeFileSync(process.argv[2]||resolve(project,'dysco-active-call-preview.html'),html);
