// Bounded RFC 6455 transport for the genuine, session-bound microphone bridge.
import { createHash } from 'node:crypto';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const LIMIT = 64 * 1024;
const OUT_LIMIT = 256 * 1024;
export function acceptWebSocket(req, socket, head = Buffer.alloc(0)) {
  const key = req.headers['sec-websocket-key'];
  if (req.method !== 'GET' || req.headers['sec-websocket-version'] !== '13' ||
      String(req.headers.upgrade).toLowerCase() !== 'websocket' ||
      !String(req.headers.connection).toLowerCase().split(/\s*,\s*/).includes('upgrade') ||
      !/^[A-Za-z0-9+/]{22}==$/.test(String(key || ''))) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const listeners = {message:[],close:[],binary:[]};
  let buffer=Buffer.alloc(0), closed=false, fragments=[], fragmentBytes=0, fragmentedOpcode=0, awaitingPong=false, heartbeat;
  function emit(type,arg){for(const fn of listeners[type])try{fn(arg);}catch{}}
  function finish(){if(closed)return;closed=true;clearInterval(heartbeat);buffer=Buffer.alloc(0);fragments=[];emit('close');}
  function sendFrame(op,payload){
    if(closed || socket.destroyed)return false;
    if(socket.writableLength>OUT_LIMIT){socket.destroy();finish();return false;}
    if(payload.length>LIMIT)return false;
    let h;
    if(payload.length<126){h=Buffer.from([0x80|op,payload.length]);}
    else if(payload.length<65536){h=Buffer.alloc(4);h[0]=0x80|op;h[1]=126;h.writeUInt16BE(payload.length,2);}
    else {h=Buffer.alloc(10);h[0]=0x80|op;h[1]=127;h.writeBigUInt64BE(BigInt(payload.length),2);}
    try{socket.write(Buffer.concat([h,payload]));return true;}catch{socket.destroy();finish();return false;}
  }
  function close(code=1000){
    if(closed)return;
    const payload=Buffer.alloc(2);payload.writeUInt16BE(code);
    sendFrame(8,payload);finish();socket.end();
    const timer=setTimeout(()=>socket.destroy(),1500);timer.unref();
  }
  function message(op,payload){if(op===1)emit('message',payload.toString('utf8'));else emit('binary',payload);}
  function parse(){
    while(!closed && buffer.length>=2){
      const b0=buffer[0],b1=buffer[1],op=b0&15,fin=!!(b0&128);
      if((b0&112)||!(b1&128)||![0,1,2,8,9,10].includes(op))return close(1002);
      let len=b1&127,off=2;
      if(len===126){if(buffer.length<4)return;len=buffer.readUInt16BE(2);off=4;if(len<126)return close(1002);}
      else if(len===127){if(buffer.length<10)return;const big=buffer.readBigUInt64BE(2);if(big>BigInt(LIMIT))return close(1009);len=Number(big);off=10;if(len<65536)return close(1002);}
      if(len>LIMIT)return close(1009);
      if(op>=8 && (!fin||len>125))return close(1002);
      if(buffer.length<off+4+len)return;
      const mask=buffer.subarray(off,off+4);off+=4;
      const payload=Buffer.from(buffer.subarray(off,off+len));
      for(let i=0;i<payload.length;i++)payload[i]^=mask[i&3];
      buffer=buffer.subarray(off+len);
      if(op===8){if(len===1)return close(1002);sendFrame(8,payload);finish();socket.end();return;}
      if(op===9){sendFrame(10,payload);continue;}
      if(op===10){awaitingPong=false;continue;}
      if(op===0){
        if(!fragmentedOpcode)return close(1002);
        fragmentBytes+=len;if(fragmentBytes>LIMIT)return close(1009);
        fragments.push(payload);
        if(fin){message(fragmentedOpcode,Buffer.concat(fragments,fragmentBytes));fragments=[];fragmentBytes=0;fragmentedOpcode=0;}
      }else{
        if(fragmentedOpcode)return close(1002);
        if(fin)message(op,payload);
        else{fragmentedOpcode=op;fragments=[payload];fragmentBytes=len;}
      }
    }
  }
  function ingest(chunk){
    if(closed)return;
    // Node supplies bounded chunks. Parse between chunks to avoid retaining an endless partial frame.
    if(buffer.length+chunk.length>LIMIT*2+14)return close(1009);
    buffer=Buffer.concat([buffer,chunk]);parse();
  }
  socket.on('data',ingest);socket.on('end',()=>{finish();socket.destroy();});socket.on('close',finish);socket.on('error',()=>{finish();socket.destroy();});
  heartbeat=setInterval(()=>{if(awaitingPong){socket.destroy();finish();return;}awaitingPong=true;sendFrame(9,Buffer.alloc(0));},15000);heartbeat.unref();
  if(head.length)queueMicrotask(()=>ingest(head));
  return {on(type,fn){if(listeners[type])listeners[type].push(fn);},sendText(text){return sendFrame(1,Buffer.from(String(text)));},sendBinary(data){return sendFrame(2,Buffer.from(data));},close,get closed(){return closed;}};
}
