// Native owned-child fixture: no network or shell, never targets unrelated PIDs.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const cfg=JSON.parse(process.argv[2]);
const {root,mode}=cfg;
if(!path.isAbsolute(root) || !fs.existsSync(path.join(root,'.native-owner'))) throw new Error('unowned native fixture root');
if(mode==='descendant') {
  fs.writeFileSync(path.join(root,'descendant.started'),JSON.stringify({pid:process.pid}));
  const deadline=Date.now()+25_000;
  const timer=setInterval(()=>{
    if(fs.existsSync(path.join(root,'release'))) {clearInterval(timer);process.exit(0);}
    if(Date.now()>=deadline) {fs.writeFileSync(path.join(root,'descendant.fuse'),'independent fuse');process.exit(0);}
  },10);
} else {
  fs.writeFileSync(path.join(root,'leader.started'),JSON.stringify({pid:process.pid}));
  const args=[...(/^bun(?:\.exe)?$/i.test(path.basename(process.execPath))?['--no-env-file']:[]),fileURLToPath(import.meta.url),JSON.stringify({root,mode:'descendant'})];
  const child=spawn(process.execPath,args,{cwd:root,env:{SystemRoot:'C:\\Windows',TMP:root,TEMP:root},shell:false,stdio:'ignore'});
  child.once('error',()=>process.exit(71)); child.unref();
  const deadline=Date.now()+25_000;
  const timer=setInterval(()=>{
    if(mode!=='hold-leader' && fs.existsSync(path.join(root,'descendant.started'))) {
      fs.writeFileSync(path.join(root,'leader.exiting'),mode);clearInterval(timer);process.exit(mode==='nonzero-leader'?7:0);
    }
    if(fs.existsSync(path.join(root,'release')) || Date.now()>=deadline) {clearInterval(timer);process.exit(0);}
  },10);
}
