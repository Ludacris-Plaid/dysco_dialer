// Generate a private coturn config for a separate directly addressed IPv4 host.
import { writeFileSync } from 'node:fs';
import { mediaAddress, relayConfig } from '../src/voice/network.mjs';
const env = process.env;
const relay = relayConfig(env, [], true);
const media = mediaAddress(env.PUBLIC_IP);
const address = mediaAddress(env.TURN_PUBLIC_IP);
if (address === media) throw Error('Use a separate relay IP or configure managed TURN');
const file = process.argv[2];
if (!file) throw Error('Specify a new private output path outside the web root');
writeFileSync(file, `listening-ip=${address}
relay-ip=${address}
listening-port=3478
tls-listening-port=5349
min-port=49160
max-port=49260
realm=${relay.host}
fingerprint
use-auth-secret
static-auth-secret=${relay.secret}
cert=/etc/turn/tls/fullchain.pem
pkey=/etc/turn/tls/privkey.pem
no-tlsv1
no-tlsv1_1
no-dtls
no-cli
no-multicast-peers
no-tcp-relay
user-quota=8
total-quota=100
denied-peer-ip=0.0.0.0-255.255.255.255
denied-peer-ip=::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
allowed-peer-ip=${media}
`, {mode:0o600,flag:'wx'});
