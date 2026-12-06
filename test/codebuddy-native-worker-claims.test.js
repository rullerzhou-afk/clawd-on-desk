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
