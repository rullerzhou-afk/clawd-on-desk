"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), Module = require("node:module");
const { createNativeWorkerClaims, processIdentities }=require("../hooks/codebuddy-native-worker-claims");
const payload={client:"CodeBuddyIDE",session_id:"bba083e3-9593-4585-a0f5-3c9ae96a941e",generation_id:"a".repeat(32),transcript_path:"/private/bba083e3-9593-4585-a0f5-3c9ae96a941e.jsonl"};
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"clawd-native-claims-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 let runtime={ok:true,ownerPid:10,port:49200,windowsProcessChain:{instanceGeneration:"runtime-A"}};
 const births=new Map([[10,"owner-A"],[20,"hook-A"],[21,"hook-B"],[30,"worker-A"],[31,"worker-B"]]);
 const manager=(pid,extra={})=>createNativeWorkerClaims({pid,runtimeConfigPath:path.join(dir,"runtime.json"),readRuntimeIdentity:()=>runtime,
  processIdentities:ids=>Object.fromEntries(ids.map(id=>[id,births.has(id)?{status:"alive",birth:births.get(id)}:{status:"dead"}])),...extra});
 return {dir,births,manager,setRuntime:value=>{runtime={...runtime,...value};}};
}
test("two legitimate hooks reserve one exact turn and only its worker may release",t=>{
 const f=fixture(t),hook=f.manager(20),other=f.manager(21),worker=f.manager(30),foreign=f.manager(31);
 const claim=hook.reserve(payload);assert.ok(claim);assert.equal(other.reserve(payload),null);
 assert.equal(worker.activate(claim),true);assert.equal(foreign.activate(claim),false);
 assert.equal(hook.releaseReserved(claim),false);assert.equal(foreign.releaseWorker(claim),false);
 assert.equal(worker.validate(claim).pid,30);
 assert.equal(worker.releaseWorker(claim),true);assert.equal(fs.existsSync(claim.dir),false);
});
test("a rapid completed worker still acknowledges activation to its exact parent",t=>{
 const f=fixture(t),hook=f.manager(20),worker=f.manager(30),claim=hook.reserve(payload);
 assert.equal(worker.activate(claim),true);assert.equal(worker.releaseWorker(claim),true);
 assert.equal(hook.acknowledgement(claim,31),null);assert.equal(hook.acknowledgement(claim,30).pid,30);
 assert.equal(hook.acknowledgement(claim,30),null);
});
test("dead, corrupt and half-published reservations are never stolen",t=>{
 const f=fixture(t),hook=f.manager(20),other=f.manager(21),claim=hook.reserve(payload);
 f.births.delete(20);assert.equal(other.reserve(payload),null);
 fs.writeFileSync(path.join(claim.dir,"owner.json"),JSON.stringify({...claim,token:"../foreign"}));
 assert.equal(other.reserve(payload),null);assert.equal(other.activate(claim),false);
 fs.unlinkSync(path.join(claim.dir,"owner.json"));assert.equal(other.reserve(payload),null);
 assert.ok(other.reserve({...payload,generation_id:"b".repeat(32)}));
});
test("PID reuse and runtime port/generation changes invalidate old workers",t=>{
 const f=fixture(t),hook=f.manager(20),worker=f.manager(30),claim=hook.reserve(payload);
 assert.equal(worker.activate(claim),true);assert.equal(worker.runtimeAlive(claim),true);
 f.setRuntime({port:49201});assert.equal(worker.runtimeAlive(claim),false);
 f.setRuntime({port:49200,windowsProcessChain:{instanceGeneration:"runtime-B"}});assert.equal(worker.runtimeAlive(claim),false);
 f.setRuntime({windowsProcessChain:{instanceGeneration:"runtime-A"}});f.births.set(10,"owner-new");assert.equal(worker.runtimeAlive(claim),false);
 assert.ok(f.manager(21).reserve(payload),"reused PID owner has a new namespace");
});
test("failed activation cannot remove another active worker or a guarded transition",t=>{
 const f=fixture(t),hook=f.manager(20),worker=f.manager(30),claim=hook.reserve(payload);
 fs.mkdirSync(path.join(claim.dir,".transition"));assert.equal(worker.activate(claim),false);assert.equal(hook.releaseReserved(claim),false);
 fs.rmdirSync(path.join(claim.dir,".transition"));assert.equal(worker.activate(claim),true);
 const corrupted={...claim,stage:"worker",pid:31,birth:"worker-B",hookBirth:"wrong"};
 assert.equal(f.manager(31).releaseWorker(corrupted),false);assert.equal(worker.validate(claim).pid,30);
});
test("reserved ownership and birth must stay live throughout handoff",t=>{
 const f=fixture(t),hook=f.manager(20),worker=f.manager(30),claim=hook.reserve(payload);
 f.births.set(20,"reused-hook");assert.equal(worker.activate(claim),false);assert.equal(f.manager(20).releaseReserved(claim),false);
 assert.equal(fs.existsSync(path.join(claim.dir,"owner.json")),true);
});
test("authoritative handoff pins the runtime tuple and all observed births in one reservation batch",t=>{
 const f=fixture(t);f.setRuntime({windowsProcessChain:{version:1,instanceGeneration:"runtime-A",agents:{codebuddy:"b1a-authoritative"}}});
 const observed={10:"639321734567890010",20:"639321734567890020",30:"639321734567890030",31:"639321734567890031"};
 for(const [id,birth] of Object.entries(observed))f.births.set(Number(id),birth);
 const authority={runtime:{ownerPid:10,port:49200,instanceGeneration:"runtime-A"},hook:{pid:20,birth:observed[20]},
  agent:{pid:30,birth:observed[30]},source:{pid:31,birth:observed[31]}};
 const batches=[];const hook=f.manager(20,{processIdentities:ids=>{batches.push(ids);return Object.fromEntries(ids.map(id=>
  [id,f.births.has(id)?{status:"alive",birth:f.births.get(id)}:{status:"dead"}]));}});
 for(const patch of [{ownerPid:11},{port:49201},{instanceGeneration:"runtime-B"}]){
  assert.equal(hook.reserve(payload,{...authority,runtime:{...authority.runtime,...patch}}),null);
 }
 assert.equal(hook.reserve(payload,null),null,"a malformed authority cannot fall back to the legacy unpinned path");
 for(const name of ["hook","agent","source"]){
  assert.equal(hook.reserve(payload,{...authority,[name]:{...authority[name],birth:"639321734567899999"}}),null);
 }
 const claim=hook.reserve(payload,authority);assert.ok(claim);assert.deepEqual(batches.at(-1),[20,10,30,31]);
 assert.equal(hook.reserve(payload,authority),null,"Start/prompt duplicates still contend for one exact worker");
 f.births.set(21,"639321734567890021");
 assert.equal(f.manager(21).reserve(payload,{...authority,hook:{pid:21,birth:f.births.get(21)}}),null,
  "another real hook authority still competes for the same runtime and exact turn");
 assert.equal(hook.releaseReserved(claim),true);
 f.setRuntime({port:49201});assert.equal(hook.reserve(payload,authority),null,"a runtime change after header validation cannot mint a new namespace");
});
test("authoritative claims refuse live PID reuse during activation and the worker liveness guard",t=>{
 const f=fixture(t);f.setRuntime({windowsProcessChain:{version:1,instanceGeneration:"runtime-A",agents:{codebuddy:"b1a-authoritative"}}});
 const ticks={10:"639321734567890010",20:"639321734567890020",21:"639321734567890021",30:"639321734567890030",31:"639321734567890031"};
 for(const [id,birth] of Object.entries(ticks))f.births.set(Number(id),birth);
 const authority={runtime:{ownerPid:10,port:49200,instanceGeneration:"runtime-A"},hook:{pid:20,birth:ticks[20]},
  agent:{pid:30,birth:ticks[30]},source:{pid:31,birth:ticks[31]}};
 const hook=f.manager(20),worker=f.manager(21),claim=hook.reserve(payload,authority);assert.ok(claim);
 assert.equal(f.manager(20).reserve({...payload,generation_id:"b".repeat(32)},
  {...authority,agent:{pid:30,birth:undefined}}),null,"missing birth is not legacy fallback");
 f.births.delete(30);assert.equal(worker.activate(claim),false,"unknown or dead agent birth cannot activate");
 f.births.set(30,ticks[30]);
 f.births.set(30,"639321734567899999");assert.equal(worker.activate(claim),false,"alive but newly born agent is not the original handoff");
 f.births.set(30,ticks[30]);assert.equal(worker.activate(claim),true);assert.equal(worker.runtimeAlive(claim),true);
 f.births.set(31,"639321734567899998");assert.equal(worker.runtimeAlive(claim),false);
 f.births.set(31,ticks[31]);f.setRuntime({windowsProcessChain:{version:1,instanceGeneration:"runtime-B",agents:{codebuddy:"b1a-authoritative"}}});
 assert.equal(worker.runtimeAlive(claim),false);assert.equal(worker.releaseWorker(claim),true);
});
test("actual Windows ticks are accepted while control-character birth records are rejected",t=>{
 const f=fixture(t);f.births.set(20,"639321734567890000");f.births.set(10,"639321734567891001");f.births.set(30,"639321734567892002");
 const hook=f.manager(20),worker=f.manager(30),claim=hook.reserve(payload);assert.equal(worker.activate(claim),true);
 const value=worker.validate(claim);fs.writeFileSync(path.join(claim.dir,"owner.json"),JSON.stringify({...value,birth:"bad\nidentity"}));
 assert.equal(worker.validate(claim),null);
});
test("ready publication failure removes only the failing worker's active owner",t=>{
 const f=fixture(t),hook=f.manager(20),claim=hook.reserve(payload);
 const fsApi=Object.create(fs);fsApi.writeFileSync=(file,...args)=>{if(path.basename(file).startsWith(".ready-"))throw new Error("EACCES");return fs.writeFileSync(file,...args);};
 const worker=f.manager(30,{fs:fsApi});assert.equal(worker.activate(claim),false);
 assert.equal(fs.existsSync(path.join(claim.dir,"owner.json")),false);assert.equal(fs.existsSync(claim.dir),false);
});
test("symlink claim roots are refused without editing the linked target",t=>{
 const f=fixture(t),target=path.join(f.dir,"foreign");fs.mkdirSync(target,{mode:0o700});
 fs.symlinkSync(target,path.join(f.dir,"codebuddy-native-workers"),process.platform==="win32"?"junction":"dir");
 assert.equal(f.manager(20).reserve(payload),null);assert.deepEqual(fs.readdirSync(target),[]);
});

test("native claim process identities accept this real OS process birth",t=>{
 const facts=processIdentities([process.pid]);
 assert.equal(facts[process.pid].status,"alive");
 const f=fixture(t),birth=facts[process.pid].birth;
 f.births.set(10,birth);f.births.set(20,birth);f.births.set(30,birth);
 const hook=f.manager(20),worker=f.manager(30),claim=hook.reserve(payload);
 assert.ok(claim);assert.equal(worker.activate(claim),true);
 assert.equal(hook.acknowledgement(claim,30).birth,birth);
 assert.equal(worker.releaseWorker(claim),true);
});

test("POSIX lstart text and Windows ticks reject controls without excluding letters",t=>{
 const f=fixture(t);
 for(const [index,birth] of ["Mon Dec  7 01:30:54 2026","639321734567890000"].entries()){
  f.births.set(10,birth);f.births.set(20,birth);f.births.set(30,birth);
  const hook=f.manager(20),worker=f.manager(30),claim=hook.reserve({...payload,generation_id:String(index+1).repeat(32)});
  assert.ok(claim);assert.equal(worker.activate(claim),true);assert.ok(worker.validate(claim));
  for(const control of ["\0","\n","\t","\x1f","\x7f"]){
   const record=worker.validate(claim);
   fs.writeFileSync(path.join(claim.dir,"owner.json"),JSON.stringify({...record,birth:birth+control}));
   assert.equal(worker.validate(claim),null);
   fs.writeFileSync(path.join(claim.dir,"owner.json"),JSON.stringify(record));
  }
  assert.ok(hook.acknowledgement(claim,30));assert.equal(worker.releaseWorker(claim),true);
 }
});

test("an unconsumed ready ACK blocks the same uncertain turn after the worker exits",t=>{
 const f=fixture(t),hook=f.manager(20),worker=f.manager(30),claim=hook.reserve(payload);
 assert.equal(worker.activate(claim),true);assert.equal(worker.releaseWorker(claim),true);
 f.births.delete(20);
 assert.equal(f.manager(21).reserve(payload),null,"no automatic reclaim of the orphan ACK");
 assert.ok(f.manager(21).reserve({...payload,generation_id:"b".repeat(32)}));
});

test("malformed exact-turn claim payloads cannot reserve any owner",t=>{
 const f=fixture(t),hook=f.manager(20);
 for(const patch of [{client:"CLI"},{session_id:"unknown"},{generation_id:"not-hex"},{transcript_path:"relative.jsonl"},
   {transcript_path:path.join(f.dir,"another.jsonl")},{generation_id:undefined}]){
  assert.equal(hook.reserve({...payload,...patch}),null);
 }
 assert.equal(fs.existsSync(path.join(f.dir,"codebuddy-native-workers")),false);
});

test("a standard runtime published into an existing 0755 home can reserve private claims without chmod",t=>{
 if(process.platform==="win32"){t.skip("POSIX mode contract; Windows uses profile ACLs");return;}
 const {writeRuntimeConfig,readRuntimeIdentity}=require("../hooks/server-config");
 const base=fs.mkdtempSync(path.join(os.tmpdir(),"clawd-native-upgrade-mode-"));t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
 for(const mode of [0o755,0o700]){
  const dir=path.join(base,mode.toString(8));fs.mkdirSync(dir,{mode});fs.chmodSync(dir,mode);
  const runtime=path.join(dir,"runtime.json"),existing=path.join(dir,"other-settings.json");fs.writeFileSync(existing,"preserve this unrelated file\n");
  assert.equal(writeRuntimeConfig(49200,{runtimeConfigPath:runtime,ownerPid:process.pid}),true);
  const bytes=fs.readFileSync(runtime),manager=createNativeWorkerClaims({runtimeConfigPath:runtime});
  assert.equal(readRuntimeIdentity({runtimeConfigPath:runtime}).ok,true);
  const claim=manager.reserve(payload);assert.ok(claim,"existing "+mode.toString(8)+" runtime directory must remain usable");
  assert.equal(fs.statSync(dir).mode&0o777,mode);
  for(const privateDir of [path.dirname(path.dirname(claim.dir)),path.dirname(claim.dir),claim.dir]){
   assert.equal(fs.statSync(privateDir).mode&0o777,0o700,"the worker claim layout remains private");
  }
  assert.equal(manager.releaseReserved(claim),true);
  assert.deepEqual(fs.readFileSync(runtime),bytes);
  assert.equal(fs.readFileSync(existing,"utf8"),"preserve this unrelated file\n");
  assert.equal(fs.statSync(dir).mode&0o777,mode);
 }
});

test("writable, foreign or unknown runtime parent ownership cannot reserve a claim",t=>{
 if(process.platform==="win32"){t.skip("POSIX mode contract; Windows uses profile ACLs");return;}
 for(const mode of [0o777,0o775]){
  const f=fixture(t);fs.chmodSync(f.dir,mode);const before=fs.readdirSync(f.dir);
  assert.equal(f.manager(20).reserve(payload),null);
  assert.deepEqual(fs.readdirSync(f.dir),before);
  assert.equal(fs.statSync(f.dir).mode&0o777,mode);
 }
 for(const parentFact of [{uid:process.getuid()+1},{uid:undefined},{mode:undefined}]){
  const f=fixture(t),fsApi=Object.create(fs);
  fsApi.lstatSync=file=>file===f.dir?Object.assign(fs.lstatSync(file),parentFact):fs.lstatSync(file);
  assert.equal(f.manager(20,{fs:fsApi}).reserve(payload),null);
  assert.equal(fs.existsSync(path.join(f.dir,"codebuddy-native-workers")),false);
 }
 const f=fixture(t),target=path.join(f.dir,"target"),alias=path.join(f.dir,"alias");fs.mkdirSync(target,{mode:0o755});fs.symlinkSync(target,alias);
 const manager=createNativeWorkerClaims({runtimeConfigPath:path.join(alias,"runtime.json"),readRuntimeIdentity:()=>({ok:true,ownerPid:10,port:49200}),
  processIdentities:ids=>Object.fromEntries(ids.map(id=>[id,{status:"alive",birth:"verified"}]))});
 assert.equal(manager.reserve(payload),null);
 assert.deepEqual(fs.readdirSync(target),[]);
});

test("runtimeGone treats an unknown identity as unknown while strict runtimeAlive rejects it",t=>{
 const f=fixture(t),hook=f.manager(20),claim=hook.reserve(payload),calls=[];
 const worker=f.manager(30,{processKill:()=>true,processIdentities:ids=>{
  calls.push(ids);return Object.fromEntries(ids.map(id=>[id,{status:"unknown"}]));
 }});
 assert.equal(worker.runtimeAlive(claim),false);
 calls.length=0;
 assert.equal(worker.runtimeGone(claim,{checkBirths:true}),false);
 assert.equal(calls.length,1);
 assert.deepEqual(calls[0],[10]);
});

test("runtimeGone reports a definitely missing process and treats EPERM as alive",t=>{
 const f=fixture(t),claim=f.manager(20).reserve(payload);
 const alive=f.manager(30,{processKill:()=>{const e=new Error("EPERM");e.code="EPERM";throw e;}});
 assert.equal(alive.runtimeGone(claim),false);
 const gone=f.manager(30,{processKill:(pid,signal)=>{
  assert.equal(pid,10);assert.equal(signal,0);
  const e=new Error("ESRCH");e.code="ESRCH";throw e;
 }});
 assert.equal(gone.runtimeGone(claim),true);
 assert.equal(gone.runtimeGone(null),true);
 assert.equal(gone.runtimeGone({...claim,token:"invalid"}),true);
});

test("runtimeGone checks authoritative agent and source processes for ESRCH",t=>{
 const f=fixture(t);
 f.setRuntime({windowsProcessChain:{version:1,instanceGeneration:"runtime-A",agents:{codebuddy:"b1a-authoritative"}}});
 const ticks={10:"639321734567890010",20:"639321734567890020",30:"639321734567890030",31:"639321734567890031"};
 for(const [id,birth] of Object.entries(ticks))f.births.set(Number(id),birth);
 const authority={runtime:{ownerPid:10,port:49200,instanceGeneration:"runtime-A"},hook:{pid:20,birth:ticks[20]},
  agent:{pid:30,birth:ticks[30]},source:{pid:31,birth:ticks[31]}};
 const claim=f.manager(20).reserve(payload,authority);assert.ok(claim);
 const alive=new Set([10,30,31]);
 const worker=f.manager(30,{processKill(pid){
  if(!alive.has(pid)){const e=new Error("ESRCH");e.code="ESRCH";throw e;}
 }});
 assert.equal(worker.runtimeGone(claim),false);
 for(const pid of [10,30,31]){
  alive.delete(pid);
  assert.equal(worker.runtimeGone(claim),true,`pid ${pid} missing`);
  alive.add(pid);
 }
});

test("runtimeGone reports readable runtime owner, port, generation and authority mismatches",t=>{
 const f=fixture(t),claim=f.manager(20).reserve(payload);
 const worker=f.manager(30,{processKill:()=>true,processIdentities:()=>{throw new Error("must not query identities");}});
 for(const patch of [
  {ownerPid:11,port:49200,windowsProcessChain:{instanceGeneration:"runtime-A"}},
  {ownerPid:10,port:49201,windowsProcessChain:{instanceGeneration:"runtime-A"}},
  {ownerPid:10,port:49200,windowsProcessChain:{instanceGeneration:"runtime-B"}},
 ]){
  f.setRuntime(patch);
  assert.equal(worker.runtimeGone(claim),true);
 }
 const g=fixture(t);
 g.setRuntime({windowsProcessChain:{version:1,instanceGeneration:"runtime-A",agents:{codebuddy:"b1a-authoritative"}}});
 const ticks={10:"639321734567890010",20:"639321734567890020",30:"639321734567890030",31:"639321734567890031"};
 for(const [id,birth] of Object.entries(ticks))g.births.set(Number(id),birth);
 const authority={runtime:{ownerPid:10,port:49200,instanceGeneration:"runtime-A"},hook:{pid:20,birth:ticks[20]},
  agent:{pid:30,birth:ticks[30]},source:{pid:31,birth:ticks[31]}};
 const authoritative=g.manager(20).reserve(payload,authority);assert.ok(authoritative);
 const observer=g.manager(30,{processKill:()=>true});
 assert.equal(observer.runtimeGone(authoritative),false);
 g.setRuntime({windowsProcessChain:{version:1,instanceGeneration:"runtime-A",agents:{codebuddy:"b1a-fallback"}}});
 assert.equal(observer.runtimeGone(authoritative),true);
});

test("runtimeGone does not treat an unreadable runtime file as gone but still checks processes",t=>{
 const f=fixture(t),claim=f.manager(20).reserve(payload);
 let kills=0;
 const worker=f.manager(30,{
  readRuntimeIdentity:()=>({ok:false,reason:"partial",port:null,ownerPid:null}),
  processKill(){kills+=1;},
 });
 assert.equal(worker.runtimeGone(claim),false);
 assert.ok(kills>=1);
 const throwing=f.manager(30,{
  readRuntimeIdentity:()=>{throw new Error("EACCES");},
  processKill(){const e=new Error("ESRCH");e.code="ESRCH";throw e;},
 });
 assert.equal(throwing.runtimeGone(claim),true);
});

test("runtimeGone skips identities until checkBirths and reports dead or changed births",t=>{
 const f=fixture(t),claim=f.manager(20).reserve(payload),calls=[];
 let outcome="same";
 const worker=f.manager(30,{
  processKill:()=>true,
  processIdentities:ids=>{
   calls.push(ids);
   return Object.fromEntries(ids.map(id=>[id,outcome==="same"?{status:"alive",birth:f.births.get(id)}
    :outcome==="new"?{status:"alive",birth:"owner-B"}:outcome==="dead"?{status:"dead"}:{status:"unknown"}]));
  },
 });
 assert.equal(worker.runtimeGone(claim),false);
 assert.equal(worker.runtimeGone(claim,{checkBirths:false}),false);
 assert.equal(calls.length,0,"normal checks must not spawn identity queries");
 outcome="same";assert.equal(worker.runtimeGone(claim,{checkBirths:true}),false);assert.equal(calls.length,1);
 outcome="new";assert.equal(worker.runtimeGone(claim,{checkBirths:true}),true);
 outcome="dead";assert.equal(worker.runtimeGone(claim,{checkBirths:true}),true);
 outcome="unknown";assert.equal(worker.runtimeGone(claim,{checkBirths:true}),false);
});

test("runtimeGone checkBirths catches a reused authoritative process",t=>{
 const f=fixture(t);
 f.setRuntime({windowsProcessChain:{version:1,instanceGeneration:"runtime-A",agents:{codebuddy:"b1a-authoritative"}}});
 const ticks={10:"639321734567890010",20:"639321734567890020",30:"639321734567890030",31:"639321734567890031"};
 for(const [id,birth] of Object.entries(ticks))f.births.set(Number(id),birth);
 const authority={runtime:{ownerPid:10,port:49200,instanceGeneration:"runtime-A"},hook:{pid:20,birth:ticks[20]},
  agent:{pid:30,birth:ticks[30]},source:{pid:31,birth:ticks[31]}};
 const claim=f.manager(20).reserve(payload,authority);assert.ok(claim);
 const worker=f.manager(30,{processKill:()=>true,processIdentities:ids=>Object.fromEntries(
  ids.map(id=>[id,f.births.has(id)?{status:"alive",birth:f.births.get(id)}:{status:"dead"}]))});
 assert.equal(worker.runtimeGone(claim,{checkBirths:true}),false);
 f.births.set(31,"639321734567890099");
 assert.equal(worker.runtimeGone(claim,{checkBirths:true}),true);
});

test("native worker guard checks runtimeGone every fifth second and asks for births every twelfth tick",()=>{
 const source=fs.readFileSync(path.join(__dirname,"..","hooks","codebuddy-native-worker.js"),"utf8");
 const start=source.indexOf("const guard = nativeClaim ? setInterval(() => {");
 assert.ok(start>=0,"missing native worker guard interval");
 const end=source.indexOf("}, 5000) : null;",start);
 assert.ok(end>start,"missing native worker guard interval");
 const guard=source.slice(start,end);
 assert.match(guard,/workerClaims\.runtimeGone\(nativeClaim, \{ checkBirths: guardTicks % 12 === 0 \}\)/);
 assert.match(guard,/guardTicks \+= 1;/);
 assert.doesNotMatch(source,/\bruntimeAlive\b/);
});
