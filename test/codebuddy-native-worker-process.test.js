"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),path=require("node:path"),os=require("node:os"),fs=require("node:fs");
const {spawnSync}=require("node:child_process");
test("two real hook processes contend for one exact worker and one mutation",t=>{
 const out=fs.mkdtempSync(path.join(os.tmpdir(),"clawd-native-process-"));
 t.after(()=>fs.rmSync(out,{recursive:true,force:true}));
 const repo=path.resolve(__dirname,".."),probe=path.join(__dirname,"helpers/codebuddy-native-claims-process-probe.js");
 const result=spawnSync(process.execPath,[probe,"main",repo,out],{encoding:"utf8",timeout:25000,windowsHide:true});
 assert.equal(result.status,0,result.stderr||result.error?.message);
 const report=JSON.parse(fs.readFileSync(path.join(out,"report.json"),"utf8"));
 assert.equal(report.completed,true);assert.equal(new Set(report.independentHookPids).size,2);
 assert.equal(report.workerActivations,1);assert.equal(report.mutations,1);assert.equal(report.ackConsumed,true);
 assert.equal(report.ownerFilesAfter+report.readyFilesAfter+report.transitionFilesAfter,0);
 for(const fact of Object.values(report.liveStartIdentities)){assert.equal(fact.status,"alive");assert.ok(fact.birth);}
});
test("a failed real-process check releases only its owned children and redacts claim records",t=>{
 const out=fs.mkdtempSync(path.join(os.tmpdir(),"clawd-native-process-failure-"));
 t.after(()=>fs.rmSync(out,{recursive:true,force:true}));
 const repo=path.resolve(__dirname,".."),probe=path.join(__dirname,"helpers/codebuddy-native-claims-process-probe.js");
 const result=spawnSync(process.execPath,[probe,"main",repo,out,"--fail-after-reserve"],{encoding:"utf8",timeout:25000,windowsHide:true});
 assert.equal(result.status,1,result.stderr||result.error?.message);
 assert.match(result.stderr,/Intentional owned-children cleanup failure case/);
 assert.doesNotMatch(result.stderr,/(?:"token"|"claim"|"runtimeOwner")\s*:/);
 const cleanup=JSON.parse(fs.readFileSync(path.join(out,"cleanup.json"),"utf8"));
 assert.deepEqual(cleanup,{childrenExited:true,runtimeRemoved:true,ownerFiles:0,readyFiles:0});
});
