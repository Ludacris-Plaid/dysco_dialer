import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
let count=0;
function scan(dir){
 for(const e of readdirSync(dir,{withFileTypes:true})){
   const path=join(dir,e.name);
   if(e.isDirectory())scan(path);
   else if(/\.(mjs|js)$/.test(path)){
     const result=spawnSync(process.execPath,['--check',path],{stdio:'inherit'});
     if(result.status!==0)process.exit(result.status||1);
     count++;
   }
 }
}
for(const dir of ['src','public','tests','scripts'])scan(dir);
console.log('JavaScript syntax passed:',count,'files');
