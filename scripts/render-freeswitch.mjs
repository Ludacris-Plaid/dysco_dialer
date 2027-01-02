import { mediaAddress, trustedCandidates } from '../src/voice/network.mjs';
import { chmodSync, cpSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const source = join(root, 'freeswitch/conf');
const target = resolve(process.argv[2] || join(root, 'freeswitch/rendered'));
const env = process.env;

const values = {
  SIP_DOMAIN: env.SIP_DOMAIN || 'dysco.local',
  PUBLIC_IP: mediaAddress(env.PUBLIC_IP),
  FREESWITCH_XML_URL: env.FREESWITCH_XML_URL || 'http://127.0.0.1:3000/freeswitch/xml',
  FREESWITCH_XML_USERNAME: env.FREESWITCH_XML_USERNAME || 'dysco-xml',
  FREESWITCH_XML_PASSWORD: env.FREESWITCH_XML_PASSWORD || '',
  FREESWITCH_ESL_BIND: env.FREESWITCH_ESL_BIND || '127.0.0.1',
  FREESWITCH_ESL_PORT: env.FREESWITCH_ESL_PORT || '8021',
  FREESWITCH_ESL_PASSWORD: env.FREESWITCH_ESL_PASSWORD || ''
};
for (let n = 1; n <= 4; n++) {
  const id = String(n).padStart(2, '0');
  values[`SIPUP_${id}_USERNAME`] = env[`SIPUP_${id}_USERNAME`] || '';
  values[`SIPUP_${id}_PASSWORD`] = env[`SIPUP_${id}_PASSWORD`] || '';
}

const candidateRules = trustedCandidates(env.TRUSTED_ICE_CIDRS);
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (statSync(file).isDirectory()) walk(file);
    else {
      const rel = relative(source, file);
      if (!rel.endsWith('.xml.template')) continue;
      const input = readFileSync(file, 'utf8').replace('<!-- TRUSTED_ICE -->', candidateRules);
      const missing = [];
      const output = input.replace(/@@([A-Z0-9_]+)@@/g, (_, key) => {
        if (values[key] === undefined) throw new Error(`Unknown FreeSWITCH template variable: ${key}`);
        if (!values[key]) missing.push(key);
        return values[key].replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
      });
      if (missing.length) {
        if (rel.startsWith('sip_profiles/external/')) {
          console.log(`Skipping ${rel}: missing ${[...new Set(missing)].join(', ')}`);
          continue;
        }
        throw new Error(`Missing value for FreeSWITCH template variable: ${[...new Set(missing)].join(', ')}`);
      }
      const outFile = join(target, rel.replace(/\.template$/, ''));
      mkdirSync(join(outFile, '..'), { recursive: true });
      writeFileSync(outFile, output);
    }
  }
}

if (existsSync(target) && readdirSync(target).length) throw Error('Render into an empty staging directory. Existing configuration will not be deleted.');
mkdirSync(target, { recursive: true });
walk(source);

// Copy TLS certs directory if it exists in source
const tlsSource = join(source, 'tls');
const tlsTarget = join(target, 'tls');
if (existsSync(tlsSource)) {
  mkdirSync(tlsTarget, { recursive: true });
  for (const f of readdirSync(tlsSource)) {
    const s = join(tlsSource, f);
    const d = join(tlsTarget, f);
    if (statSync(s).isDirectory()) {
      mkdirSync(d, { recursive: true });
      for (const ff of readdirSync(s)) {
        copyFileSync(join(s, ff), join(d, ff));
      }
    } else {
      copyFileSync(s, d);
    }
  }
}
mkdirSync(join(target, 'recordings'), { recursive: true });
try { chmodSync(join(target, 'recordings'), 0o777); } catch {}
console.log(`Rendered FreeSWITCH configuration to ${target}`);
