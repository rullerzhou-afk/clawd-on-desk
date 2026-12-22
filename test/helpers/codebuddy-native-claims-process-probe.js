"use strict";
const fs=require("node:fs"),path=require("node:path"),http=require("node:http"),assert=require("node:assert/strict");
const {fork}=require("node:child_process");
const {once}=require("node:events");
const [role,repo,out]=process.argv.slice(2);
const helper=path.join(repo,"hooks/codebuddy-native-worker-claims.js");
const cfg=require(path.join(repo,"hooks/server-config"));
const runtime=path.join(out,".clawd","runtime.json");
const managers=require(helper);
const manager=()=>managers.createNativeWorkerClaims({runtimeConfigPath:runtime,readRuntimeIdentity:()=>cfg.readRuntimeIdentity({runtimeConfigPath:runtime})});
const barrierDeadline=setTimeout(()=>{console.error("Real child barrier timeout");process.exit(2);},18000);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function child(){
 const claims=manager();let activeClaim,worker,closing=false;
 const release=async()=>{
  if(closing)return;closing=true;
  if(worker && worker.exitCode===null && worker.signalCode===null){
   const ended=once(worker,"exit");
   if(worker.connected)worker.send({type:"release"});
   await ended;
  }
  if(activeClaim)claims.releaseReserved(activeClaim);
  clearTimeout(barrierDeadline);
  if(process.connected){process.send({type:"finished",pid:process.pid});process.disconnect();}
 };
 process.on("disconnect",()=>release().catch(()=>{}));
 process.send({type:"ready",pid:process.pid});
 process.on("message",async msg=>{
  try{
   if(msg.type==="go"){
    activeClaim=claims.reserve(msg.payload);
    process.send({type:"reserved",pid:process.pid,won:!!activeClaim,claim:activeClaim});
    if(!activeClaim)return;
    worker=fork(__filename,["worker",repo,out],{stdio:["ignore","ignore","inherit","ipc"]});
    worker.on("message",async value=>{
     if(value.type!=="activated")return;
     let ack=null;for(let i=0;i<70 && !ack;i++){ack=claims.acknowledgement(activeClaim,worker.pid);if(!ack)await sleep(25);}
     process.send({type:"activation",pid:process.pid,workerPid:worker.pid,activated:value.ok,ack:!!ack,birth:ack?.birth});
    });
    worker.send({type:"activate",claim:activeClaim});
   }else if(msg.type==="release"){
    await release();
   }
  }catch(e){process.send({type:"error",message:e.message,stack:e.stack});process.exit(1);}
 });
}
async function worker(){
 const claims=manager();let claim;
 process.on("disconnect",()=>{if(claim)claims.releaseWorker(claim);clearTimeout(barrierDeadline);});
 process.on("exit",()=>{if(claim)claims.releaseWorker(claim);});
 process.on("message",msg=>{
  if(msg.type==="activate"){
   claim=msg.claim;const ok=claims.activate(claim);
   if(ok)fs.appendFileSync(path.join(out,"mutation.jsonl"),JSON.stringify({pid:process.pid,key:claim.key,hookPid:claim.hookPid})+"\n");
   process.send({type:"activated",pid:process.pid,ok});
  }else if(msg.type==="release"){
   const released=claim && claims.releaseWorker(claim);
   clearTimeout(barrierDeadline);process.send({type:"released",pid:process.pid,released});process.disconnect();
  }
 });
}
async function main(){
 fs.mkdirSync(path.dirname(runtime),{recursive:true,mode:0o700});
 if(fs.existsSync(path.join(out,"report.json")))throw new Error("Use a fresh child-primitive output directory");
 const server=http.createServer((req,res)=>{res.end("private-runtime");});server.listen(0,"127.0.0.1");await once(server,"listening");
 assert.equal(cfg.writeRuntimeConfig(server.address().port,{runtimeConfigPath:runtime,ownerPid:process.pid}),true);
 const payload={client:"CodeBuddyIDE",session_id:require("node:crypto").randomUUID(),generation_id:"a".repeat(32),transcript_path:null};
 payload.transcript_path=path.join(out,payload.session_id+".jsonl");
 const children=[fork(__filename,["hook",repo,out],{stdio:["ignore","ignore","inherit","ipc"]}),fork(__filename,["hook",repo,out],{stdio:["ignore","ignore","inherit","ipc"]})];
 const events=[];
 for(const c of children)c.on("message",value=>events.push(value));
 const until=Date.now()+14000;
 const safeEvents=()=>events.map(({type,pid,workerPid,won,activated,ack,message})=>({type,pid,workerPid,won,activated,ack,message}));
 const waitFor=async predicate=>{while(!predicate()){if(Date.now()>until)throw new Error("Real process barrier did not settle: "+JSON.stringify(safeEvents()));await sleep(20);}};
 try{
  await waitFor(()=>events.filter(e=>e.type==="ready").length===2);
  const releaseAt=Date.now();for(const c of children)c.send({type:"go",payload});
  await waitFor(()=>events.filter(e=>e.type==="reserved").length===2 && events.some(e=>e.type==="activation"));
  const reserved=events.filter(e=>e.type==="reserved"),activated=events.filter(e=>e.type==="activation");
  assert.equal(reserved.filter(e=>e.won).length,1);assert.equal(activated.length,1);assert.equal(activated[0].activated,true);assert.equal(activated[0].ack,true);
  const winner=reserved.find(e=>e.won),owner=JSON.parse(fs.readFileSync(path.join(winner.claim.dir,"owner.json")));
  assert.equal(owner.stage,"worker");assert.equal(owner.pid,activated[0].workerPid);
  assert.equal(manager().reserve(payload),null,"A live duplicate may not reserve this exact key");
  const facts=managers.processIdentities([process.pid,...children.map(c=>c.pid),owner.pid]);
  for(const fact of Object.values(facts))assert.equal(fact.status,"alive");
  const mutations=fs.readFileSync(path.join(out,"mutation.jsonl"),"utf8").trim().split("\n").map(line=>JSON.parse(line));assert.equal(mutations.length,1);
  if(process.argv.includes("--fail-after-reserve"))throw new Error("Intentional owned-children cleanup failure case");
  const exits=children.map(c=>once(c,"exit"));for(const c of children)c.send({type:"release"});await Promise.all(exits);
  assert.equal(fs.existsSync(winner.claim.dir),false);
  const ns=path.dirname(winner.claim.dir);assert.equal(fs.readdirSync(ns).some(n=>n.startsWith(".ready-")),false);
  const report={completed:true,independentHookPids:children.map(c=>c.pid),ownerPid:process.pid,workerPid:owner.pid,liveStartIdentities:facts,
   barrierReleaseAt:releaseAt,reservationResults:reserved.map(r=>({pid:r.pid,won:r.won})),workerActivations:activated.length,ackConsumed:true,
   mutations:mutations.length,ownerFilesAfter:0,readyFilesAfter:0,transitionFilesAfter:0,helperSha256:require("node:crypto").createHash("sha256").update(fs.readFileSync(helper)).digest("hex")};
  fs.writeFileSync(path.join(out,"report.json"),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
 }finally{
  clearTimeout(barrierDeadline);
  // Release only these two exact ChildProcess objects and wait for their own
  // worker release. On a broken IPC channel their independent 18s deadline is
  // still bounded; no process-name or ancestor-tree termination is performed.
  const pending=children.filter(c=>c.exitCode===null && c.signalCode===null);
  const exits=pending.map(c=>once(c,"exit"));
  for(const c of pending)if(c.connected){try{c.send({type:"release"});}catch{}}
  await Promise.allSettled(exits);
  cfg.clearRuntimeConfig(runtime,{ownerPid:process.pid});server.closeAllConnections();server.close();
  const claimRoot=path.join(path.dirname(runtime),"codebuddy-native-workers");
  const names=[];const walk=dir=>{if(!fs.existsSync(dir))return;for(const item of fs.readdirSync(dir,{withFileTypes:true})){if(item.isDirectory())walk(path.join(dir,item.name));else names.push(item.name);}};walk(claimRoot);
  fs.writeFileSync(path.join(out,"cleanup.json"),JSON.stringify({childrenExited:children.every(c=>c.exitCode!==null || c.signalCode!==null),
    runtimeRemoved:!fs.existsSync(runtime),ownerFiles:names.filter(name=>name==="owner.json").length,readyFiles:names.filter(name=>name.startsWith(".ready-")).length}));
 }
}
(role==="hook"?child():role==="worker"?worker():main()).catch(e=>{console.error(e.stack);process.exitCode=1;});
