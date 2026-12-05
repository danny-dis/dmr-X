// Owned fixture only: no shell, git, package manager, network, or descendants.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const cfg = JSON.parse(process.argv[2]);
const { root, dir, verb, args, index, hold, failVerb, guardMs } = cfg;
const relative = path.relative(root, dir);
if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('unowned target');
if (!fs.existsSync(path.join(root, '.cold-start-owner'))) throw new Error('missing owner');
if (cfg.leaseOwner) {
  const lease=path.join(path.dirname(dir),'.g0dm0d3-preparation.lock');
  fs.mkdirSync(lease);
  fs.writeFileSync(path.join(lease,'.dmrx-preparation-owner'),'separate-owned-process');
  fs.writeFileSync(path.join(root,'cooperator.started'),'owned');
  const deadline=Date.now()+guardMs;
  const timer=setInterval(()=>{
    if(fs.existsSync(path.join(root,'cooperator.release')) || Date.now()>=deadline) {
      clearInterval(timer);
      if(fs.readFileSync(path.join(lease,'.dmrx-preparation-owner'),'utf8')!=='separate-owned-process') throw new Error('separate owner replaced');
      fs.rmSync(lease,{recursive:true,force:false});process.exit(0);
    }
  },5);
} else if(cfg.supervisor) { await superviseOwnedFixture(); }
else if (cfg.cleanupPid !== undefined) {
  if (!Number.isInteger(cfg.cleanupPid) || cfg.cleanupPid <= 0) throw new Error('unowned cleanup PID');
  try { process.kill(cfg.cleanupPid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
  // Real cleanup process stays alive briefly after primary termination. Assertions
  // require the helper to await this close too; this is NOT Windows tree coverage.
  setTimeout(() => process.exit(0), 25);
} else {
const event = path.join(root, `command-${index}`);
fs.writeFileSync(`${event}.started`, JSON.stringify({ pid: process.pid, verb, args }));
if (verb === 'init') fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
function finish(reason) {
  if (verb === 'checkout') fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"owned-fake-checkout","private":true}\n');
  fs.writeFileSync(`${event}.done`, reason);
  if (hold) fs.writeFileSync(path.join(root, 'hold.done'), reason);
  process.exit(failVerb === verb ? 7 : 0);
}
if (!hold) finish('immediate');
fs.writeFileSync(path.join(root, 'hold.started'), JSON.stringify({ pid: process.pid, verb }));
const deadline = Date.now() + guardMs;
const poll = setInterval(() => {
  if (fs.existsSync(path.join(root, 'release'))) { clearInterval(poll); finish('released'); }
  // Exit successfully so RED is an assertion about ordering, not a fixture crash.
  if (Date.now() >= deadline) { clearInterval(poll); finish('fixture-watchdog'); }
}, 5);
}

// Test-only transport model. It exercises the production Windows protocol owner,
// NOT native Job Objects. Native owned-descendant acceptance is a separate file.
async function superviseOwnedFixture() {
  const { spawn } = await import('node:child_process');
  const { createInterface } = await import('node:readline');
  const lines = createInterface({ input: process.stdin });
  let launched = false, child, cancelled = false, done = false;
  const decode = (line) => {
    const out = []; let word = '', quoted = false, active = false;
    for (let i=0; i<line.length; i++) {
      if (line[i] === '\\') {
        let count=0; while (line[i] === '\\') { count++; i++; }
        if (line[i] === '"') { word += '\\'.repeat(Math.floor(count/2)); if (count%2) word += '"'; else quoted=!quoted; }
        else { word += '\\'.repeat(count); i--; }
        active=true;
      } else if (line[i] === '"') { quoted=!quoted; active=true; }
      else if (/\s/.test(line[i]) && !quoted) { if(active) {out.push(word); word=''; active=false;} }
      else { word+=line[i]; active=true; }
    }
    if(quoted) throw new Error('malformed owned launch quoting');
    if(active) out.push(word); return out;
  };
  const stop = () => {
    if (cancelled || done) return; cancelled=true;
    if(child) { process.send?.({type:'cancel',pid:child.pid}); child.kill('SIGKILL'); }
  };
  lines.on('line', (line) => {
    if (launched) { stop(); return; }
    launched=true;
    const launch=JSON.parse(line), argv=decode(launch.line), app=argv.shift();
    if(app!==launch.app || !path.isAbsolute(app)) throw new Error('unowned launch app');
    const env=Object.fromEntries(launch.environment.split('\0').filter(Boolean).map((item) => { const at=item.indexOf('='); return [item.slice(0,at),item.slice(at+1)]; }));
    const git=/^git(?:\.exe)?$/i.test(path.basename(app));
    const verb=git?argv[0]:argv[0]==='install'?'install':'';
    if(!['init','remote','fetch','checkout','install'].includes(verb)) throw new Error('unowned launch verb');
    if(verb==='init' && argv[1]!==dir || verb!=='init' && launch.cwd!==dir) throw new Error('unowned launch cwd');
    process.send?.({type:'launch',app,args:argv,cwd:launch.cwd,env,verb});
    if(cfg.protocolFailure==='spawn') { process.stdout.write('UNSAFE\n'); process.exitCode=70; lines.close(); process.stdin.destroy(); return; }
    const config={root,dir,verb,args:argv,index:cfg.index,hold:verb===cfg.holdVerb,failVerb:cfg.failVerb,guardMs:cfg.guardMs,delayMs:cfg.delayMs};
    child=spawn(process.execPath,[...(/^bun(?:\.exe)?$/i.test(path.basename(process.execPath))?['--no-env-file']:[]),fileURLToPath(import.meta.url),JSON.stringify(config)],{cwd:root,env:{SystemRoot:process.env.SystemRoot},shell:false,stdio:'ignore'});
    process.stdout.write('OWNED:'+child.pid+'\n');
    child.once('error',()=>{process.stdout.write('UNSAFE\n');process.exitCode=70;lines.close();process.stdin.destroy();});
    child.once('close',(code)=>{
      done=true;
      setTimeout(()=>{
        if(cfg.protocolFailure==='missing-receipt') process.stdout.write('UNSAFE\n');
        else process.stdout.write('QUIESCENT:'+(code??1)+'\n');
        process.exitCode=cfg.protocolFailure?70:0;
        lines.close();process.stdin.destroy();process.disconnect?.();
      },cancelled?25:0);
    });
    if(cancelled) child.kill('SIGKILL');
  });
  lines.on('close',()=>{if(!done)stop();});
  // Child-local fuse remains independent of the parent event loop.
  setTimeout(()=>{if(!done)stop();},Math.max(2000,cfg.guardMs+1000)).unref();
  process.stdout.write('READY\n');
}
