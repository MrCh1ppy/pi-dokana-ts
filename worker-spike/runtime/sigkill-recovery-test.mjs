import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Journal } from "../src/journal.mjs";

const script=fileURLToPath(import.meta.url);
if(process.argv[2]==="worker") {
  const [mode,stateDir,cwd,signals]=process.argv.slice(3);
  process.env.PI_CODING_AGENT_DIR=join(stateDir,"agent"); process.env.PI_OFFLINE="1"; process.env.JITI_FS_CACHE="0";
  const { fauxProvider,fauxAssistantMessage:reply,fauxToolCall }=await import("@earendil-works/pi-ai/providers/faux");
  const { openHostNode }=await import("../../runtime/host-node.mjs");
  const { createPool }=await import("./pool.mjs");
  if(mode==="owner-probe") {
    try { createPool({stateDir,cwd,openNode:async()=>{}}); throw new Error("owner conflict was not detected"); }
    catch(error) { if(!/Pool already owned/.test(String(error))) throw error; writeFileSync(join(signals,"owner-blocked"),"true"); }
    process.exit(0);
  }
  const faux=fauxProvider({provider:"dokana-crash-recovery"});
  const model=faux.getModel();
  const ctx={cwd,model,modelRegistry:{streamSimple:faux.provider.streamSimple}};
  const countsPath=join(stateDir,"counts.json");
  const count=(key)=>{const data=existsSync(countsPath)?JSON.parse(readFileSync(countsPath,"utf8")):{};data[key]=(data[key]??0)+1;writeFileSync(countsPath,JSON.stringify(data));};
  const controlled=(request)=>{
    const encoded=JSON.stringify(request.messages);
    const oracle=encoded.includes("You are Oracle");
    if(!oracle) assert.match(encoded,/You are Alfred/);
    assert.deepEqual(request.messages.flatMap(m=>m.toolsAdded??[]).map(t=>t.name).sort(),oracle ?
      ["find","grep","ls","read","task_status"] : ["bash","delegate","edit","find","grep","ls","read","task_status","write"]);
    if(encoded.includes("RESULT_C_SENTINEL")){if(!existsSync(join(stateDir,"consumed"))){writeFileSync(join(stateDir,"consumed"),"yes");count("parentConsumesC");}return reply("B_USED_C_RESULT");}
    if(oracle){assert.match(encoded,/TASK_C_SENTINEL/);return reply("RESULT_C_SENTINEL");}
    return reply(fauxToolCall("delegate",{task:"TASK_C_SENTINEL",title:"Oracle evidence",role:"oracle"}));
  };
  faux.setResponses(Array.from({length:32},()=>controlled));
  const checkpoint=(name,id)=>{
    const path=join(signals,name);
    // Publish the complete ID before the parent can observe it and kill this worker.
    writeFileSync(`${path}.tmp`,id);
    renameSync(`${path}.tmp`,path);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);
  };
  const pool=createPool({stateDir,cwd,openNode:async(options)=>{if(options.task==="TASK_C_SENTINEL")count("childC");const node=await openHostNode({...options,stateDir},ctx);if(mode==="resume"&&options.task==="TASK_B_SENTINEL"&&options.sessionFile){const send=node.session.sendCustomMessage.bind(node.session);node.session.sendCustomMessage=async(message,settings)=>{await send(message,settings);if(message.customType==="worker.event"){const history=JSON.stringify(node.session.messages);writeFileSync(join(signals,"restored.json"),JSON.stringify({sessionFile:node.session.sessionFile,hasWorkerEvent:history.includes("worker.event"),hasCResult:history.includes("RESULT_C_SENTINEL")}));}};}return node;},onChange:(row)=>{
    if(row?.state==="failed") writeFileSync(join(signals,"worker-error"),JSON.stringify(row));
    if(mode==="crash"&&row?.state==="resuming") checkpoint("parent-resuming",row.id);
    if(mode==="active-crash"&&row?.task==="TASK_UNCERTAIN"&&row.state==="running") checkpoint("active-running",row.id);
  }});
  let id;
   if(mode==="crash") id=pool.submit({key:"stable-B",task:"TASK_B_SENTINEL",role:"alfred"}).id;
  else if(mode==="active-crash") id=pool.submit({key:"uncertain-run",task:"TASK_UNCERTAIN"}).id;
  else {const journal=new Journal(join(stateDir,"journal.sqlite"));id=journal.rootByKey("stable-B");journal.close();}
  if(mode==="inspect") {const uncertain=new Journal(join(stateDir,"journal.sqlite"));const uncertainId=uncertain.rootByKey("uncertain-run");uncertain.close();await pool.start();writeFileSync(join(signals,"uncertain.json"),JSON.stringify(pool.get(uncertainId)));await pool.close();process.exit(0);}
  if(!id)throw new Error("root task missing");
  await pool.start();
  if(mode==="resume") {
    for(let i=0;i<1000&&!['completed','failed','needs_review'].includes(pool.get(id)?.state);i++) await setTimeout(10);
    const row=pool.get(id); const counts=JSON.parse(readFileSync(countsPath,"utf8"));
    writeFileSync(join(signals,"result.json"),JSON.stringify({row,counts,rootId:id}));
    await pool.close(); process.exitCode=row.state==="completed"?0:1;
  } else await new Promise(()=>{});
}
else {
  const dir=mkdtempSync(join(tmpdir(),"pi-sdk-sigkill-"));const stateDir=join(dir,"state"),signals=join(dir,"signals");
  const workers=new Set();
  const launch=(mode)=>{
    const child=spawn(process.execPath,[script,"worker",mode,stateDir,dir,signals],{stdio:"inherit"});
    const worker={mode,child,exit:once(child,"exit")};
    workers.add(worker);
    const forget=()=>workers.delete(worker);
    worker.exit.then(forget,forget);
    return worker;
  };
  // Leave time for cleanup before the node:test timeout even if several steps are slow.
  const deadline=performance.now()+24000;
  const waitForFile=async(worker,path,ms=10000)=>{
    const until=Math.min(deadline,performance.now()+ms);
    while(!existsSync(path)&&workers.has(worker)&&performance.now()<until) await setTimeout(10);
    if(!workers.has(worker)) await worker.exit;
  };
  const waitForExit=async({mode,exit},until=deadline)=>{
    const ms=Math.max(1,Math.min(3000,until-performance.now()));
    const status=await Promise.race([exit,setTimeout(ms,null,{ref:false})]);
    assert.ok(status,`${mode}: timed out waiting for worker exit`);
    return status;
  };
  try {
    mkdirSync(signals,{recursive:true});
    const first=launch("crash");
    const checkpointPath=join(signals,"parent-resuming");
    await waitForFile(first,checkpointPath);
    assert.ok(existsSync(checkpointPath),`C completion checkpoint absent; failure=${existsSync(join(signals,"worker-error"))?readFileSync(join(signals,"worker-error"),"utf8"):"none"}`);
    const bId=readFileSync(checkpointPath,"utf8");
    first.child.kill("SIGKILL");const [code,signal]=await waitForExit(first);
    assert.equal(signal,"SIGKILL");assert.equal(code,null);
    const journal=new Journal(join(stateDir,"journal.sqlite"));
    const child=journal.child(bId);assert.equal(child?.state,"completed");
    const bBefore=journal.get(bId);assert.equal(bBefore.state,"resuming");const bSession=bBefore.session_file;assert.ok(bSession);
    assert.equal(child.role,"oracle"); assert.equal(bBefore.role,"alfred");
    assert.equal(journal.delivery(bId)?.result,"RESULT_C_SENTINEL");
    journal.close();
    const second=launch("resume");
    const resultPath=join(signals,"result.json");
    await waitForFile(second,resultPath,15000);
    assert.ok(existsSync(resultPath),"restarted Pi worker completed B");
    const [resumeCode,resumeSignal]=await waitForExit(second);
    const evidence=JSON.parse(readFileSync(resultPath,"utf8"));
    const restored=JSON.parse(readFileSync(join(signals,"restored.json"),"utf8"));
    assert.equal(resumeSignal,null);assert.equal(resumeCode,0);
    assert.equal(evidence.row.state,"completed");assert.equal(evidence.row.session_file,bSession);
    assert.equal(evidence.row.role,"alfred");
    assert.equal(evidence.counts.childC,1,"completed C was not rerun");assert.equal(evidence.counts.parentConsumesC,1,"reopened B consumed C result");
    assert.equal(evidence.row.result,"B_USED_C_RESULT");
    assert.deepEqual(restored,{sessionFile:bSession,hasWorkerEvent:true,hasCResult:true});
    const active=launch("active-crash");
    const activePath=join(signals,"active-running");
    await waitForFile(active,activePath);
    assert.ok(existsSync(activePath),"second worker reached claimed/running state");
    const ownerProbe=launch("owner-probe");
    const ownerPath=join(signals,"owner-blocked");
    await waitForFile(ownerProbe,ownerPath);
    assert.ok(existsSync(ownerPath),"a second process cannot acquire the owner lock");
    assert.deepEqual(await waitForExit(ownerProbe),[0,null]);
    active.child.kill("SIGKILL");const [,activeSignal]=await waitForExit(active);assert.equal(activeSignal,"SIGKILL");
    const inspect=launch("inspect");const uncertainPath=join(signals,"uncertain.json");
    await waitForFile(inspect,uncertainPath);
    assert.ok(existsSync(uncertainPath));
    const [inspectCode]=await waitForExit(inspect);assert.equal(inspectCode,0);
    const uncertain=JSON.parse(readFileSync(uncertainPath,"utf8"));
    assert.equal(uncertain.state,"needs_review");
    console.log(JSON.stringify({pass:true,crash:"SIGKILL after Oracle completion/durable delivery, before Alfred resume",rootId:bId,
      sameBSession:bSession,cState:child.state,cRunCount:evidence.counts.childC,bConsumedCount:evidence.counts.parentConsumesC,
      bRestoredOriginalWorkerEvent:restored.hasWorkerEvent,bRestoredCResult:restored.hasCResult,
      finalState:evidence.row.state,finalResult:evidence.row.result,activeRunAfterSigkill:uncertain.state,multiprocessOwnerConflict:true},null,2));
  } finally {
    try {
      for(const {child} of workers) child.kill("SIGKILL");
      await Promise.all([...workers].map(worker=>waitForExit(worker,Infinity)));
    } finally {
      for(const {child} of workers) child.unref();
      rmSync(dir,{recursive:true,force:true});
    }
  }
}
