import { loadConfig } from './config.mjs';
import { createPool, migrate } from './db.mjs';
import { createRepository, httpError } from './repository.mjs';
import { createApp } from './app.mjs';
import { SipupClient } from './carriers/sipup-client.mjs';
import { createPaymentProvider } from './carriers/nowpayments.mjs';
import { FreeSwitchESL, EslEventClient } from './voice/freeswitch-esl.mjs';
import { FreeSwitchProvider, MockProvider } from './voice/freeswitch.mjs';
import { CallWorker } from './voice/worker.mjs';

function configuredDevices(config, env = process.env) {
  if (config.callProvider === 'mock') {
    return [1, 2, 3, 4].map(n => ({
      provider: 'mock', gateway_name: `mock_0${n}`, provider_device_id: `mock-${n}`,
      description: `Virtual line ${n}`, provisioned_caller_id: null, max_concurrent: 1, enabled: true, healthy: true, registered: true
    }));
  }
  const devices = [];
  for (let n = 1; n <= 4; n++) {
    const id = String(n).padStart(2, '0');
    const username = env[`SIPUP_${id}_USERNAME`] || '';
    const providerDeviceId = env[`SIPUP_${id}_DEVICE_ID`] || '';
    if (!username || !providerDeviceId) continue;
    const callerId = env[`SIPUP_${id}_PROVISIONED_CALLER_ID`] || null;
    devices.push({
      provider: 'sipup', gateway_name: `sipup_${id}`, provider_device_id: providerDeviceId,
      description: env[`SIPUP_${id}_DESCRIPTION`] || `SIPUP line ${n}`,
      provisioned_caller_id: callerId,
      max_concurrent: 1,
      enabled: true, healthy: false, registered: false,
      tenant_id: env[`SIPUP_${id}_TENANT_ID`] || null
    });
  }
  return devices;
}

async function main() {
  const env = process.env;
  const config = loadConfig(env);
  const pool = createPool(config.databaseUrl, { ssl: config.databaseSsl });
  await migrate(pool);
  const repo = createRepository(pool, config);
  await repo.syncDevices(configuredDevices(config, env));

  const sipupClient = config.sipup.apiKey
    ? new SipupClient({ apiKey: config.sipup.apiKey, baseUrl: config.sipup.apiBase }) : null;
  const paymentProvider = createPaymentProvider(config);
  let provider;
  let eventClient = null;
  if (config.callProvider === 'freeswitch') {
    const esl = new FreeSwitchESL(config.freeswitch);
    provider = new FreeSwitchProvider({
      esl, domain: config.sipDomain, sipupRealm: env.SIPUP_SIP_REALM || 'sip.sipup.org'
    });
    eventClient = new EslEventClient(config.freeswitch);
  } else {
    provider = new MockProvider();
  }
  const worker = new CallWorker({ repo, provider, config, sipupClient });
  if (eventClient) {
    eventClient.on('event', event => worker.handleEvent(event).catch(error => console.error('ESL event error', error.message)));
    eventClient.on('error', error => console.error('ESL event connection', error.message));
    eventClient.start();
  }

  const app = createApp({ config, repo, provider, paymentProvider, sipupClient });
  worker.start();

  const intervals = [];
  const every = (ms, fn) => {
    const timer = setInterval(() => Promise.resolve(fn()).catch(error => console.error('maintenance', error.message)), ms);
    timer.unref();
    intervals.push(timer);
  };
  every(config.paymentReconcileMs, async () => {
    for (const order of await repo.pendingOrders()) {
      try { await app.syncOrderById(order.id); }
      catch (error) { console.error('payment reconcile', order.id, error.message); }
    }
  });
  every(60000, () => pool.query("delete from auth_replay where created_at < now()-interval '15 minutes'"));
  every(15000, async () => {
    if (!provider.gatewayRegistered) return;
    for (const device of await repo.listDevices()) {
      if (device.provider !== 'sipup' || !device.enabled) continue;
      const registered = await provider.gatewayRegistered(device.gateway_name);
      await repo.setDeviceHealth(device.gateway_name, { healthy: registered, registered });
    }
  });

  const shutdown = async () => {
    for (const timer of intervals) clearInterval(timer);
    eventClient?.stop();
    await worker.stop();
    await new Promise(resolve => app.server.close(resolve));
    await pool.end();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(config.port, config.host, resolve);
  });
  console.log(`Dysco Dialer MVP on ${config.origin} (${config.callProvider}/${config.paymentsProvider})`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
