// Local-only, accessible product guide. No API request, camera access,
// payment action, or call is triggered by opening the guide.
const DEMO_INFO = {
  balance: ['Balance & wallet', 'Shows available DTK. Tap it to open Wallet, buy a package or create a crypto invoice.'],
  recents: ['Recents', 'Opens saved contacts and recent destinations. Choosing one fills the destination field; it does not start a call.'],
  caller: ['Caller ID', 'The number presented to the destination. Use only a number you are authorised to present. The lock keeps it for future calls.'],
  cnam: ['CNAM lookup', 'When enabled in Profile, Dysco can resolve a caller name for the destination. Toggle it off in Profile to disable lookups.'],
  destination: ['Destination', 'International number to dial. The lock keeps it between calls. Backspace can remove the default +1 or any digit.'],
  keypad: ['Keypad', 'Tap digits to enter the destination or caller ID. During a live call the same keypad sends DTMF tones with Keypad in the call controls.'],
  modes: ['Voice / KYC Studio', 'Voice places a normal phone call. KYC Studio opens the experimental cloud Android workspace; read its warning before use.'],
  call: ['Call button', 'Starts the call. Dysco reserves credit, connects the carrier and opens the live call screen. The button is disabled until the number is valid.'],
  status: ['Status line', 'On the live call screen this line carries Connecting, Ringing, Connected or Ending without competing with the charge counter.'],
  iris: ['IRIS outgoing FX monitor', 'Shows your outgoing voice, the applied pitch shift and the wet mix. It monitors what the other party receives, not their voice.'],
  controls: ['Call controls', 'Mute, Hold and Speaker are primary. Keypad and Voice FX open one tray at a time; END always floats at the bottom.'],
  end: ['END CALL', 'Ends the session and settles billing per connected second. It floats above the controls so it is always reachable.']
};
function dialerReplica() {
  const key = d => `<button type="button" tabindex="-1" class="dd-key">${d}</button>`;
  return `<div class="dialer-demo" role="group" aria-label="Interactive dialer replica">
    <div class="dd-top">
      <button type="button" class="dd-item dd-balance" data-demo="balance"><span class="dd-badge">1</span><span class="dd-dot"></span> 1,234.56 <small>DTK</small></button>
      <button type="button" class="dd-item dd-recents" data-demo="recents"><span class="dd-badge">2</span>Recents</button>
    </div>
    <button type="button" class="dd-item dd-field" data-demo="caller"><span class="dd-badge">3</span><span class="dd-label">SHOW THIS CALLER ID <span class="dd-chip">CNAM</span></span><span class="dd-value">+1 780 475 5555</span><span class="dd-lock">🔒</span></button>
    <button type="button" class="dd-item dd-field" data-demo="destination"><span class="dd-badge">4</span><span class="dd-label">DESTINATION NUMBER</span><span class="dd-value">(587) 335-8767</span><span class="dd-lock">🔓</span></button>
    <div class="dd-item dd-pad" data-demo="keypad"><span class="dd-badge">5</span>${['1','2','3','4','5','6','7','8','9','+','0','⌫'].map(key).join('')}</div>
    <div class="dd-item dd-modes" data-demo="modes"><span class="dd-badge">6</span><span class="dd-mode on">Voice</span><span class="dd-mode">KYC Studio</span></div>
    <button type="button" class="dd-item dd-call" data-demo="call"><span class="dd-badge">7</span>☎ INITIATE CALL</button>
    <p class="dd-hint">Tap a numbered marker to learn what that control does.</p>
    <div class="dd-detail" id="dd-detail" aria-live="polite"><b>Start with the balance</b><span>This is a static replica of the dialer. Nothing here places a call.</span></div>
  </div>`;
}
export function guideChapters({cloudEnabled=false,meterConfigured=false,admin=false}={}) {
  const cloudNotice = cloudEnabled
    ? (meterConfigured ? 'KYC Studio billing follows verified connected video-call seconds; check the session status and receipt.' : 'KYC Studio call metering is currently unavailable. Cloud access remains unmetered until a verified call-event provider is connected.')
    : 'KYC Studio may not be enabled on this deployment. The warning still applies when it is available.';
  const pages = [
    {key:'start',icon:'01',label:'Start',title:'Welcome to Dysco',intro:'A private calling workspace inside Telegram.',steps:[
      ['1','Open the Mini App','Launch Dysco from the Telegram bot. The app signs in to your workspace and loads your balance and history.'],
      ['2','Pick a mode','Voice dials a phone number. KYC Studio opens an experimental cloud Android workspace.'],
      ['3','Know the tabs','Dialer places calls, Call stats shows history, Wallet manages credit, Profile holds calling options and this guide.']
    ],note:'Only call people you are authorised to contact, and only present a caller ID you are entitled to use.'},
    {key:'map',icon:'02',label:'Dialer map',title:'Every control on the dialer',intro:'A replica of the dialer, with the controls explained in place.',demo:true,steps:[
      ['A','Read the room','Balance and Recents sit at the top. Caller ID and destination fill the middle. Keypad, mode switch and call button close the card.'],
      ['B','Lock what repeats','The lock beside a field keeps that caller ID or destination for future calls. Unlock it before editing by keypad.'],
      ['C','One clear action','The call button is the only action that starts a session. It stays disabled until the destination is valid.']
    ],note:'This replica is static. Tapping a marker only opens its explanation; it never dials, spends credit or opens a session.'},
    {key:'dial',icon:'03',label:'Dialing',title:'Place a clean call',intro:'The dialer is built for international numbers and repeat callers.',steps:[
      ['+1','Local numbers','With the default +1, enter the ten national digits. Dashes and brackets are display only.'],
      ['⌫','International numbers','Backspace over the default 1 and plus sign, then enter the country code and local number. Example: +44 20 7946 0958.'],
      ['→','Before you call','Check the destination, the available balance and the caller identity. Tap INITIATE CALL and allow microphone permission when prompted.']
    ],note:'Dysco submits the full international number. A leading plus or country code must match the real destination.'},
    {key:'calls',icon:'04',label:'Live call',title:'Understand the live call screen',intro:'The timer, status, FX monitor and telemetry are separated so nothing pushes the layout around.',steps:[
      ['◌','Timer and status','The timer is its own block. The status line beneath it shows Connecting, Ringing, Connected or Ending. Charge and rate sit on their own rows.'],
      ['∿','IRIS and telemetry','IRIS monitors your outgoing voice and the effect applied to it: FX pitch, wet mix and input level. Six telemetry boxes show packets in, packets out, latency, loss, jitter and codec.'],
      ['■','Controls and END','Mute, Hold and Speaker are primary. Keypad and Voice FX open one tray at a time. END CALL floats at the bottom and is always reachable. Standard voice is $0.50/min, billed per connected second.']
    ],note:'A connected call is billed per second at the destination rate. The standard voice rate is $0.50/min with no mandatory one-minute minimum; destination pricing may differ.'},
    {key:'fx',icon:'05',label:'Voice FX',title:'Shape your outgoing voice',intro:'Voice FX processes your microphone before it reaches the carrier.',steps:[
      ['1','Pick a character','Clean, Deep, Bright, Robot, Monster and Alien set pitch, drive, ring and clarity together. Reset returns to dry audio.'],
      ['2','Dial the intensity','Wet/dry controls how much processed signal is sent. Pitch covers ±24 semitones, Drive adds saturation and Ring adds metallic modulation.'],
      ['3','Watch IRIS','IRIS follows the processed sender track, so the meters show the effect the other party receives. Use 40–70% wet for a strong but intelligible voice.']
    ],note:'Heavy drive and ring can reduce intelligibility. Test with a consenting listener before using a preset on a real call.'},
    {key:'kyc',icon:'06',label:'KYC Studio',title:'Experimental cloud Android workspace',intro:'KYC Studio is a remote Android surface, not a Dysco-to-Dysco video service.',steps:[
      ['1','Read the warning','KYC Studio features are experimental. Use them at your own risk and only with accounts and inputs you are authorised to use.'],
      ['2','Launch and sign in','Select an available app, start the cloud device and sign in through that app’s normal screens. Allow camera or microphone only when the app needs them.'],
      ['3','Close cleanly','End the native call inside the Android app, then close the cloud session. Loading, sign-in, ringing and idle time are not billable call time.']
    ],note:cloudNotice+' Loading, sign-in, ringing and idle time are not billable call time.'},
    {key:'profile',icon:'07',label:'Profile',title:'Calling options and account',intro:'Profile holds the device-level call settings and the destructive session action.',steps:[
      ['1','Volume','Microphone volume runs from 0–200% and is applied through the FX input gain. Speaker volume runs from 0–100% and applies live.'],
      ['2','Call authorization','Choose how long a call may run, from 1 to 60 minutes. Dysco reserves credit against that limit and the selected duration is capped by available balance and the server limit.'],
      ['3','CNAM and sign-out','Toggle caller-name lookup on or off. Sign out of this session sits at the very bottom of Profile, styled as destructive and protected by a confirmation dialog.']
    ],note:'These preferences stay on this device. Signing out ends any active call but keeps your account, credits and history.'},
    {key:'wallet',icon:'08',label:'Wallet',title:'Credits and invoices',intro:'Calling credit is prepaid; calls reserve credit before connecting.',steps:[
      ['1','Choose a pack','Open Wallet, pick a credit pack and review the amount, currency and any advertised bonus.'],
      ['2','Create an invoice','Select BTC, LTC, USDT TRC20, ETH, SOL or TRX. Copy the exact amount, address and network; crypto transfers are generally irreversible.'],
      ['3','Wait for verification','Credit appears after provider confirmation. If an invoice expires, check its status before sending again.']
    ],note:'Never share wallet private keys, authentication codes or session tokens. Use the invoice ID for support.'},
    {key:'help',icon:'09',label:'Help',title:'When something does not work',intro:'Check permission, connection and session state before retrying.',steps:[
      ['1','No microphone','Allow Telegram microphone permission in Android settings, close other apps using the mic, then reopen the Mini App and use Restore mic if it appears.'],
      ['2','No sound','Tap Enable sound if the WebView blocks playback, disconnect Bluetooth and check the speaker route. Keep the app visible during a call.'],
      ['3','Payments or calls','Confirm the invoice network and amount, check the call receipt and keep the call or invoice reference for support.']
    ],note:'A silent call should be ended quickly. Packet counters prove media is moving, not that speech is audible.'}
  ];
  if (admin) pages.push({key:'admin',icon:'10',label:'Admin',title:'Owner administration',intro:'Visible only to an authorised platform owner.',steps:[
    ['1','Operations','Review users, tenants, carrier health and service settings.'],
    ['2','Finance','Reconcile payments and credit records with the existing admin tools.'],
    ['3','Cloud host','Check KYC Studio host state and verify real camera and audio before advertising paid video calling.']
  ],note:'Admin access is server-authorised. The guide never changes permissions or runs an administrative action.'});
  return pages;
}
export function closeUserGuide() {
  const dialog=document.getElementById('dysco-user-guide');
  if(!dialog?.open) return false;
  dialog.close(); return true;
}
export function openUserGuide(options={}) {
  const existing=document.getElementById('dysco-user-guide');
  if(existing?.open){existing.focus();return;}
  const chapters=guideChapters(options);
  const previous=document.activeElement;
  const dialog=document.createElement('dialog');
  dialog.id='dysco-user-guide';dialog.className='dysco-guide';
  dialog.setAttribute('aria-labelledby','guide-title');
  dialog.setAttribute('aria-modal','true');
  const esc=x=>String(x).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  dialog.innerHTML=`
    <div class="guide-header"><div class="guide-header-brand"><img src="/assets/dysco-emblem.webp" alt=""><div><strong>DYSCO</strong><small>Product guide</small></div></div><button type="button" class="guide-close" aria-label="Close user guide">×</button></div>
    <div class="guide-progress-meta"><span id="guide-progress-text"></span><span id="guide-percent"></span></div><div class="guide-progress" role="progressbar" aria-label="Guide progress" aria-valuemin="0" aria-valuemax="100"><i></i></div>
    <div class="guide-tabs" aria-label="Guide chapters">${chapters.map((p,i)=>`<button type="button" data-guide-page="${i}">${esc(p.label)}</button>`).join('')}</div>
    <div class="guide-content" tabindex="-1"></div>
    <div class="guide-controls"><button class="guide-back" type="button">‹ Previous</button><button class="guide-next" type="button">Next chapter ›</button></div>`;
  document.body.appendChild(dialog);
  let index=0;
  const find=selector=>dialog.querySelector(selector);
  function bindDemo() {
    const detail=find('#dd-detail');
    if(!detail)return;
    const show=key=>{
      const info=DEMO_INFO[key]; if(!info)return;
      detail.innerHTML=`<b>${esc(info[0])}</b><span>${esc(info[1])}</span>`;
      dialog.querySelectorAll('[data-demo]').forEach(el=>el.classList.toggle('active',el.dataset.demo===key));
    };
    dialog.querySelectorAll('[data-demo]').forEach(el=>{
      el.addEventListener('click',()=>show(el.dataset.demo));
      el.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();show(el.dataset.demo);}});
    });
  }
  function show(i) {
    index=Math.max(0,Math.min(chapters.length-1,i));const c=chapters[index];
    const progress=Math.round((index+1)/chapters.length*100);
    find('#guide-progress-text').textContent=`Chapter ${index+1} of ${chapters.length}`;
    find('#guide-percent').textContent=progress+'%';
    find('.guide-progress').setAttribute('aria-valuenow',String(progress));
    find('.guide-progress i').style.width=progress+'%';
    dialog.querySelectorAll('[data-guide-page]').forEach((b,i)=>{
      if(i===index)b.setAttribute('aria-current','step');else b.removeAttribute('aria-current');
    });
    const active=find('[aria-current=step]');
    if(active){const rail=find('.guide-tabs');rail.scrollLeft=Math.max(0,active.offsetLeft-rail.offsetLeft-(rail.clientWidth-active.clientWidth)/2);}
    find('.guide-content').innerHTML=`<div class="guide-page"><div class="guide-hero"><span class="guide-number">${esc(c.icon)}</span><div><p class="guide-kicker">${esc(c.label)}</p><h2 id="guide-title">${esc(c.title)}</h2><p>${esc(c.intro)}</p></div></div>${c.demo?dialerReplica():''}<div class="guide-steps">${c.steps.map(([n,h,t])=>`<section class="guide-step"><span class="guide-step-icon" aria-hidden="true">${esc(n)}</span><div><h3>${esc(h)}</h3><p>${esc(t)}</p></div></section>`).join('')}</div><div class="guide-note"><strong>Good to know</strong><p>${esc(c.note)}</p></div></div>`;
    find('.guide-content').scrollTop=0;
    find('.guide-back').disabled=index===0;
    find('.guide-next').textContent=index===chapters.length-1?'Done ✓':'Next chapter ›';
    if(c.demo)bindDemo();
  }
  dialog.addEventListener('click',e=>{
    const b=e.target.closest('button');
    if(!b)return;
    if(b.matches('.guide-close'))dialog.close();
    else if(b.matches('.guide-next')){if(index===chapters.length-1)dialog.close();else show(index+1);}
    else if(b.matches('.guide-back'))show(index-1);
    else if(b.hasAttribute('data-guide-page'))show(Number(b.dataset.guidePage));
  });
  dialog.addEventListener('close',()=>{dialog.remove();if(previous?.isConnected)previous.focus();},{once:true});
  show(0);dialog.showModal();find('.guide-close').focus();
}
