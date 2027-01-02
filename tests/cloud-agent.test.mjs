import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp, writeFile, rm, copyFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function waitUntil(fn,ms=12000){const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await pause(100);}throw Error('Timed out');}
test('mocked Android host: claim, boot, frame-ready, CORS/auth, input and cleanup', {timeout:25000},async()=>{
  const dir=await mkdtemp(join(process.cwd(),'.dysco-agent-test-'));
  let child,api,logs='',claims=0,ready=false,ended=false;
  const session={id:'abc-123',app:'telegram',stream_token:'test-screen-token'};
  const write=async(name,body)=>writeFile(join(dir,name),'#!/bin/sh\n'+body+'\n',{mode:0o700});
  try{
    await write('emulator','exec sleep 120');
    await write('adb',`case "$*" in
      "devices") printf 'List of devices attached\\n';;
      *sys.boot_completed*) echo 1;;
      *'pm list packages'*) echo package:org.telegram.messenger;;
      *'wm size'*) echo 'Physical size: 720x1280';;
      *screenrecord*) while true; do printf 'frame'; sleep 1; done;;
      *) exit 0;;
    esac`);
    await copyFile('tests/fixtures/black-test.jpg',join(dir,'frame.jpg'));
    await write('ffmpeg',`while true; do cat '${dir}/frame.jpg'; sleep 1; done`);
    api=http.createServer(async(req,res)=>{
      let raw='';for await(const c of req)raw+=c;const body=JSON.parse(raw);
      assert.equal(req.headers.authorization,'Bearer fake-agent-token');
      res.setHeader('Content-Type','application/json');
      if(req.url.endsWith('/claim')){assert.equal(body.protocol,'android-remote-v1');res.end(JSON.stringify({session:claims++===0?session:null}));}
      else{if(body.state==='ready')ready=true;if(['ended','failed'].includes(body.state))ended=true;res.end(JSON.stringify({session:{state:body.state}}));}
    });
    api.listen(0,'127.0.0.1');await once(api,'listening');
    const free=net.createServer();free.listen(0,'127.0.0.1');await once(free,'listening');const agentPort=free.address().port;await new Promise(r=>free.close(r));
    child=spawn(process.execPath,['src/video-agent.mjs'],{env:{PATH:dir+':'+process.env.PATH,DYSCO_API_BASE:'http://127.0.0.1:'+api.address().port,DYSCO_PUBLIC_ORIGIN:'https://app.example.com',VIDEO_AGENT_TOKEN:'fake-agent-token',VIDEO_AGENT_PORT:String(agentPort),VIDEO_SLOTS:'1'},stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);
    await waitUntil(()=>ready);
    const base='http://127.0.0.1:'+agentPort;
    const req=(path,opts={})=>fetch(base+path,opts);
    assert.equal((await req('/input/'+session.id+'?token=wrong',{method:'POST',body:'{}'})).status,403);
    assert.equal((await req('/input/'+session.id+'?token='+session.stream_token,{method:'POST',headers:{Origin:'https://bad.example.com'},body:'{}'})).status,403);
    const input=await req('/input/'+session.id+'?token='+session.stream_token,{method:'POST',headers:{Origin:'https://app.example.com','Content-Type':'application/json'},body:JSON.stringify({type:'tap',x:.5,y:.5})});assert.equal(input.status,200);assert.equal(input.headers.get('Access-Control-Allow-Origin'),'https://app.example.com');
    const cap=await req('/status/'+session.id+'?token='+session.stream_token);assert.deepEqual(await cap.json(),{state:'ready',screen:'available',audio:'unavailable',camera:'none',browserCamera:false});
    const res=await req('/stream/'+session.id+'?token='+session.stream_token);assert.equal(res.status,200);
    const reader=res.body.getReader();const frame=await reader.read();assert.match(Buffer.from(frame.value).toString(),/--frame/);await reader.cancel();
    assert.equal((await req('/camera/'+session.id+'?token='+session.stream_token,{method:'POST',body:'test'})).status,404);
    child.kill('SIGTERM');await waitUntil(()=>ended);await Promise.race([once(child,'exit'),pause(4000)]);
  }catch(e){throw Error(e.message+'\n'+logs);}
  finally{if(child?.exitCode===null)child.kill('SIGKILL');if(api){api.closeAllConnections();await new Promise(r=>api.close(r));}await rm(dir,{recursive:true,force:true});}
});
