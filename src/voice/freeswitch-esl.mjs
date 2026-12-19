import net from 'node:net';
import { EventEmitter } from 'node:events';

function parseRawEvent(text) {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    try { return JSON.parse(trimmed); } catch { return {}; }
  }
  const out = {};
  for (const line of trimmed.split(/\r?\n/)) {
    const index = line.indexOf(':');
    if (index < 1) continue;
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

function headerBoundary(text) {
  const crlf = text.indexOf('\r\n\r\n');
  const lf = text.indexOf('\n\n');
  if (crlf < 0 && lf < 0) return null;
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}

export function parseEslFrame(frame) {
  const boundary = headerBoundary(frame);
  if (!boundary) return { headers: {}, body: '' };
  const headerText = frame.slice(0, boundary.index);
  const headers = {};
  for (const line of headerText.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { headers, body: frame.slice(boundary.index + boundary.length) };
}

function takeFrame(buffer) {
  const boundary = headerBoundary(buffer.toString('latin1'));
  if (!boundary) return null;
  const header = buffer.subarray(0, boundary.index).toString('utf8');
  const match = header.match(/Content-Length:\s*(\d+)/i);
  const length = match ? Number(match[1]) : 0;
  const frameEnd = boundary.index + boundary.length + length;
  if (buffer.length < frameEnd) return null;
  return { frame: buffer.subarray(0, frameEnd).toString('utf8'), rest: buffer.subarray(frameEnd) };
}

function replyOk(frame) {
  return /\+OK\b/.test(`${frame.headers['reply-text'] || ''} ${frame.body}`);
}

const isError = body => /^-ERR\b/.test(body.trim()) || /^-USAGE\b/.test(body.trim());

export class FreeSwitchESL {
  constructor({ host = '127.0.0.1', port = 8021, password, timeoutMs = 8000 } = {}) {
    if (!password) throw new Error('FREESWITCH_ESL_PASSWORD is required');
    Object.assign(this, { host, port, password, timeoutMs });
  }

  async command(command) {
    if (!/^[\x20-\x7e]+$/.test(command) || /[\r\n]/.test(command)) throw new Error('Invalid ESL command');
    const socket = net.createConnection({ host: this.host, port: this.port });
    socket.setNoDelay(true);
    let buffer = Buffer.alloc(0);
    const nextFrame = () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('FreeSWITCH ESL timeout')), this.timeoutMs);
      const onData = chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        const item = takeFrame(buffer);
        if (item) finish(null, item.frame, item.rest);
      };
      const onError = error => finish(error);
      const onClose = () => finish(new Error('FreeSWITCH ESL closed'));
      function finish(error, frame, rest) {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
        if (rest) buffer = rest;
        error ? reject(error) : resolve(frame);
      }
      socket.on('data', onData);
      socket.on('error', onError);
      socket.on('close', onClose);
    });
    try {
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
        socket.setTimeout(this.timeoutMs, () => reject(new Error('FreeSWITCH ESL connect timeout')));
      });
      socket.setTimeout(0);
      await nextFrame();
      socket.write(`auth ${this.password}\n\n`);
      const auth = await nextFrame();
      if (!auth.includes('+OK accepted')) throw new Error('FreeSWITCH ESL authentication failed');
      socket.write(`api ${command}\n\n`);
      const frame = parseEslFrame(await nextFrame());
      const body = frame.body.trim();
      if (isError(body)) throw new Error(`FreeSWITCH command rejected: ${body.slice(0, 300)}`);
      return body;
    } finally {
      socket.destroy();
    }
  }
}

export class EslEventClient extends EventEmitter {
  constructor({ host = '127.0.0.1', port = 8021, password, timeoutMs = 8000, events = [
    'CHANNEL_ANSWER', 'CHANNEL_BRIDGE', 'CHANNEL_PROGRESS', 'CHANNEL_PROGRESS_MEDIA',
    'CHANNEL_HANGUP_COMPLETE', 'BACKGROUND_JOB', 'CUSTOM'
  ] } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.password = password;
    this.timeoutMs = timeoutMs;
    this.events = events;
    this.socket = null;
    this.stopped = true;
    this.retry = 1000;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.#connect();
  }

  stop() {
    this.stopped = true;
    this.socket?.destroy();
    this.socket = null;
  }

  #connect() {
    if (this.stopped) return;
    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    let buffer = Buffer.alloc(0);
    let state = 'auth-request';
    socket.setNoDelay(true);
    socket.on('connect', () => {
      this.retry = 1000;
      socket.setTimeout(this.timeoutMs, () => socket.destroy(new Error('ESL event connect timeout')));
    });
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const item = takeFrame(buffer);
        if (!item) break;
        buffer = item.rest;
        const frame = parseEslFrame(item.frame);
        const type = frame.headers['content-type'] || '';
        if (state === 'auth-request') {
          socket.write(`auth ${this.password}\n\n`);
          state = 'auth-reply';
          continue;
        }
        if (state === 'auth-reply') {
          if (!replyOk(frame)) {
            socket.destroy(new Error('FreeSWITCH ESL authentication failed'));
            return;
          }
          socket.write(`event plain ${this.events.join(' ')}\n\n`);
          state = 'subscribe';
          continue;
        }
        if (state === 'subscribe') {
          if (!replyOk(frame)) {
            socket.destroy(new Error(`FreeSWITCH event subscription failed: ${(frame.headers['reply-text'] || frame.body).trim()}`));
            return;
          }
          socket.setTimeout(0);
          state = 'ready';
          this.emit('ready');
          continue;
        }
        if (type.includes('text/event-plain') || type.includes('text/event-json')) {
          const event = parseRawEvent(frame.body);
          if (event['Event-Name']) this.emit('event', event);
        }
      }
    });
    socket.on('error', error => this.emit('error', error));
    socket.on('close', () => {
      if (this.socket === socket) this.socket = null;
      if (this.stopped) return;
      setTimeout(() => this.#connect(), this.retry);
      this.retry = Math.min(this.retry * 2, 15000);
    });
  }
}
