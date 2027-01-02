import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestApp } from './helpers.mjs';

const overrides={VIDEO_ENABLED:'true',VIDEO_AGENT_TOKEN:'agent-test-secret',VIDEO_CALL_METER_TOKEN:'meter-test-secret',VIDEO_PRICE_MILLI_PER_MIN:'200000',VIDEO_HOST_URL:'http://127.0.0.1:8800',VIDEO_HOST_NAME:'test-host'};
const request=(ctx,path,body,token)=>fetch(ctx.base+'/api/video/'+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body)});
const agent=(ctx,path,body)=>request(ctx,'agent/'+path,{host:'test-host',slot:'slot-1',protocol:'android-remote-v1',...body},overrides.VIDEO_AGENT_TOKEN);

test('cloud Android: atomic lease, no boot or idle charges, provider-only verified call seconds, tenant isolation',async()=>{
  const ctx=await setupTestApp({configOverrides:overrides});
  try{
    const alice=await ctx.repo.bootstrapUser({id:'111111111',name:'Alice'});
    const bob=await ctx.repo.bootstrapUser({id:'222222222',name:'Bob'});
    await ctx.pool.query('update wallets set balance_milli=1000000 where tenant_id=$1',[alice.tenant_id]);
    const session=await ctx.repo.allocateVideoSession(alice,{app:'telegram'});
    assert.equal(session.state,'allocating');assert.equal(session.started_at,null);
    await assert.rejects(()=>ctx.repo.getVideoSession(bob,session.id),/not found/);
    await assert.rejects(()=>ctx.repo.allocateVideoSession(alice,{app:'telegram'}),/active video session/);
    await assert.rejects(()=>ctx.repo.allocateVideoSession(bob,{app:'lens'}),/Unsupported/);
    await assert.rejects(()=>ctx.repo.allocateVideoSession(bob,{app:'telegram',faceModelId:'fake'}),/authentic/);
    const claims=await Promise.all([agent(ctx,'claim',{}),agent(ctx,'claim',{})]);
    const claimed=(await Promise.all(claims.map(r=>r.json()))).filter(r=>r.session);
    assert.equal(claimed.length,1);assert.equal(claimed[0].session.id,session.id);
    const row=await ctx.repo.getVideoSession(alice,session.id);
    assert.equal(row.started_at,null);assert.equal(row.state,'booting');
    const premature=await request(ctx,'meter/connected-seconds',{sessionId:session.id,connectedSeconds:1},overrides.VIDEO_CALL_METER_TOKEN);
    assert.equal(premature.status,409);
    const hb=await agent(ctx,'heartbeat',{slot:row.slot,sessionId:session.id,state:'ready'});assert.equal((await hb.json()).session.state,'ready');
    await ctx.pool.query("update video_sessions set started_at=now()-interval '90 seconds' where id=$1",[session.id]);
    assert.equal((await request(ctx,'meter/connected-seconds',{sessionId:session.id,connectedSeconds:12},overrides.VIDEO_AGENT_TOKEN)).status,403);
    for(let i=0;i<2;i++)assert.equal((await request(ctx,'meter/connected-seconds',{sessionId:session.id,connectedSeconds:12},overrides.VIDEO_CALL_METER_TOKEN)).status,200);
    const ended=await ctx.repo.endVideoSession(alice,session.id);
    assert.equal(Number(ended.charge_milli),40000);
    assert.equal(Number((await ctx.repo.endVideoSession(alice,session.id)).charge_milli),40000);
    const warm=await ctx.repo.allocateVideoSession(alice,{app:'telegram'});
    await ctx.pool.query("update video_sessions set state='booting',started_at=now()-interval '90 seconds' where id=$1",[warm.id]);
    assert.equal(Number((await ctx.repo.endVideoSession(alice,warm.id)).charge_milli),0);
    const idle=await ctx.repo.allocateVideoSession(alice,{app:'telegram'});
    await ctx.pool.query("update video_sessions set state='ready',started_at=now()-interval '90 seconds' where id=$1",[idle.id]);
    assert.equal(Number((await ctx.repo.endVideoSession(alice,idle.id)).charge_milli),0);
  }finally{await ctx.close();}
});
