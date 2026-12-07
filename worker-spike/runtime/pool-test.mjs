import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPool } from "./pool.mjs";
import { Journal } from "../src/journal.mjs";

const dir=await mkdtemp(join(tmpdir(),"persistent-pool-"));
try {
  const opened=[];
  const openNode=async ({id,task,sessionFile,onEvent})=>{
    opened.push(id);
    return {sessionFile:sessionFile??join(dir,`${id}.jsonl`),result:task,session:{
      sendCustomMessage:async()=>{},waitForIdle:async()=>{},dispose:async()=>{},messages:[]}};
  };
  const pool=createPool({stateDir:dir,cwd:dir,openNode});
  const first=pool.submit({key:"same",task:"persist me"});
  assert.deepEqual(pool.submit({key:"same",task:"persist me"}),first);
  assert.throws(()=>pool.submit({key:"same",task:"different task"}),/different task/);
  const distinct=pool.submit({key:"another",task:"persist me"});
  assert.notEqual(distinct.id,first.id);
  assert.notEqual(pool.get(distinct.id).task_id,pool.get(first.id).task_id);
  assert.throws(()=>pool.submit({task:"no key"}),/stable key/);
  await pool.start();
  for(let i=0;i<100&&pool.get(first.id).state!=="completed";i++) await new Promise(r=>setTimeout(r,10));
  assert.equal(pool.get(first.id).result,"persist me");
  assert.deepEqual(new Set(opened),new Set([first.id,distinct.id]));
  await assert.rejects(async()=>createPool({stateDir:dir,cwd:dir,openNode}),/Pool already owned/);
  await pool.close();
  const reopened=createPool({stateDir:dir,cwd:dir,openNode});
  assert.deepEqual(reopened.submit({key:"same",task:"persist me"}),{id:first.id,state:"completed"});
  assert.equal(reopened.get(first.id).session_file,join(dir,`${first.id}.jsonl`));
  await reopened.start(); assert.equal(opened.length,2); await reopened.close();
  const failing=createPool({stateDir:join(dir,"errors"),cwd:dir,openNode:async()=>{throw new Error("controlled open failure");}});
  const failed=failing.submit({key:"error-key",task:"fail"});await failing.start();
  for(let i=0;i<100&&failing.get(failed.id).state!=="failed";i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(failing.get(failed.id).state,"failed");assert.match(failing.get(failed.id).error,/controlled open failure/);
  await failing.close();
  const stateDir=join(dir,"propagation");
  const activations=[], deliveries=[];
  let race, sameTurnReplay, lateReplay, staleError, secondReceipt, initialOnEvent;
  const propagating=createPool({stateDir,cwd:dir,openNode:async({task,onEvent})=>{
    activations.push(task);
    if(task==="child")throw new Error("child failed deliberately");
    return {result:task==="parent" ? "parent recovered" : "second result",session:{sendCustomMessage:async(message)=>{
      if(task!=="parent") return;
      if(message.customType==="worker.task") {
        assert.throws(()=>onEvent("task_status",{includeCompleted:"true"}),/Invalid task_status input/);
        initialOnEvent=onEvent;
        const firstCall=()=>onEvent("delegate",{key:"stable-child-call",task:"child"});
        race=await Promise.allSettled([
          Promise.resolve().then(firstCall),
          Promise.resolve().then(()=>onEvent("delegate",{key:"competing-call",task:"orphan"})),
        ]);
        sameTurnReplay=firstCall();
      } else {
        deliveries.push(message.details);
        if(deliveries.length===1) {
          try { initialOnEvent("delegate",{key:"stale-call",task:"orphan"}); } catch(error) { staleError=error; }
          lateReplay=onEvent("delegate",{key:"stable-child-call",task:"child"});
          secondReceipt=onEvent("delegate",{key:"next-call",task:"second child"});
        }
      }
    },waitForIdle:async()=>{},dispose:async()=>{}}};
  }});
  const parent=propagating.submit({key:"parent-key",task:"parent"});await propagating.start();
  assert.equal(race[0].status,"fulfilled"); assert.equal(race[1].status,"rejected");
  assert.match(race[1].reason.message,/outstanding child/); assert.match(staleError?.message,/active parent turn/);
  const firstReceipt=race[0].value;
  assert.deepEqual(sameTurnReplay,firstReceipt); assert.deepEqual(lateReplay,firstReceipt);
  assert.deepEqual(deliveries.map(d=>d.jobId),[firstReceipt.jobId,secondReceipt.jobId]);
  assert.equal(deliveries[0].type,"failed"); assert.match(deliveries[0].error,/child failed deliberately/);
  assert.equal(deliveries[1].type,"completed"); assert.equal(deliveries[1].result,"second result");
  assert.equal(propagating.get(parent.id).state,"completed"); await propagating.close();
  assert.deepEqual(activations,["parent","child","parent","second child","parent"]);
  const evidence=new Journal(join(stateDir,"journal.sqlite"));
  const attempts=evidence.db.prepare("SELECT seq,run_id,payload FROM events WHERE kind='attempt_started' ORDER BY seq").all();
  assert.deepEqual(attempts.map(a=>a.run_id),[parent.id,firstReceipt.jobId,parent.id,secondReceipt.jobId,parent.id]);
  assert.equal(new Set(attempts.map(a=>a.seq)).size,5);
  assert.deepEqual(attempts.filter(a=>a.run_id===parent.id).map(a=>JSON.parse(a.payload).childId),[null,firstReceipt.jobId,secondReceipt.jobId]);
  assert.deepEqual(evidence.db.prepare("SELECT id FROM runs WHERE parent_id=? ORDER BY rowid").all(parent.id).map(r=>r.id),
    [firstReceipt.jobId,secondReceipt.jobId]);
  assert.equal(evidence.child(parent.id),undefined);
  evidence.close();
  console.log("persistent pool checks passed");
} finally { await rm(dir,{recursive:true,force:true}); }
