/** Descriptive local microphone acoustics, NOT a stress/emotion/lie classifier.
 * Sample buffers are short-lived, never transmitted or stored by this module.
 */
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi,n));
export function measureVoiceFrame(samples, sampleRate) {
  if (!samples?.length || !Number.isFinite(sampleRate) || sampleRate < 8000) return null;
  let sum=0, mean=0, peak=0;
  for(const v of samples) { if(!Number.isFinite(v))return null; mean+=v; sum+=v*v; peak=Math.max(peak,Math.abs(v)); }
  mean/=samples.length;
  const rms=Math.sqrt(sum/samples.length);
  const dbfs=20*Math.log10(Math.max(rms,1e-6));
  const level=Math.round(clamp((dbfs+60)/60,0,1)*100);
  let pitch=null;
  // Reject very quiet/unvoiced frames; search a plausible f0 range, not a
  // demographic or emotional classification. Normalize autocorrelation.
  if(rms>=.004){
    const lo=Math.floor(sampleRate/450),hi=Math.min(Math.floor(sampleRate/65),Math.floor(samples.length/2));
    if(hi>lo){
      const corr=[];
      for(let lag=lo;lag<=hi;lag++){
        let xy=0,xx=0,yy=0;
        for(let i=0;i<samples.length-lag;i+=3){
          const x=samples[i]-mean,y=samples[i+lag]-mean;
          xy+=x*y;xx+=x*x;yy+=y*y;
        }
        corr.push(xx>0&&yy>0?xy/Math.sqrt(xx*yy):0);
      }
      const best=Math.max(...corr);
      if(best>=.72){
        // Prefer the first pronounced local maximum to reduce octave errors.
        for(let i=1;i<corr.length-1;i++){
          if(corr[i]>=.72&&corr[i]>=best*.9&&corr[i]>=corr[i-1]&&corr[i]>=corr[i+1]){
            pitch=Math.round(sampleRate/(lo+i));break;
          }
        }
      }
    }
  }
  return {rms,dbfs,level,peak,clipping:peak>=.98,pitch};
}
// Consecutive measured fundamental frequencies: percent relative change. It
// is coarse pitch variation, NOT cycle-to-cycle physiological voice jitter.
export function pitchVariation(previous,current) {
  if(!Number.isFinite(previous)||previous<=0||!Number.isFinite(current)||current<=0)return null;
  return Math.round(Math.abs(current-previous)/previous*1000)/10;
}
