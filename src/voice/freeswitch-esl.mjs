import net from 'node:net';

function readFrame(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error('FreeSWITCH ESL timeout')), timeoutMs);
    const onError = error => finish(error);
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = buffer.subarray(0, headerEnd).toString('utf8');
      const length = Number(header.match(/Content-Length:\s*(\d+)/i)?.[1] || 0);
      const frameEnd = headerEnd + 4 + length;
      if (buffer.length < frameEnd) return;
      const frame = buffer.subarray(0, frameEnd).toString('utf8');
      finish(null, frame);
    };
    function finish(error, value) {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      error ? reject(error) : resolve(value);
    }
    socket.on('data', onData);
    socket.on('error', onError);
  });
}

export class FreeSwitchESL {
  constructor({ host = '127.0.0.1', port = 8021, password, timeoutMs = 8000 } = {}) {
    if (!password) throw new Error('FREESWITCH_ESL_PASSWORD is required');
    Object.assign(this, { host, port, password, timeoutMs });
  }

  async command(command) {
    if (!/^[\x20-\x7e]+$/.test(command) || /[\r\n]/.test(command)) throw new Error('Invalid ESL command');
    const socket = net.createConnection({ host: this.host, port: this.port });
    socket.setNoDelay(true);
    try {
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
        socket.setTimeout(this.timeoutMs, () => reject(new Error('FreeSWITCH ESL connect timeout')));
      });
      socket.setTimeout(0);
      await readFrame(socket, this.timeoutMs); // auth/request
      socket.write(`auth ${this.password}\n\n`);
      const authReply = await readFrame(socket, this.timeoutMs);
      if (!authReply.includes('+OK accepted')) throw new Error('FreeSWITCH ESL authentication failed');
      socket.write(`api ${command}\n\n`);
      const reply = await readFrame(socket, this.timeoutMs);
      const body = reply.split('\r\n\r\n').slice(1).join('\r\n\r\n').trim();
      if (body.startsWith('-ERR')) throw new Error(`FreeSWITCH command rejected: ${body.slice(0, 300)}`);
      return body;
    } finally {
      socket.destroy();
    }
  }

  async status() { return this.command('status'); }
  async showRegistrations() { return this.command('sofia status profile external reg'); }
  async hangup(uuid) {
    if (!/^[0-9a-f-]{36}$/i.test(uuid)) throw new Error('Invalid call UUID');
    return this.command(`uuid_kill ${uuid} NORMAL_CLEARING`);
  }

  async originate({ gateway, destination, callerId, extension, callId, maxSeconds }) {
    if (!/^sipup_0[1-4]$/.test(gateway)) throw new Error('Unknown SIPUP gateway');
    if (!/^\+[1-9]\d{6,14}$/.test(destination) || !/^\+[1-9]\d{6,14}$/.test(callerId)) throw new Error('Invalid E.164 number');
    if (!/^\d{4,12}$/.test(extension) || !/^[0-9a-f-]{36}$/i.test(callId)) throw new Error('Invalid call correlation');
    if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > 3600) throw new Error('Invalid call duration cap');
    // The browser's registered extension is the caller leg. FreeSWITCH bridges
    // that leg to the selected SIPUP gateway; caller ID is supplied by the
    // server only after the caller-ID allowlist has passed.
    const vars = [
      `origination_caller_id_number=${callerId}`,
      `effective_caller_id_number=${callerId}`,
      `origination_uuid=${callId}`,
      `sip_h_X-Dysco-Call-ID=${callId}`,
      `call_timeout=30`,
      `max_forwards=10`,
      `hangup_after_bridge=true`,
      `continue_on_fail=false`,
      `api_on_answer=uuid_setvar ${callId} dysco_answered true`
    ].join(',');
    const dial = `user/${extension} &bridge(sofia/gateway/${gateway}/${destination})`;
    return this.command(`originate {${vars},originate_timeout=30}user/${extension} &bridge(sofia/gateway/${gateway}/${destination})`);
  }
}
