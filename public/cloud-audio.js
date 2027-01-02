// PCM utilities for consented, unmodified browser microphone and speaker audio.
export function toPcm48k(samples,rate){
  if(!samples?.length || !Number.isFinite(rate) || rate<=0)return new ArrayBuffer(0);
  const count=Math.round(samples.length*48000/rate);
  const pcm=new DataView(new ArrayBuffer(count*2));
  for(let i=0;i<count;i++){
    const index=i*rate/48000,lo=Math.min(samples.length-1,Math.floor(index)),hi=Math.min(samples.length-1,lo+1);
    const value=(samples[lo]||0)*(1-(index-lo))+(samples[hi]||0)*(index-lo);
    pcm.setInt16(i*2,Math.round(Math.max(-1,Math.min(1,value))*32767),true);
  }
  return pcm.buffer;
}
export function pcmToFloat(buffer){
  const view=new DataView(buffer),out=new Float32Array(Math.floor(view.byteLength/2));
  for(let i=0;i<out.length;i++)out[i]=view.getInt16(i*2,true)/32768;
  return out;
}
// Start after a small jitter buffer. When delayed, drop excess backlog instead
// of accumulating several seconds of increasingly stale speech.
export function playbackStart(now,next,duration){
  if(![now,next,duration].every(Number.isFinite)||duration<=0)return null;
  const start=Math.max(now+0.025,next);
  if(start-now+duration>0.3)return null;
  return start;
}
