import {createHmac,timingSafeEqual,randomUUID} from 'node:crypto';
export const uuid=()=>randomUUID();
export const safeEqual=(a,b)=>{const x=Buffer.from(String(a)),y=Buffer.from(String(b));return x.length===y.length&&timingSafeEqual(x,y)};
export const hmac=(alg,key,data,enc='hex')=>createHmac(alg,key).update(data).digest(enc);
export const sorted=(x)=>Array.isArray(x)?x.map(sorted):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sorted(x[k])])):x;
export const verifyIpn=(body,sig,key)=>!!key&&safeEqual(hmac('sha512',key,JSON.stringify(sorted(body))),sig||'');
export function telegramIdentity(raw,botToken,now=Math.floor(Date.now()/1000)){
 const p=new URLSearchParams(raw); if(new Set(p.keys()).size!==[...p.keys()].length)throw Error('Duplicate auth fields'); const hash=p.get('hash');p.delete('hash');
 const data=[...p].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>`${k}=${v}`).join('\n');
 const secret=createHmac('sha256','WebAppData').update(botToken).digest();
 if(!hash||!safeEqual(hmac('sha256',secret,data),hash)||!fresh(p.get('auth_date'),now))throw Error('Invalid Telegram authorization');
 const u=JSON.parse(p.get('user')||'null'); if(!u||!/^\d+$/.test(String(u.id)))throw Error('Invalid Telegram identity');return {id:String(u.id),name:String(u.first_name||'Telegram user').slice(0,100)};
}
function fresh(date,now){const n=Number(date);return Number.isInteger(n)&&n<=now+30&&n>=now-300}
export function widgetIdentity(body,botToken,now=Math.floor(Date.now()/1000)){
 const {hash,...fields}=body;
 return widgetVerify(fields,hash,botToken,now);
}
import {createHash} from 'node:crypto';
function widgetVerify(fields,hash,botToken,now){const allowed=['id','first_name','last_name','username','photo_url','auth_date'];if(Object.keys(fields).some(k=>!allowed.includes(k)))throw Error('Unexpected auth field');const data=Object.keys(fields).sort().map(k=>`${k}=${fields[k]}`).join('\n');if(!hash||!safeEqual(hmac('sha256',createHash('sha256').update(botToken).digest(),data),hash)||!fresh(fields.auth_date,now)||!/^\d+$/.test(String(fields.id)))throw Error('Invalid login');return{id:String(fields.id),name:String(fields.first_name||'User').slice(0,100)}}
export function normalizeNumber(n){const s=String(n||'').replace(/[\s().-]/g,'');if(!/^\+[1-9]\d{6,14}$/.test(s))throw Error('Enter an international number with + and country code');return s}
export const bill=(rate,seconds)=>Math.ceil(rate*Math.max(0,seconds)/60);
export function maxSeconds(rate,balance,cap){return Math.min(cap,Math.floor(balance*60/rate))}
export const COINS=['btc','ltc','usdttrc20'];
export function twilioSignature(url,params,key){return hmac('sha1',key,url+Object.keys(params).sort().map(k=>k+params[k]).join(''),'base64')}
export const xml=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
export function voiceJwt(c,identity){const b=x=>Buffer.from(JSON.stringify(x)).toString('base64url');const now=Math.floor(Date.now()/1000);const a=b({typ:'JWT',alg:'HS256',cty:'twilio-fpa;v=1'})+'.'+b({jti:`${c.keySid}-${uuid()}`,iss:c.keySid,sub:c.accountSid,iat:now,nbf:now,exp:now+300,grants:{identity,voice:{outgoing:{application_sid:c.appSid}}}});return a+'.'+hmac('sha256',c.keySecret,a,'base64url')}
