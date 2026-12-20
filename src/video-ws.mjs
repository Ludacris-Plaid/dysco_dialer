// Minimal RFC6455 WebSocket server helpers (no dependencies) for the video host.
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function acceptWebSocket(req, socket, head = Buffer.alloc(0)) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return null; }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  const listeners = { message: [], close: [], binary: [] };
  let closed = false;
  function emit(type, arg) { for (const fn of listeners[type]) { try { fn(arg); } catch {} } }
  function parse() {
    for (;;) {
      if (buffer.length < 2) return;
      const b0 = buffer[0], b1 = buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (buffer.length < 10) return; const hi = buffer.readUInt32BE(2), lo = buffer.readUInt32BE(6); len = hi * 2 ** 32 + lo; offset = 10; }
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + len) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(buffer.subarray(offset, offset + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buffer = buffer.subarray(offset + len);
      if (opcode === 0x8) { try { socket.end(); } catch {} closed = true; emit('close'); return; }
      if (opcode === 0x9) { sendFrame(0xA, payload); continue; }
      if (opcode === 0x1) emit('message', payload.toString('utf8'));
      else if (opcode === 0x2) emit('binary', payload);
    }
  }
  function sendFrame(opcode, payload) {
    if (closed || socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
    else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[1] = 127; header.writeUInt32BE(Math.floor(len / 2 ** 32), 2); header.writeUInt32BE(len >>> 0, 6); }
    header[0] = 0x80 | opcode;
    try { socket.write(Buffer.concat([header, payload])); } catch {}
  }
  socket.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]); parse(); });
  socket.on('close', () => { if (!closed) { closed = true; emit('close'); } });
  socket.on('error', () => { if (!closed) { closed = true; emit('close'); } });
  return {
    on(type, fn) { if (listeners[type]) listeners[type].push(fn); },
    sendText(text) { sendFrame(0x1, Buffer.from(String(text))); },
    sendBinary(buf) { sendFrame(0x2, Buffer.isBuffer(buf) ? buf : Buffer.from(buf)); },
    close() { if (closed) return; closed = true; try { sendFrame(0x8, Buffer.alloc(0)); socket.end(); } catch {} emit('close'); },
    get closed() { return closed; }
  };
}
