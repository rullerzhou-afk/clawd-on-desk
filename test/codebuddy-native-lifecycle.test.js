"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),path=require("node:path"),os=require("node:os");
const {isDuplicateCodebuddyIdeStart,mergeCodebuddyGenerationHistory,isStaleCodebuddyTerminalEvent}=require("../src/codebuddy-native-lifecycle");
const {assessSessionAutomationIdentity}=require("../src/session-automation-identity");
const sid="bba083e3-9593-4585-a0f5-3c9ae96a941e",turn="a".repeat(32),transcript=path.join(os.tmpdir(),sid+".jsonl");
function facts(){
 const incoming={agentId:"codebuddy",rawSessionId:sid,hookSource:"codebuddy-hook",profileId:"local",codebuddyClient:"CodeBuddyIDE",
  codebuddyGenerationId:turn,transcriptPath:transcript,agentPid:process.pid,sourcePid:process.ppid};
 const identity=assessSessionAutomationIdentity({...incoming,channel:"state"});
 return {incoming,session:{...incoming,sessionAutomationIdentity:identity}};
}
test("only a fully observed live IDE identity is a duplicate Start",()=>{
 const {session,incoming}=facts(),options={isProcessAlive:pid=>pid===process.pid};
 assert.equal(isDuplicateCodebuddyIdeStart(session,"SessionStart",incoming,options),true);
 for(const patch of [{agentId:"codex"},{rawSessionId:"unknown"},{codebuddyClient:"CLI"},{profileId:"remote"},
  {agentPid:null},{agentPid:process.pid+1},{sourcePid:process.ppid+1},{transcriptPath:null},{transcriptPath:path.join(os.tmpdir(),"other.jsonl")},
  {codebuddyGenerationId:"b".repeat(32)},{headless:true},{host:"remote"},{subagentId:"child"},{sessionAutomationIdentity:{eligible:false}}]){
  assert.equal(isDuplicateCodebuddyIdeStart(session,"SessionStart",{...incoming,...patch},options),false,JSON.stringify(patch));
 }
 assert.equal(isDuplicateCodebuddyIdeStart(session,"SessionEnd",incoming,options),false);
 assert.equal(isDuplicateCodebuddyIdeStart(session,"SessionStart",incoming,{...options,identityChanged:true}),false);
 assert.equal(isDuplicateCodebuddyIdeStart(session,"SessionStart",incoming,{isProcessAlive:()=>false}),false);
 assert.equal(isDuplicateCodebuddyIdeStart({...session,sessionAutomationIdentity:{eligible:false}},"SessionStart",incoming,options),false);
});
test("IDE Start history follows the same live identity and resets on an identity rebuild",()=>{
 const {session}=facts(),old="b".repeat(32),next="c".repeat(32);
 session.codebuddyRetiredGenerationIds=[old];
 assert.deepEqual(mergeCodebuddyGenerationHistory(session,"SessionStart",turn).codebuddyRetiredGenerationIds,[old]);
 const merged=mergeCodebuddyGenerationHistory(session,"SessionStart",next);
 assert.deepEqual(merged.codebuddyRetiredGenerationIds,[old,turn]);
 assert.equal(isStaleCodebuddyTerminalEvent({...session,...merged},"SessionStart",turn),true);
 assert.deepEqual(mergeCodebuddyGenerationHistory(session,"SessionStart",next,{resetIdentity:true}).codebuddyRetiredGenerationIds,[]);
});
