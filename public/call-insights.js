import {bill,maxSeconds} from './voice-billing.js';
// Display-only; never changes authorization, rate or final settlement.
export function affordableTalkSeconds(balanceMilli,rateMilliPerMin){
  if(balanceMilli===Infinity)return Infinity;
  if(!Number.isSafeInteger(balanceMilli)||balanceMilli<=0)return 0;
  return maxSeconds(rateMilliPerMin,balanceMilli,Number.MAX_SAFE_INTEGER);
}
export function callBudget(call,seconds){
  const elapsed=Number.isSafeInteger(seconds)&&seconds>=0?seconds:0;
  const cap=Number(call?.max_seconds);
  const limit=Number.isSafeInteger(cap)&&cap>=0?cap:null;
  const time=limit===null?elapsed:Math.min(limit,elapsed);
  const rate=Number(call?.rate_milli_per_min);
  return {elapsed:time,remaining:limit===null?null:Math.max(0,limit-time),percent:limit>0?Math.min(100,time/limit*100):0,
    charge:call?.started_at&&Number.isSafeInteger(rate)&&rate>=0?bill(rate,time):0};
}
// Select audio reports and the actually selected ICE candidate pair. No
// guessed zeroes when telemetry is absent. Values are cumulative call stats.
export function readCallNetwork(report){
  const rows=Array.from(report?.values?.()||report||[]);
  const byId=new Map(rows.map(r=>[r.id,r]));
  const audio=r=>r.kind==='audio'||r.mediaType==='audio';
  const inbound=rows.find(r=>r.type==='inbound-rtp'&&audio(r));
  const outbound=rows.find(r=>r.type==='outbound-rtp'&&audio(r));
  const transport=byId.get(inbound?.transportId||outbound?.transportId)||rows.find(r=>r.type==='transport'&&r.selectedCandidatePairId);
  const pair=byId.get(transport?.selectedCandidatePairId)||rows.find(r=>r.type==='candidate-pair'&&(r.selected===true||(r.nominated===true&&r.state==='succeeded')));
  const codec=byId.get(inbound?.codecId||outbound?.codecId);
  const nonnegative=v=>Number.isFinite(v)&&v>=0;
  const loss=nonnegative(inbound?.packetsReceived)&&Number.isFinite(inbound?.packetsLost)?Math.max(0,inbound.packetsLost):null;
  const total=loss===null?0:loss+inbound.packetsReceived;
  const rtt=pair?.currentRoundTripTime;
  return {
    rttMs:nonnegative(rtt)?Math.round(rtt*1000):null,
    jitterMs:nonnegative(inbound?.jitter)?Math.round(inbound.jitter*1000):null,
    lossPct:total>0?Math.round(loss/total*1000)/10:null,
    codec:typeof codec?.mimeType==='string'?codec.mimeType.replace(/^audio\//i,'').toUpperCase():null,
    packetsIn:nonnegative(inbound?.packetsReceived)?inbound.packetsReceived:null,
    packetsOut:nonnegative(outbound?.packetsSent)?outbound.packetsSent:null
  };
}
export function networkQuality(metrics){
  if(!metrics||[metrics.rttMs,metrics.jitterMs,metrics.lossPct].every(v=>v==null))return {label:'Awaiting telemetry',tone:'muted'};
  const limited=(metrics.rttMs??0)>350||(metrics.jitterMs??0)>45||(metrics.lossPct??0)>5;
  const fair=(metrics.rttMs??0)>150||(metrics.jitterMs??0)>20||(metrics.lossPct??0)>1;
  const complete=[metrics.rttMs,metrics.jitterMs,metrics.lossPct].every(v=>v!=null);
  return limited?{label:'Connection degraded',tone:'red'}:fair?{label:'Connection variable',tone:'amber'}:{label:complete?'Connection stable':'Partial telemetry',tone:complete?'green':'muted'};
}
