import { uuid, xmlEscape } from '../core.mjs';

const UUID_RE = /^[0-9a-f-]{36}$/i;
const GATEWAY_RE = /^[a-z0-9_]{3,40}$/;
const DOMAIN_RE = /^[A-Za-z0-9.-]+$/;

function cleanName(value) {
  return String(value || '').replace(/[^A-Za-z0-9 ._-]/g, '').trim().slice(0, 50);
}

export function buildOriginateCommand({ gateway, destination, callerId, callerName, aUuid, callId, extension, domain, maxSeconds, sipupRealm = 'sip.sipup.org' }) {
  if (!GATEWAY_RE.test(gateway)) throw new Error('Invalid gateway name');
  if (!DOMAIN_RE.test(domain)) throw new Error('Invalid SIP domain');
  if (!DOMAIN_RE.test(sipupRealm)) throw new Error('Invalid SIPUP realm');
  if (!/^\+[1-9]\d{6,14}$/.test(destination)) throw new Error('Invalid destination');
  if (!/^\+?\d{3,32}$/.test(callerId)) throw new Error('Invalid caller ID');
  if (!/^[A-Za-z0-9_]{3,64}$/.test(extension)) throw new Error('Invalid extension');
  if (!UUID_RE.test(aUuid) || !UUID_RE.test(callId)) throw new Error('Invalid call UUID');
  if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > 3600) throw new Error('Invalid call cap');
  const name = cleanName(callerName) || 'Unknown';
  // SIPUP gateway dialstrings use the dialed digits; a leading + makes FreeSWITCH reject the bridge.
  const warned = destination.replace(/^\+/, '');
  const asserted = `<sip:${callerId}@${sipupRealm}>`;
  const exported = [
    'dysco_call_id', 'origination_caller_id_number', 'origination_caller_id_name',
    'effective_caller_id_number', 'effective_caller_id_name',
    'sip_h_P-Asserted-Identity', 'sip_h_Remote-Party-ID'
  ].join(',');
  const vars = [
    `origination_uuid=${aUuid}`,
    `dysco_call_id=${callId}`,
    `export_vars='${exported}'`,
    `origination_caller_id_number=${callerId}`,
    `origination_caller_id_name=${name}`,
    `effective_caller_id_number=${callerId}`,
    `effective_caller_id_name=${name}`,
    `sip_h_P-Asserted-Identity=${asserted}`,
    `sip_h_Remote-Party-ID=<sip:${callerId}@${sipupRealm};party=calling>`,
    'include_external_ip=true',
    'ignore_early_media=true',
    'call_timeout=30',
    'originate_timeout=30',
    `media_timeout=${(maxSeconds + 20) * 1000}`,
    'media_heartbeat=10',
    'execute_on_answer=avmd_start',
    'hangup_after_bridge=true',
    'continue_on_fail=false',
    `originate_inline=false`
  ].join(',');
  return `bgapi originate {${vars}}user/${extension}@${domain} &bridge(sofia/gateway/${gateway}/${warned})`;
}

export class FreeSwitchProvider {
  constructor({ esl, domain, sipupRealm = 'sip.sipup.org', logger = console }) {
    this.esl = esl;
    this.domain = domain;
    this.sipupRealm = sipupRealm;
    this.logger = logger;
  }

  async originate(call) {
    const aUuid = call.a_leg_uuid || uuid();
    const command = buildOriginateCommand({
      gateway: call.gateway_name,
      destination: call.destination,
      callerId: call.caller_id,
      callerName: call.caller_name || '',
      aUuid,
      callId: call.id,
      extension: call.voice_username,
      domain: this.domain,
      maxSeconds: call.max_seconds,
      sipupRealm: this.sipupRealm
    });
    const result = await this.esl.command(command);
    return { aLegUuid: aUuid, jobUuid: result.replace(/^\+OK\s*/, '').replace(/^Job-UUID:\s*/i,'').trim() || null };
  }

  async hardCap(call, bLegUuid) {
    if (!UUID_RE.test(bLegUuid)) return;
    await this.esl.command(`sched_api +${call.max_seconds} cap-${call.id} uuid_kill ${bLegUuid} NORMAL_CLEARING`);
  }

  async startRecording(call, bLegUuid, path) {
    if (!UUID_RE.test(bLegUuid || '') || !path) return false;
    try {
      await this.esl.command(`uuid_record ${bLegUuid} start ${path}`);
      return true;
    } catch (error) {
      this.logger.error?.('FreeSWITCH record start failed', call.id, error.message);
      return false;
    }
  }

  async stopRecording(call, bLegUuid) {
    if (!UUID_RE.test(bLegUuid || '')) return;
    try { await this.esl.command(`uuid_record ${bLegUuid} stop`); } catch {}
  }

  async cancelCap(callId) {
    await this.esl.command(`sched_del cap-${callId}`).catch(() => null);
  }

  async hangup(call) {
    const ids = [call.b_leg_uuid, call.a_leg_uuid].filter(id => UUID_RE.test(id || ''));
    if (!ids.length) return true;
    let confirmed = 0;
    for (const id of ids) {
      try {
        await this.esl.command(`uuid_kill ${id} NORMAL_CLEARING`);
        confirmed++;
      } catch (error) {
        if (/NO_SUCH_CHANNEL|no such channel|not found|Invalid uuid/i.test(error.message)) {
          // A leg that already disappeared is already hung up.
          confirmed++;
        } else {
          this.logger.error?.('FreeSWITCH hangup failed', id, error.message);
        }
      }
    }
    if (confirmed === 0) throw new Error('No carrier leg acknowledged hangup');
    if (confirmed !== ids.length) throw new Error('Not all carrier legs acknowledged hangup');
    return true;
  }

  async gatewayRegistered(gateway) {
    if (!GATEWAY_RE.test(gateway)) return false;
    try {
      const result = await this.esl.command(`sofia status gateway ${gateway}`);
      const state = /^\s*State[ \t:]+(\S+)/im.exec(result)?.[1];
      const status = /^\s*Status[ \t:]+(\S+)/im.exec(result)?.[1];
      return /^REGED$/i.test(state || '') && !/^DOWN$/i.test(status || '');
    } catch {
      return false;
    }
  }

  directoryXml({ username, password, name }) {
    const safeUser = xmlEscape(username);
    const safePass = xmlEscape(password);
    const display = xmlEscape(cleanName(name) || username);
    const domain = xmlEscape(this.domain);
    return `<?xml version="1.0" encoding="UTF-8"?>
<document type="freeswitch/xml">
  <section name="directory">
    <domain name="${domain}">
      <params>
        <param name="dial-string" value="{^^:sip_invite_domain=\${dialed_domain}:presence_id=\${dialed_user}@\${dialed_domain}}\${sofia_contact(\${dialed_user}@\${dialed_domain})}"/>
      </params>
      <users>
        <user id="${safeUser}">
          <params>
            <param name="password" value="${safePass}"/>
          </params>
          <variables>
            <variable name="user_context" value="default"/>
            <variable name="effective_caller_id_number" value="${safeUser}"/>
            <variable name="effective_caller_id_name" value="${display}"/>
            <variable name="include_external_ip" value="true"/>
            <variable name="callgroup" value="dysco_webrtc"/>
          </variables>
        </user>
      </users>
    </domain>
  </section>
</document>`;
  }

  emptyDialplanXml() {
    return `<?xml version="1.0" encoding="UTF-8"?>
<document type="freeswitch/xml">
  <section name="dialplan">
    <context name="default">
      <extension name="public_reject">
        <condition field="destination_number" expression="^.*$">
          <action application="respond" data="403 Not authorized"/>
        </condition>
      </extension>
    </context>
  </section>
</document>`;
  }
}

export class MockProvider {
  async originate(call) { return { aLegUuid: uuid(), jobUuid: 'mock' }; }
  async startRecording() { return false; }
  async stopRecording() {}
  async hardCap() {}
  async cancelCap() {}
  async hangup() { return true; }
  async gatewayRegistered() { return true; }
  directoryXml({ username, password, name }) {
    return `<?xml version="1.0" encoding="UTF-8"?><document type="freeswitch/xml"><section name="directory"><domain name="mock"><users><user id="${xmlEscape(username)}"><params><param name="password" value="${xmlEscape(password)}"/></params><variables><variable name="effective_caller_id_name" value="${xmlEscape(name || username)}"/></variables></user></users></domain></section></document>`;
  }
  emptyDialplanXml() {
    return '<?xml version="1.0" encoding="UTF-8"?><document type="freeswitch/xml"><section name="dialplan"><context name="default"></context></section></document>';
  }
}
