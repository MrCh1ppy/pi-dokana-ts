import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Journal } from "./journal.mjs";

const dir=await mkdtemp(join(tmpdir(),"pi-dokana-"));
try {
 const path=join(dir,"state.sqlite"); let j=new Journal(path);
 const startedAt=new Date().toISOString();
 const {id:root}=j.dispatch("root",{role:"alfred",id:"root",key:"root-key",title:"Root title"});
 for (const title of [null,"Root title"]) assert.equal(j.dispatch("root",{role:"alfred",key:"root-key",title}).id,root);
 assert.throws(()=>j.dispatch("root",{role:"alfred",key:"root-key",title:"Changed"}),/different title/);
 const first=j.claim(root);
 assert.equal(j.status({rootIds:[root]})[0].activeAttempt,first.attemptId);
 const {id:child}=j.delegate(root,"call-1","child",first.attemptId,"oracle","Child title");
 const statusBefore=j.status({rootIds:[root]});
 assert.deepEqual(statusBefore.map(({runId,parentId,status,activeAttempt})=>({runId,parentId,status,activeAttempt})),[
  {runId:root,parentId:null,status:"waiting_child",activeAttempt:null},
 ]);
 assert.equal(statusBefore[0].waitingFor,child);
 const titled=j.status({rootIds:[root],tree:true});
 assert.deepEqual(titled.map(r=>r.title),["Root title","Child title"]);
 assert.deepEqual(j.db.prepare("SELECT title FROM tasks ORDER BY rowid").all().map(r=>r.title),["Root title","Child title"]);
 for (const row of titled) {
  assert.deepEqual(Object.keys(row).sort(),["taskId","runId","parentId","role","title","status","activeAttempt","createdAt","waitingFor","recentEvents"].sort());
  for (const event of row.recentEvents) assert.deepEqual(Object.keys(event).sort(),["at","kind"]);
  const now=new Date().toISOString();
  for (const time of [row.createdAt,...row.recentEvents.map(e=>e.at)]) {
   assert.equal(new Date(time).toISOString(),time);
   assert.ok(time>=startedAt && time<=now);
  }
 }
 assert.equal(j.status({rootIds:[root],runId:"not-a-run",tree:true}).length,0);
 assert.deepEqual(j.delegate(root,"call-1","child",first.attemptId,"oracle"),{id:child,created:false});
 assert.deepEqual(j.delegate(root,"call-1","child",first.attemptId,"oracle","Child title"),{id:child,created:false});
 assert.throws(()=>j.delegate(root,"call-1","child",first.attemptId,"oracle","Changed"),/different title/);
 assert.throws(()=>j.delegate(root,"call-1","changed task",first.attemptId,"oracle"),/different task/);
 assert.throws(()=>j.delegate(root,"call-1","child",first.attemptId,"different-policy"),/different role/);
 assert.throws(()=>j.delegate(root,"call-2","second child",first.attemptId,"oracle"),/outstanding child/);
 assert.equal(j.child(root).id,child);
 j.setSession(root,"/session/root.jsonl"); j.claim(child); j.event(child,"side_effect_started"); j.close();
 j=new Journal(path); assert.equal(j.get(root).session_file,"/session/root.jsonl");
 assert.deepEqual(j.recover().map(x=>x.id),[root,child]);
 j.complete(child,"done"); const delivery=j.deliver(child); j.close();
 j=new Journal(path); assert.deepEqual(j.deliver(child),delivery); assert.equal(j.get(root).state,"resuming");
 const pending=j.status({rootIds:[root],runId:child})[0];
 assert.deepEqual(j.delivery(root),delivery);
 assert.equal(pending.status,"completed");
 assert.equal(pending.activeAttempt,null);
 assert.equal(j.status({rootIds:[root]})[0].waitingFor,child);
 assert.equal(j.complete(child,"different"),false);
 assert.equal(j.fail(child,"late error"),false);
 assert.deepEqual(j.status({rootIds:[root],runId:child})[0],pending);
 assert.throws(()=>j.delegate(root,"call-2","second child",first.attemptId,"oracle"),/outstanding child/);
 const second=j.claim(root);
 for(let i=0;i<11;i++) j.event(root,`progress-${i}`,{i});
 const running=j.status({rootIds:[root]})[0];
 assert.equal(running.activeAttempt,second.attemptId);
 assert.deepEqual(running.recentEvents.map(e=>e.kind),Array.from({length:10},(_,i)=>`progress-${i+1}`));
 assert.deepEqual(j.status({rootIds:[root],runId:child})[0],pending);
 assert.equal(j.status({rootIds:[root]})[0].waitingFor,null);
 assert.deepEqual(second.input,delivery); assert.notEqual(second.attemptId,first.attemptId);
 assert.equal(j.child(root),undefined);
 assert.throws(()=>j.delegate(root,"call-2","second child",first.attemptId,"oracle"),/active parent turn/);
 const {id:next}=j.delegate(root,"call-2","second child",second.attemptId,"oracle");
 assert.equal(j.child(root).id,next); assert.deepEqual(j.deliver(child),delivery);
 j.claim(next); assert.equal(j.fail(next,"worker error"),true);
 const failed=j.status({rootIds:[root],runId:next})[0];
 assert.equal(failed.status,"failed");
 assert.equal(failed.recentEvents.at(-1).kind,"failed");
 assert.deepEqual(j.db.prepare("SELECT id FROM runs WHERE parent_id=? ORDER BY rowid").all(root).map(r=>r.id),[child,next]);
 const taskId=j.createTask("same logical task"), run1=j.createRun(taskId,{role:"alfred"}), run2=j.createRun(taskId,{role:"alfred"});
 assert.notEqual(run1,run2); assert.equal(j.get(run1).task_id,taskId); assert.equal(j.get(run2).task_id,taskId); j.close();
 const chain=new Journal(join(dir,"chain.sqlite"));
 const {id:a}=chain.dispatch("A",{role:"alfred",id:"A",key:"A-key"});
 const chainIds=[a]; let parent=a;
 for(const [key,task] of [["B","B"],["C","C"],["D","D"]]) {
  const attempt=chain.claim(parent);
  parent=chain.delegate(parent,`call-${key}`,task,attempt.attemptId,"oracle").id; chainIds.push(parent);
 }
 const [,b,c,d]=chainIds;
 const sibling=chain.createRun(chain.createTask("sibling"),{role:"oracle",parentId:a});
 const {id:other}=chain.dispatch("other",{role:"alfred",key:"other-key"});
 const otherChild=chain.createRun(chain.createTask("other child"),{role:"oracle",parentId:other});
 const setState=chain.db.prepare("UPDATE runs SET state=? WHERE id=?");
 setState.run("completed",a);
 setState.run("failed",c); // D must remain visible through this terminal intermediate run.
 const histories=[a,...["failed","cancelled","needs_review"].map(state=>{
  const {id}=chain.dispatch(state,{role:"alfred",key:state}); setState.run(state,id); return id;
 })];
 chain.db.exec("PRAGMA query_only=ON");
 const ids=options=>chain.status(options).map(r=>r.runId);
 assert.deepEqual(ids({rootIds:[a]}),[]);
 assert.deepEqual(ids({rootIds:histories}),histories.slice(-1));
 assert.deepEqual(ids({rootIds:histories,tree:false,includeCompleted:false}),histories.slice(-1));
 assert.deepEqual(ids({rootIds:histories,includeCompleted:true}),histories);
 for (const id of histories) {
  assert.deepEqual(ids({rootIds:histories,runId:id}),[id]);
  assert.deepEqual(ids({rootIds:histories,taskId:chain.get(id).task_id}),[id]);
 }
 assert.deepEqual(ids({rootIds:[a,c],tree:true}),[...chainIds,sibling]);
 assert.deepEqual(ids({rootIds:[a],tree:true,taskId:chain.get(d).task_id}),[d]);
 assert.deepEqual(ids({rootIds:[a],runId:c}),[c]);
 assert.deepEqual(ids({rootIds:[a],runId:c,tree:true}),[c,d]);
 assert.deepEqual(ids({rootIds:[a],runId:otherChild,tree:true}),[]);
 assert.deepEqual(ids({rootIds:[a],runId:""}),[]);
 assert.deepEqual(ids({rootIds:[c],tree:true}),[]); // A descendant cannot become an allowed root.
 assert.deepEqual(ids({scopeRunId:b}),[]);
 assert.deepEqual(ids({scopeRunId:b,includeCompleted:true}),[c]);
 assert.deepEqual(ids({scopeRunId:b,tree:true}),[c,d]);
 for (const runId of [a,b,sibling,otherChild]) assert.deepEqual(ids({scopeRunId:b,runId,tree:true}),[]);
 assert.deepEqual(ids({scopeRunId:b,runId:d}),[d]);
 assert.deepEqual(ids({scopeRunId:b,runId:c,tree:true}),[c,d]);
 chain.close();

 for (const [name, schema] of [["missing-column", "id TEXT"], ["null-role", "id TEXT, role TEXT"]]) {
  const oldPath=join(dir,`${name}.sqlite`), db=new DatabaseSync(oldPath);
  db.exec(`CREATE TABLE runs(${schema}); INSERT INTO runs(id) VALUES('old')`); db.close();
  assert.throws(()=>new Journal(oldPath),/missing worker role/);
 }
 // A real killed process leaves a completed child with no consumed result; restart delivers it without rerunning it.
 const crashPath=join(dir,"crash.sqlite");
 const observer=new Journal(crashPath);
 const source=`import {Journal} from ${JSON.stringify(new URL("./journal.mjs",import.meta.url).href)};
 const j=new Journal(${JSON.stringify(crashPath)}); j.acquire("owner");
 const {id:a}=j.dispatch("B",{role:"alfred",id:"B",key:"B-key"});
 const {id:c}=j.delegate(a,"delegate-C","C",j.claim(a).attemptId,"oracle"); j.claim(c); j.complete(c,"C closed");
 const {id:u}=j.dispatch("uncertain",{role:"alfred",id:"uncertain",key:"uncertain-key"}); j.claim(u);
 // Stop after all inserts for this submission but before COMMIT.
 const transaction=j.transaction.bind(j);
 j.transaction=fn=>transaction(()=>{
   const value=fn(); console.log("ready"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0); return value;
 });
 j.dispatch("interrupted",{role:"alfred",key:"window",id:"interrupted",taskId:"interrupted-task"});`;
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
 assert.deepEqual(j.dispatch("B",{role:"alfred",key:"B-key",id:"duplicate"}),{id:"B",state:"waiting_child",created:false});
 assert.equal(j.get("duplicate"),undefined);
 const retry=j.dispatch("interrupted",{role:"alfred",key:"window",id:"retry",taskId:"retry-task"});
 assert.deepEqual(j.dispatch("interrupted",{role:"alfred",key:"window"}),{id:retry.id,state:"queued",created:false});
 assert.throws(()=>j.dispatch("changed",{role:"alfred",key:"window"}),/different task/);
 assert.throws(()=>j.dispatch("interrupted",{key:"window",role:"different-policy"}),/different role/);
 const committed=j.db.prepare(`SELECT t.task, e.kind FROM root_keys k JOIN runs r ON r.id=k.run_id
   JOIN tasks t ON t.id=r.task_id JOIN events e ON e.run_id=r.id WHERE k.key=?`).get("window");
 assert.deepEqual({...committed},{task:"interrupted",kind:"queued"});
 const cId=j.completedUndelivered()[0]; assert.ok(cId); const recoveredDelivery=j.deliver(cId);
 assert.equal(recoveredDelivery.result,"C closed"); assert.equal(j.get("B").state,"resuming");
  assert.equal(j.get("uncertain").state,"needs_review");
  const review=j.status({rootIds:["uncertain"]})[0];
   assert.equal(review.status,"needs_review"); assert.equal(review.activeAttempt,null);
   assert.ok(review.recentEvents.at(-1).at>=startedAt);
 assert.deepEqual(j.db.prepare("SELECT kind FROM events WHERE run_id='uncertain' ORDER BY seq").all().map(r=>r.kind),
  ["queued","attempt_started","needs_review"]);
 assert.equal(j.completedUndelivered().length,0); j.close();
 console.log("journal crash/restart checks passed");
} finally { await rm(dir,{recursive:true,force:true}); }
