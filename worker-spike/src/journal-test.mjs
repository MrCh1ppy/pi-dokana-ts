import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Journal } from "./journal.mjs";

const dir=await mkdtemp(join(tmpdir(),"pi-dokana-"));
try {
 const path=join(dir,"state.sqlite"); let j=new Journal(path);
 const {id:root}=j.dispatch("root",{id:"root",key:"root-key"});
 const first=j.claim(root);
 const {id:child}=j.delegate(root,"call-1","child",first.attemptId);
 assert.deepEqual(j.delegate(root,"call-1","child",first.attemptId),{id:child,created:false});
 assert.throws(()=>j.delegate(root,"call-1","changed task",first.attemptId),/different task/);
 assert.throws(()=>j.delegate(root,"call-2","second child",first.attemptId),/outstanding child/);
 assert.equal(j.child(root).id,child);
 j.setSession(root,"/session/root.jsonl"); j.claim(child); j.event(child,"side_effect_started"); j.close();
 j=new Journal(path); assert.equal(j.get(root).session_file,"/session/root.jsonl");
 assert.deepEqual(j.recover().map(x=>x.id),[root,child]);
 j.complete(child,"done"); const delivery=j.deliver(child); j.close();
 j=new Journal(path); assert.deepEqual(j.deliver(child),delivery); assert.equal(j.get(root).state,"resuming");
 assert.equal(j.complete(child,"different"),false);
 assert.throws(()=>j.delegate(root,"call-2","second child",first.attemptId),/outstanding child/);
 const second=j.claim(root);
 assert.deepEqual(second.input,delivery); assert.notEqual(second.attemptId,first.attemptId);
 assert.equal(j.child(root),undefined);
 assert.throws(()=>j.delegate(root,"call-2","second child",first.attemptId),/active parent turn/);
 const {id:next}=j.delegate(root,"call-2","second child",second.attemptId);
 assert.equal(j.child(root).id,next); assert.deepEqual(j.deliver(child),delivery);
 assert.deepEqual(j.db.prepare("SELECT id FROM runs WHERE parent_id=? ORDER BY rowid").all(root).map(r=>r.id),[child,next]);
 const taskId=j.createTask("same logical task"), run1=j.createRun(taskId), run2=j.createRun(taskId);
 assert.notEqual(run1,run2); assert.equal(j.get(run1).task_id,taskId); assert.equal(j.get(run2).task_id,taskId); j.close();
 // A real killed process leaves a completed child with no consumed result; restart delivers it without rerunning it.
 const crashPath=join(dir,"crash.sqlite");
 const observer=new Journal(crashPath);
 const source=`import {Journal} from ${JSON.stringify(new URL("./journal.mjs",import.meta.url).href)};
 const j=new Journal(${JSON.stringify(crashPath)}); j.acquire("owner");
 const {id:a}=j.dispatch("B",{id:"B",key:"B-key"});
 const {id:c}=j.delegate(a,"delegate-C","C",j.claim(a).attemptId); j.claim(c); j.complete(c,"C closed");
 const {id:u}=j.dispatch("uncertain",{id:"uncertain",key:"uncertain-key"}); j.claim(u);
 // Stop after all inserts for this submission but before COMMIT.
 const transaction=j.transaction.bind(j);
 j.transaction=fn=>transaction(()=>{
   const value=fn(); console.log("ready"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0); return value;
 });
 j.dispatch("interrupted",{key:"window",id:"interrupted",taskId:"interrupted-task"});`;
 const childProc=spawn(process.execPath,["--input-type=module","-e",source],{stdio:["ignore","pipe","inherit"]});
 const waitForExit=new Promise(resolve=>childProc.once("exit",(code,signal)=>resolve({code,signal})));
 const assertInvisible=journal=>{
  assert.equal(journal.rootByKey("window"),undefined);
  assert.equal(journal.get("interrupted"),undefined);
  assert.equal(journal.db.prepare("SELECT id FROM tasks WHERE id='interrupted-task'").get(),undefined);
  assert.equal(journal.db.prepare("SELECT seq FROM events WHERE run_id='interrupted'").get(),undefined);
 };
 try {
  await Promise.race([
   new Promise((resolve,reject)=>{childProc.stdout.once("data",resolve);childProc.once("error",reject);}),
   waitForExit.then(exit=>{throw new Error(`Writer exited before the commit window: ${JSON.stringify(exit)}`);}),
  ]);
  assertInvisible(observer);
  assert.equal(observer.rootByKey("B-key"),"B");
 } finally { childProc.kill("SIGKILL"); await waitForExit; observer.close(); }
 assert.deepEqual(await waitForExit,{code:null,signal:"SIGKILL"});
 j=new Journal(crashPath); j.acquire("recovery"); j.recoverAfterCrash();
 assertInvisible(j);
 assert.deepEqual(j.dispatch("B",{key:"B-key",id:"duplicate"}),{id:"B",state:"waiting_child",created:false});
 assert.equal(j.get("duplicate"),undefined);
 const retry=j.dispatch("interrupted",{key:"window",id:"retry",taskId:"retry-task"});
 assert.deepEqual(j.dispatch("interrupted",{key:"window"}),{id:retry.id,state:"queued",created:false});
 assert.throws(()=>j.dispatch("changed",{key:"window"}),/different task/);
 const committed=j.db.prepare(`SELECT t.task, e.kind FROM root_keys k JOIN runs r ON r.id=k.run_id
   JOIN tasks t ON t.id=r.task_id JOIN events e ON e.run_id=r.id WHERE k.key=?`).get("window");
 assert.deepEqual({...committed},{task:"interrupted",kind:"queued"});
 const cId=j.completedUndelivered()[0]; assert.ok(cId); const recoveredDelivery=j.deliver(cId);
 assert.equal(recoveredDelivery.result,"C closed"); assert.equal(j.get("B").state,"resuming");
 assert.equal(j.get("uncertain").state,"needs_review");
 assert.deepEqual(j.db.prepare("SELECT kind FROM events WHERE run_id='uncertain' ORDER BY seq").all().map(r=>r.kind),
  ["queued","attempt_started","needs_review"]);
 assert.equal(j.completedUndelivered().length,0); j.close();
 console.log("journal crash/restart checks passed");
} finally { await rm(dir,{recursive:true,force:true}); }
