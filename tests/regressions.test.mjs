import test from 'node:test';
import assert from 'node:assert/strict';
import { decimalToCents } from '../src/core.mjs';
import { loadConfig } from '../src/config.mjs';
import { resolveApiBase, requestJson } from '../public/api-client.js';
import { validatePaymentSnapshot } from '../src/payment-validation.mjs';
import { NowPaymentsClient } from '../src/carriers/nowpayments.mjs';
import { assertDisposableDatabase } from './test-db-safety.mjs';
import { createApp } from '../src/app.mjs';

const baseEnv = {DATABASE_URL:'postgresql://dysco:dysco@127.0.0.1:55432/dysco_test'};
test('cent conversion rejects hidden fractional cents and overflow', () => {
  assert.equal(decimalToCents('12.340000'), 1234);
  assert.throws(() => decimalToCents('12.3401'));
  assert.throws(() => decimalToCents('90071992547409.92'));
  assert.equal(decimalToCents('90071992547409.91'), Number.MAX_SAFE_INTEGER);
});
test('API endpoint is same-origin by default and configured remote endpoints require HTTPS', () => {
  assert.equal(resolveApiBase('', 'https://custom.example'), '/api');
  assert.equal(resolveApiBase('https://api.example/api/', 'https://app.example'), 'https://api.example/api');
  assert.equal(resolveApiBase('http://localhost:8787/api', 'http://localhost:8787'), '/api');
  assert.throws(() => resolveApiBase('http://api.example/api', 'https://app.example'));
  assert.throws(() => resolveApiBase('https://api.example/api?token=x', 'https://app.example'));
  assert.throws(() => resolveApiBase('https://api.example/', 'https://app.example'));
});
test('JSON client reports HTML misrouting and retains 401 status for login recovery', async () => {
  await assert.rejects(requestJson('/api', '/me', {}, async () => new Response('<html>404</html>')), /non-JSON/);
  await assert.rejects(requestJson('/api', '/me', {}, async () => Response.json({error:'Session expired'}, {status:401})), {status:401});
  assert.deepEqual(await requestJson('/api','/config',{},async()=>Response.json({live:false})), {live:false});
});
test('development auth is opt-in; rejects public bind and remote database', () => {
  assert.equal(loadConfig(baseEnv).devAuth,false);
  assert.equal(loadConfig({...baseEnv, DEV_AUTH:'true'}).devAuth,true);
  assert.throws(()=>loadConfig({...baseEnv,DEV_AUTH:'true',HOST:'0.0.0.0'}), /loopback/);
  assert.throws(()=>loadConfig({...baseEnv,DEV_AUTH:'true',PUBLIC_ORIGIN:'https://app.example'}), /loopback/);
  assert.throws(()=>loadConfig({...baseEnv,DEV_AUTH:'true',DATABASE_URL:'postgresql://host.example/production'}), /local database/);
});
test('destructive integration tests refuse non-local or non-test databases', () => {
  assert.equal(assertDisposableDatabase(baseEnv.DATABASE_URL),baseEnv.DATABASE_URL);
  assert.throws(()=>assertDisposableDatabase('postgresql://host.example/dysco_test'));
  assert.throws(()=>assertDisposableDatabase('postgresql://localhost/production'));
  assert.throws(()=>assertDisposableDatabase('postgresql://localhost/dysco_test?host=production.example'));
});
const o={id:'order',provider_id:'pay',coin:'btc',usd_cents:500,pay_amount:'0.00010000',address:'example'};
const p={orderId:'order',providerId:'pay',payCurrency:'btc',priceCurrency:'usd',priceAmount:'5.00',payAmount:'0.0001',actuallyPaid:'0.0001',address:'example',status:'finished'};
test('payment snapshot checks price, denomination, address and original quote, not only actual paid',()=> {
  assert.equal(validatePaymentSnapshot(o,p).status,'finished');
  assert.equal(validatePaymentSnapshot(o,{...p, actuallyPaid:'0.00009999'}).status,'partially_paid');
  for (const bad of [{providerId:'wrong'},{orderId:'wrong'},{payCurrency:'ltc'},{priceAmount:'4.99'},{payAmount:'0'},{payAmount:'0.00001',actuallyPaid:'0.00001'},{address:'other'},{actuallyPaid:'invalid'}]) {
    assert.throws(()=>validatePaymentSnapshot(o,{...p,...bad}), {status:409});
  }
  assert.throws(()=>validatePaymentSnapshot(o,{...p,address:null},{initial:true}),/address/);
});
test('tiny numeric provider payment values normalize without scientific notation', async()=> {
  const client = new NowPaymentsClient({apiKey:'test',fetchImpl:async()=>Response.json({payment_id:1, pay_amount:1e-8, actually_paid:2.5e-8})});
  const payment=await client.getPayment(1);
  assert.equal(payment.payAmount,'0.00000001');
  assert.equal(payment.actuallyPaid,'0.000000025');
});
test('local health and static routes with fake database; only explicit dev owner is admin', async()=> {
  const config=loadConfig({...baseEnv,DEV_AUTH:'true'});
  let healthy=true;
  const repo={pool:{query:async()=>{if(!healthy) throw Error('DB offline'); return {rows:[]}}}};
  const app=createApp({config,repo,provider:{},paymentProvider:{}});
  assert.equal(app.isAdmin({telegram_id:config.devTelegramId}),true);
  assert.equal(app.isAdmin({telegram_id:'12345'}),false);
  // Invoke the actual HTTP handler with an in-memory response.
  const request=async(url)=>{
    let status,body,headers={};
    const req={url,method:'GET',headers:{}};
    const res={setHeader:(k,v)=>headers[k]=v, writeHead:(s,h)=>{status=s;Object.assign(headers,h)},end:b=>{body=b;res.writableEnded=true}};
    await app.server.listeners('request')[0](req,res);
    return {status,body,headers};
  };
  assert.equal((await request('/health')).status,200);
  healthy=false;
  assert.equal((await request('/health')).status,503);
  for(const path of ['/','/classic','/ghost','/runtime-config.js','/api-client.js','/voice-billing.js','/cloud-audio.js','/brand-logo.css','/assets/dysco-emblem.webp','/ghost/app.js']){
    assert.equal((await request(path)).status,200,path);
  }
  assert.match(String((await request('/')).body),/runtime-config\.js/);
  assert.match(String((await request('/')).body),/dysco-emblem\.webp/);
  assert.match(String((await request('/')).body),/brand-logo\.css/);
  assert.equal((await request('/assets/dysco-emblem.webp')).headers['Content-Type'],'image/webp');
  assert.equal((await request('/app.js')).status,404);
  for (const path of ['/classic','/ghost','/ghost/index.html','/index.html'])
    assert.equal(String((await request(path)).body), String((await request('/')).body));
  assert.match(String((await request('/classic')).body),/runtime-config\.js/);
  app.server.close();
});
