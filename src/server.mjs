import { scheduleMaintenance } from './maintenance.mjs';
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
  let app, worker, eventClient = null;
  const jobs = [];
  let closing;
  const shutdown = () => closing ??= (async () => {
    eventClient?.stop();
    const tasks = jobs.map(job => job.stop());
    if (app) tasks.push(app.stopMaintenance());
    if (worker) tasks.push(worker.stop());
    if (app?.server.listening) tasks.push(new Promise(resolve => app.server.close(resolve)));
    try { await Promise.all(tasks); }
    finally { await pool.end(); }
  })();
  try {
    await migrate(pool);
    const repo = createRepository(pool, config);
    await repo.syncDevices(configuredDevices(config, env));

    const sipupClient = config.sipup.apiKey
      ? new SipupClient({ apiKey: config.sipup.apiKey, baseUrl: config.sipup.apiBase }) : null;
    const paymentProvider = createPaymentProvider(config);
    let provider;
    if (config.callProvider === 'freeswitch') {
      const esl = new FreeSwitchESL(config.freeswitch);
      provider = new FreeSwitchProvider({
        esl, domain: config.sipDomain, sipupRealm: env.SIPUP_SIP_REALM || 'sip.sipup.org'
      });
      eventClient = new EslEventClient(config.freeswitch);
      provider.eventsReady = () => eventClient.ready;
    } else {
      provider = new MockProvider();
    }
    worker = new CallWorker({ repo, provider, config, sipupClient });
    if (eventClient) {
      // Preserve event ordering for each call (answer, bridge, hangup).
      const eventChains = new Map();
      eventClient.on('event', event => {
        const key = event['variable_dysco_call_id'] || event['Unique-ID'] || 'other';
        const next = (eventChains.get(key) || Promise.resolve()).then(() => worker.handleEvent(event))
          .catch(error => console.error('ESL event error', error.message))
          .finally(() => { if (eventChains.get(key) === next) eventChains.delete(key); });
        eventChains.set(key, next);
      });
      eventClient.on('error', error => console.error('ESL event connection', error.message));
    }

    app = createApp({ config, repo, provider, paymentProvider, sipupClient, onCallQueued: () => worker.wake() });
    await new Promise((resolve, reject) => {
      const onError = error => reject(error);
      app.server.once('error', onError);
      app.server.listen(config.port, config.host, () => {
        app.server.removeListener('error', onError);
        resolve();
      });
    });
    eventClient?.start();
    worker.start();
    const every = (ms, fn) => jobs.push(scheduleMaintenance(ms, fn));
    every(config.paymentReconcileMs, async () => {
      for (const order of await repo.pendingOrders()) {
        try { await app.syncOrderById(order.id); }
        catch (error) { console.error('payment reconcile', order.id, error.message); }
      }
    });
    every(60000, () => pool.query("delete from auth_replay where created_at < now()-interval '15 minutes'"));
    const checkGateways = async () => {
      if (!eventClient || !provider.gatewayRegistered) return;
      await Promise.all((await repo.listDevices()).map(async device => {
        if (device.provider !== 'sipup' || !device.enabled) return;
        const registered = eventClient.ready && await provider.gatewayRegistered(device.gateway_name) && eventClient.ready;
        await repo.setDeviceHealth(device.gateway_name, { healthy: registered, registered });
      }));
    };
    eventClient?.on('ready', () => checkGateways().catch(error => console.error('Gateway check', error.message)));
    every(15000, checkGateways);

    const onSignal = () => shutdown().catch(error => {
      console.error('Shutdown failed:', error.message);
      process.exitCode = 1;
    });
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    console.log(`Dysco Dialer MVP on ${config.origin} (${config.callProvider}/${config.paymentsProvider})`);
  } catch (error) {
    try { await shutdown(); } catch (cleanupError) { console.error('Startup cleanup failed:', cleanupError.message); }
    throw error;
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
