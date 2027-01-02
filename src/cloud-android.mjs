// Android lease and actual call billing are deliberately separate.
export const CLOUD_APPS = Object.freeze({
  telegram: ['org.telegram.messenger', 'org.telegram.messenger.web'],
  whatsapp: ['com.whatsapp'], signal: ['org.thoughtcrime.securesms'],
  meet: ['com.google.android.apps.meetings', 'com.google.android.apps.tachyon'],
  zoom: ['us.zoom.videomeetings'], discord: ['com.discord'],
  teams: ['com.microsoft.teams','com.microsoft.teams.phone'], instagram: ['com.instagram.android'],
  browser: ['com.android.chrome'], 'telegram-web': ['com.android.chrome']
});
export const CLOUD_APP_KEYS=Object.freeze(Object.keys(CLOUD_APPS));
export const CLOUD_LAUNCH_URL=Object.freeze({'telegram-web':'https://web.telegram.org/k/'});
export function cloudAppAllowed(key) { return Object.hasOwn(CLOUD_APPS, key); }
export function verifiedCallCharge(seconds, rate, cap) {
  const s = Math.min(Math.max(0, Math.floor(Number(seconds) || 0)), Math.max(0, Number(cap) || 0));
  const r=Number(rate);
  if(!Number.isSafeInteger(r)||r<0||!Number.isSafeInteger(s))throw new Error('Invalid cloud billing rate or seconds');
  const charge=(BigInt(s)*BigInt(r)+59n)/60n;
  if(charge>BigInt(Number.MAX_SAFE_INTEGER))throw new Error('Cloud charge exceeds safe integer range');
  return Number(charge);
}
export function meterSeconds(previous, reported, maxElapsed, cap) {
  if (!Number.isSafeInteger(reported) || reported < 0 || reported < previous ||
      reported > maxElapsed || reported > cap) throw new Error('Invalid cumulative connected call seconds');
  return reported;
}
export function secureHostUrl(value, development = false) {
  try {
    const u = new URL(value);
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return false;
    return u.protocol === 'https:' || (development && u.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname));
  } catch { return false; }
}
// JPEG SOF dimensions are used to confirm screen frames and account for rotation.
export function jpegDimensions(bytes){
  if(!bytes||bytes.length<10||bytes[0]!==255||bytes[1]!==216)return null;
  for(let i=2;i+3<bytes.length;){
    if(bytes[i++]!==255)return null;
    while(bytes[i]===255)i++;
    const marker=bytes[i++];
    if(marker===217||marker===218)return null;
    if(marker===1||(marker>=208&&marker<=215))continue;
    const len=bytes[i]*256+bytes[i+1];
    if(len<2||i+len>bytes.length)return null;
    if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)&&len>=8){
      const h=bytes[i+3]*256+bytes[i+4],w=bytes[i+5]*256+bytes[i+6];
      return w>0&&h>0?{w,h}:null;
    }
    i+=len;
  }
  return null;
}
export function orientedSize(native,frame){
  if(!native||!Number.isFinite(native.w)||!Number.isFinite(native.h)||native.w<1||native.h<1)return null;
  if(frame && (native.w>native.h)!==(frame.w>frame.h) && frame.w!==frame.h && native.w!==native.h)return {w:native.h,h:native.w};
  return {w:native.w,h:native.h};
}
