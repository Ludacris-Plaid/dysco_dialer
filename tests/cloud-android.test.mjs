import test from 'node:test';
import assert from 'node:assert/strict';
import { cloudAppAllowed, secureHostUrl, verifiedCallCharge, meterSeconds, jpegDimensions, orientedSize } from '../src/cloud-android.mjs';

test('Android warm-up, idle and ringing with no verified media: no charge',()=>{
  assert.equal(verifiedCallCharge(0,200000,3600),0);
});
test('video connected seconds, no minute minimum, cap and rounding to milli units',()=>{
  assert.equal(verifiedCallCharge(1,200000,3600),3334);
  assert.equal(verifiedCallCharge(15,200000,3600),50000);
  assert.equal(verifiedCallCharge(60,200000,3600),200000);
  assert.equal(verifiedCallCharge(122,200000,60),200000);
  assert.equal(verifiedCallCharge(30,0,3600),0);
});
test('provider cumulative report cannot move backwards, charge future time or exceed cap',()=>{
  assert.equal(meterSeconds(3,5,100,60),5);
  assert.equal(meterSeconds(5,5,100,60),5);
  for(const bad of [2,-1,61,2.5,'6',NaN])assert.throws(()=>meterSeconds(3,bad,100,60));
  assert.throws(()=>meterSeconds(0,10,9,60));
});
test('cloud app catalogue limited to supported real apps',()=>{
  for(const app of ['telegram','whatsapp','signal','meet','zoom','discord','teams','instagram','browser','telegram-web'])assert.equal(cloudAppAllowed(app),true);
  for(const app of ['lens','kyc','toString','__proto__','unknown'])assert.equal(cloudAppAllowed(app),false);
});
test('host URL must be HTTPS in production and may not contain credentials or a path',()=>{
  assert.equal(secureHostUrl('https://android.example.com'),true);
  assert.equal(secureHostUrl('http://127.0.0.1:8800',true),true);
  for(const u of ['http://android.example.com','http://127.0.0.1:8800','https://u:p@host','https://host/path','https://host?token=a',''])assert.equal(secureHostUrl(u),false);
});

import { readFileSync } from 'node:fs';
test('valid JPEG screen dimensions and rotated Android touch size',()=>{
  assert.deepEqual(jpegDimensions(readFileSync('tests/fixtures/black-test.jpg')),{w:16,h:32});
  assert.equal(jpegDimensions(Buffer.from([255,216,255,217])),null);
  assert.deepEqual(orientedSize({w:720,h:1280},{w:640,h:360}),{w:1280,h:720});
});
