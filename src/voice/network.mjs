import { BlockList, isIPv4 } from 'node:net';
import { createHmac } from 'node:crypto';

const excluded = new BlockList();
for (const cidr of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
  '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16',
  '198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']) {
  const [ip, prefix] = cidr.split('/');
  excluded.addSubnet(ip, Number(prefix));
}
export function mediaAddress(ip) {
  if (!isIPv4(ip) || excluded.check(ip)) throw Error('PUBLIC_IP must be the actual public IPv4 of the FreeSWITCH media host');
  return ip;
}
export function trustedCandidates(value = '') {
  return value.split(',').map(s=>s.trim()).filter(Boolean).map(cidr => {
    const [ip, prefix] = cidr.split('/');
    if (!isIPv4(ip) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)
        || !/^[^/]+\/(1[6-9]|2\d|3[0-2])$/.test(cidr)) throw Error('Use explicit private ICE subnets /16 to /32');
    const n = ip.split('.').reduce((a,b)=>a*256+Number(b),0);
    if (n % 2**(32-Number(prefix))) throw Error('Use the network address for trusted ICE subnets');
    return '<node type="allow" cidr="'+cidr+'"/>';
  }).join('\n      ');
}
export function relayConfig(env, servers, required) {
  const host = env.TURN_HOST, secret = env.TURN_SHARED_SECRET;
  if (host || secret) {
    if (!host || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host)
        || /\.example(\.com)?$/i.test(host) || !/^[A-Za-z0-9_+=/-]{32,256}$/.test(secret || ''))
      throw Error('Configure TURN_HOST and a random TURN_SHARED_SECRET of at least 32 characters');
    return {host, secret};
  }
  if (required && !servers.some(s => [s.urls].flat().some(url=>/^turns?:/i.test(url))))
    throw Error('Voice deployment needs authenticated TURN in ICE_SERVERS_JSON or TURN_HOST and TURN_SHARED_SECRET');
  return null;
}
export function callIce(config, username, ttl, now = Date.now()) {
  if (!config.relay) return config.iceServers;
  const {host,secret} = config.relay;
  const user = (Math.floor(now / 1000) + ttl + config.maxCallSeconds + 300) + ':' + username;
  return [...config.iceServers, {urls: ['turn:'+host+':3478?transport=udp','turn:'+host+':3478?transport=tcp',
    'turns:'+host+':5349?transport=tcp'], username:user,credential:createHmac('sha1', secret).update(user).digest('base64')}];
}
