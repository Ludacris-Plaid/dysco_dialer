import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const source = join(root, 'freeswitch/conf');
const target = resolve(process.argv[2] || join(root, 'freeswitch/rendered'));
const env = process.env;

const values = {
  SIP_DOMAIN: env.SIP_DOMAIN || 'dysco.local',
  FREESWITCH_XML_URL: env.FREESWITCH_XML_URL || 'http://app:3000/freeswitch/xml',
  FREESWITCH_XML_USERNAME: env.FREESWITCH_XML_USERNAME || 'dysco-xml',
  FREESWITCH_XML_PASSWORD: env.FREESWITCH_XML_PASSWORD || '',
  FREESWITCH_ESL_BIND: env.FREESWITCH_ESL_BIND || '0.0.0.0',
  FREESWITCH_ESL_PORT: env.FREESWITCH_ESL_PORT || '8021',
  FREESWITCH_ESL_PASSWORD: env.FREESWITCH_ESL_PASSWORD || ''
};
for (let n = 1; n <= 4; n++) {
  const id = String(n).padStart(2, '0');
  values[`SIPUP_${id}_USERNAME`] = env[`SIPUP_${id}_USERNAME`] || '';
  values[`SIPUP_${id}_PASSWORD`] = env[`SIPUP_${id}_PASSWORD`] || '';
}

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (statSync(file).isDirectory()) walk(file);
    else {
      const rel = relative(source, file);
      if (!rel.endsWith('.xml.template')) continue;
      const input = readFileSync(file, 'utf8');
      const output = input.replace(/@@([A-Z0-9_]+)@@/g, (_, key) => {
        if (values[key] === undefined) throw new Error(`Unknown FreeSWITCH template variable: ${key}`);
        if (!values[key]) throw new Error(`Missing value for FreeSWITCH template variable: ${key}`);
        return values[key].replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
      });
      const outFile = join(target, rel.replace(/\.template$/, ''));
      mkdirSync(join(outFile, '..'), { recursive: true });
      writeFileSync(outFile, output);
    }
  }
}

if (existsSync(target)) rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
walk(source);
console.log(`Rendered FreeSWITCH configuration to ${target}`);
