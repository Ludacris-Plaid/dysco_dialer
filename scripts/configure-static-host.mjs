// Configure the existing Vercel frontend for the existing separate Node / Android hosts.
// This generates local config only; never deploys or contacts external systems.
import { readFileSync,writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
function endpoint(input,protocol,originOnly=true){
  const u=new URL(input);
  if(u.protocol!==protocol||u.username||u.password||u.search||u.hash||(!u.hostname)||/\s/.test(String(input))||(originOnly&&u.pathname!=='/'))throw new Error('Invalid '+protocol+' endpoint');
  return originOnly?u.origin:u.href;
}
export function staticHostConfig(base,{apiOrigin,androidOrigin,sipWssUrl}){
  const api=endpoint(apiOrigin,'https:');
  const android=androidOrigin?endpoint(androidOrigin,'https:'):null;
  const sip=sipWssUrl?new URL(endpoint(sipWssUrl,'wss:',false)).origin:null;
  const connect=["'self'",api,...(android?[android,android.replace(/^https:/,'wss:')]:[]),...(sip?[sip]:[])].join(' ');
  const images=["'self'",'data:','blob:',...(android?[android]:[])].join(' ');
  const csp=`default-src 'self'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src ${images}; media-src 'self' blob: data:; connect-src ${connect}; frame-ancestors https://web.telegram.org https://*.telegram.org 'self'`;
  const config=structuredClone(base);
  let found=false;
  for(const rule of config.headers||[])for(const header of rule.headers||[])if(header.key.toLowerCase()==='content-security-policy'){header.value=csp;found=true;}
  if(!found)throw new Error('Existing Vercel security header block not found');
  return {config,runtime:'// Generated public endpoint only. No secrets.\nwindow.DYSCO_API_BASE = '+JSON.stringify(api+'/api')+';\n'};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [apiOrigin,androidOrigin,sipWssUrl]=process.argv.slice(2);
  if(!apiOrigin){console.error('Usage: node scripts/configure-static-host.mjs https://api.example.com https://android.example.com wss://sip.example.com');process.exit(1);}
  const base=JSON.parse(readFileSync('vercel.json','utf8'));
  const out=staticHostConfig(base,{apiOrigin,androidOrigin,sipWssUrl});
  writeFileSync('vercel.json',JSON.stringify(out.config,null,2)+'\n');
  writeFileSync('public/runtime-config.js',out.runtime);
  console.log('Static deployment config generated. Set backend ALLOWED_ORIGINS and agent DYSCO_PUBLIC_ORIGIN to your frontend origin before deployment.');
}
