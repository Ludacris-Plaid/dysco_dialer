// A local-only, accessible user guide. Content is static and no API request,
// camera access, payment action, or call is triggered by opening the guide.
export function guideChapters({cloudEnabled=false,meterConfigured=false,admin=false}={}) {
  const cloudNotice = cloudEnabled ? (meterConfigured
    ? 'Billing requires verified connected video-call seconds; check the session status and receipt.'
    : 'Video call metering is currently unavailable. Cloud access remains unmetered until a verified call event provider is connected.')
    : 'Cloud Android may not yet be enabled for this deployment. Use the main Ghost interface when the feature is available.';
  const pages = [
    {key:'start',icon:'01',label:'Start here',title:'Welcome to Dysco',intro:'Your calling workspace inside Telegram.',steps:[
      ['1','Open Dysco','Launch the Mini App from your Telegram bot and allow the app to finish signing in to your personal workspace.'],
      ['2','Choose how to call','Use Voice for a phone number. Use Cloud Android to open a supported app on a remote Android device.'],
      ['3','Use the bottom menu','Dialer is your home. Call stats or History shows activity, Wallet manages credits, and Profile holds your account and this guide.']
    ],note:'Use your own account, and only call people you are authorized to contact.'},
    {key:'dial',icon:'02',label:'Dialer',title:'Dial with confidence',intro:'Enter an international destination, review the details, and start a voice call.',steps:[
      ['+1','Local calls','The destination starts with +1. Enter the ten national digits. For example, +1 202-555-0148.'],
      ['⌫','International calls','Use backspace to remove the default 1 (and + if needed). Enter the country code followed by the local number, without the domestic trunk prefix where applicable. For example, +442079460958.'],
      ['→','Place your call','Review the destination, available credits and quoted rate. Use only a caller identity you are authorized to present. Tap the call button when ready.']
    ],note:'Dashes are for display only. Dysco submits the complete international phone number, including the country code.'},
    {key:'wallet',icon:'03',label:'Wallet',title:'Fund your calling wallet',intro:'Calling credits are prepaid. Your wallet shows the available and reserved balance.',steps:[
      ['1','Choose a credit pack','Open Wallet and select a pack. The checkout shows the amount, currency and any advertised bonus.'],
      ['2','Create a crypto invoice','Choose one of the available coins, including BTC, LTC or USDT on TRON (TRC20). Copy the exact amount and receiving address or use the invoice QR code.'],
      ['3','Wait for confirmation','Send on the exact network specified. Confirm the address, amount and network before sending; crypto transactions are generally irreversible. Credit is added after provider verification.']
    ],note:'If an invoice expires or stays pending, check its status before sending again. Contact support with the invoice ID rather than creating duplicate payments.'},
    {key:'voice',icon:'04',label:'Voice calls',title:'Understand the active call screen',intro:'The dialer transitions to the live session screen once a call starts.',steps:[
      ['◌','Connection','The status describes whether the call is connecting, ringing, connected or ending. Allow microphone permission only when you want to call.'],
      ['∿','Live controls','Mute and speaker control audio; hold or keypad controls may be available depending on the connection. The session timer and network metrics reflect available media data. IRIS voice stress analysis displays your local microphone’s audio level and pitch changes only; these do not determine stress or truthfulness. You can pause this analysis on the call screen.'],
      ['■','Finish and review','Tap End Call, wait for settlement and check your call receipt or Call stats. The standard voice rate is $0.50/min, billed per connected second. Destination-specific rates may vary.']
    ],note:'A short call is not charged a mandatory one-minute minimum. A failed or unanswered call is not counted as connected talk time.'},
    {key:'cloud',icon:'05',label:'Cloud Android',title:'Call through the cloud Android device',intro:'Cloud Android opens a remote mobile device on the configured Vast.ai host; it is not a Dysco-to-Dysco video service.',steps:[
      ['1','Select an app','In the Ghost Dialer, tap Cloud Android and select an available native app. Launch the device and wait for its status to become ready.'],
      ['2','Sign in and choose a contact','Use your own account and the app’s normal login, permissions and contact screens. Only use legitimate, consenting camera and microphone inputs.'],
      ['3','Make the native call','Start the video call inside the selected Android app. Verify that the recipient can see and hear you. End the call within the native app, then close the cloud session.']
    ],note:cloudNotice+' Loading, sign-in, ringing and idle time are not billable video-call time. Actual media depends on the host’s supported camera and audio integration.'},
    {key:'history',icon:'06',label:'Activity',title:'Review your account and activity',intro:'See your usage, manage your saved information and track your credit balance.',steps:[
      ['1','Call stats','Review call history, total connected duration, charges and other available statistics. The Ghost interface can export call history.'],
      ['2','Contacts and recordings','Use saved contacts for quick dialing where available. Recordings may appear if enabled; observe consent and privacy requirements before recording or sharing calls.'],
      ['3','Profile','Check your workspace, account information and current balance. Sign out from Profile when finished on a shared device.']
    ],note:'Never share your Telegram login codes, payment credentials, or session tokens with other users.'},
    {key:'help',icon:'07',label:'Help',title:'If something does not work',intro:'First check the session status, your connection and your permissions.',steps:[
      ['1','Voice','Confirm the country code and number, available balance, network and microphone permission. If a session is still ending, wait for its final status.'],
      ['2','Cloud Android','Check GPU status. Allow the host to boot and reconnect if the screen stops responding. If the genuine camera or audio feed is unavailable, stop and contact support.'],
      ['3','Payments','Check the invoice status and confirm that the network and amount match your transfer. Share the invoice or call reference with support, without private keys or authentication codes.']
    ],note:'Keep Telegram updated for the best Mini App viewport and media experience.'}
  ];
  if(admin) pages.push({key:'admin',icon:'08',label:'Admin',title:'Owner-only administration',intro:'The admin area is visible only to an authorized platform owner.',steps:[
    ['1','Operations','Review user and tenant activity, carrier and service health, and system settings.'],
    ['2','Wallet and invoices','Review payment reconciliation and credit records using the existing admin tools.'],
    ['3','Cloud host','Check the configured Vast host and availability. Verify real camera and audio operation and native connection events before advertising paid video calling.']
  ],note:'Admin access is server-authorized; the guide never changes permissions or runs an administrative action.'});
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
    <div class="guide-header"><div class="guide-header-brand"><img src="/assets/dysco-emblem.webp" alt=""><div><strong>DYSCO</strong><small>User guide</small></div></div><button type="button" class="guide-close" aria-label="Close user guide">×</button></div>
    <div class="guide-progress-meta"><span id="guide-progress-text"></span><span id="guide-percent"></span></div><div class="guide-progress" role="progressbar" aria-label="Guide progress" aria-valuemin="0" aria-valuemax="100"><i></i></div>
    <div class="guide-tabs" aria-label="Guide chapters">${chapters.map((p,i)=>`<button type="button" data-guide-page="${i}">${esc(p.label)}</button>`).join('')}</div>
    <div class="guide-content" tabindex="-1"></div>
    <div class="guide-controls"><button class="guide-back" type="button">‹ Previous</button><button class="guide-next" type="button">Next chapter ›</button></div>`;
  document.body.appendChild(dialog);
  let index=0;
  const find=selector=>dialog.querySelector(selector);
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
    find('.guide-content').innerHTML=`<div class="guide-page"><div class="guide-hero"><span class="guide-number">${esc(c.icon)}</span><div><p class="guide-kicker">${esc(c.label)}</p><h2 id="guide-title">${esc(c.title)}</h2><p>${esc(c.intro)}</p></div></div><div class="guide-steps">${c.steps.map(([n,h,t])=>`<section class="guide-step"><span class="guide-step-icon" aria-hidden="true">${esc(n)}</span><div><h3>${esc(h)}</h3><p>${esc(t)}</p></div></section>`).join('')}</div><div class="guide-note"><strong>Good to know</strong><p>${esc(c.note)}</p></div></div>`;
    find('.guide-content').scrollTop=0;
    find('.guide-back').disabled=index===0;
    find('.guide-next').textContent=index===chapters.length-1?'Done ✓':'Next chapter ›';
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
