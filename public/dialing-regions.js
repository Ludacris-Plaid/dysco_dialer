// A concise, explicit picker of common dialing prefixes. Not a complete
// numbering-plan database; unlisted codes can always be entered manually.
export const DIALING_REGIONS=Object.freeze([
  ['+1','Canada / US / NANP'],['+44','United Kingdom'],['+33','France'],['+49','Germany'],
  ['+61','Australia'],['+64','New Zealand'],['+52','Mexico'],['+55','Brazil'],
  ['+34','Spain'],['+39','Italy'],['+31','Netherlands'],['+46','Sweden'],
  ['+353','Ireland'],['+91','India'],['+81','Japan'],['+82','South Korea'],
  ['+65','Singapore'],['+63','Philippines'],['+971','United Arab Emirates'],
  ['+27','South Africa'],['+234','Nigeria'],['+7','Russia / Kazakhstan']
].map(([code,label])=>Object.freeze({code,label})));
export function dialingRegion(draft){
  return [...DIALING_REGIONS].sort((a,b)=>b.code.length-a.code.length).find(r=>String(draft||'').startsWith(r.code))||null;
}
export function selectDialingPrefix(code){
  if(code==='+')return '+';
  return DIALING_REGIONS.some(r=>r.code===code)?code:null;
}
