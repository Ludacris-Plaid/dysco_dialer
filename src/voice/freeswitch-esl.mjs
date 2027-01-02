import net from 'node:net';
import { EventEmitter } from 'node:events';

export function parseRawEvent(text) {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    try { return JSON.parse(trimmed); } catch { return {}; }
  }
  const out = {};
  const boundary = headerBoundary(text);
  const headers = boundary ? text.slice(0, boundary.index) : trimmed;
  if (boundary) out._body = text.slice(boundary.index + boundary.length);
  for (const line of headers.split(/\r?\n/)) {
    const index = line.indexOf(':');
    if (index < 1) continue;
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (key) {
      try { out[key] = decodeURIComponent(value); }
      catch { out[key] = value; }
    }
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
    let buffer = Buffer.alloc(0), failure, pending;
    const frames = [];
    const fail = error => {
      failure ||= error;
      if (pending) { const { reject, timer } = pending; pending = null; clearTimeout(timer); reject(failure); }
    };
    socket.on('error', fail);
    socket.on('close', () => fail(new Error('FreeSWITCH ESL closed')));
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 8 * 1024 * 1024) { socket.destroy(new Error('ESL frame too large')); return; }
      for (;;) {
        const item = takeFrame(buffer);
        if (!item) break;
        buffer = item.rest;
        if (pending) {
          const {resolve,timer} = pending; pending = null; clearTimeout(timer); resolve(item.frame);
        } else frames.push(item.frame);
        if (frames.length > 32) { socket.destroy(new Error('Unexpected ESL frame backlog')); break; }
      }
    });
    const nextFrame = () => {
      if (frames.length) return Promise.resolve(frames.shift());
      if (failure) return Promise.reject(failure);
      return new Promise((resolve,reject) => {
        const timer=setTimeout(() => fail(new Error('FreeSWITCH ESL timeout')),this.timeoutMs);
        pending={resolve,reject,timer};
      });
    };
    try {
      const greeting = parseEslFrame(await nextFrame());
      if (greeting.headers['content-type'] !== 'auth/request') throw new Error('Unexpected FreeSWITCH ESL greeting');
      socket.write(`auth ${this.password}\n\n`);
      const auth = await nextFrame();
      if (!auth.includes('+OK accepted')) throw new Error('FreeSWITCH ESL authentication failed');
      const background = command.startsWith('bgapi ');
      socket.write((background ? command : 'api ' + command) + '\n\n');
      const frame = parseEslFrame(await nextFrame());
      const type = frame.headers['content-type'];
      if (!['api/response','command/reply'].includes(type)) throw new Error('Unexpected FreeSWITCH command response');
      const body = frame.body.trim() || frame.headers['reply-text'] || '';
      if (isError(body)) throw Object.assign(new Error(`FreeSWITCH command rejected: ${body.slice(0, 300)}`), {code:'ESL_REJECTED'});
      if (background && !/^\+OK\s+Job-UUID:\s*[a-f0-9-]{36}$/i.test(body)) throw Error('Missing FreeSWITCH job acknowledgement');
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
    this.ready = false;
    this.retry = 1000;
    this.retryTimer = null;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.#connect();
  }

  stop() {
    this.stopped = true;
    this.ready = false;
    clearTimeout(this.retryTimer); this.retryTimer = null;
    this.socket?.destroy();
    this.socket = null;
  }

  #connect() {
    if (this.stopped || this.socket) return;
    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    let buffer = Buffer.alloc(0);
    let state = 'auth-request';
    socket.setNoDelay(true);
    socket.setTimeout(this.timeoutMs, () => socket.destroy(new Error('ESL event connect timeout')));
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 8 * 1024 * 1024) { socket.destroy(new Error('ESL event frame too large')); return; }
      for (;;) {
        const item = takeFrame(buffer);
        if (!item) break;
        buffer = item.rest;
        const frame = parseEslFrame(item.frame);
        const type = frame.headers['content-type'] || '';
        if (state === 'auth-request') {
          if (type !== 'auth/request') { socket.destroy(new Error('Unexpected ESL event greeting')); return; }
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
          socket.setKeepAlive(true, 15000);
          this.ready = true;
          this.retry = 1000;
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
      if (this.socket !== socket) return;
      this.socket = null;
      this.ready = false;
      if (this.stopped) return;
      this.retryTimer = setTimeout(() => { this.retryTimer=null; this.#connect(); }, this.retry);
      this.retry = Math.min(this.retry * 2, 15000);
    });
  }
}
