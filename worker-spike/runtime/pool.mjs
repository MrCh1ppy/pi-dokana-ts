import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { Journal } from "../src/journal.mjs";

/** Persistent serial worker pool. openNode returns {session, restored}; session has sendCustomMessage, waitForIdle, dispose. */
export function createPool({ stateDir, cwd, openNode, onChange = () => {}, ...workerOptions }) {
  if (!stateDir || !cwd || typeof openNode !== "function") throw new TypeError("stateDir, cwd and openNode are required");
  const journal = new Journal(join(resolve(stateDir), "journal.sqlite"));
  const token=randomUUID();
  try { journal.acquire(token); } catch(error) { journal.close(); throw error; }
  journal.recoverAfterCrash();
  for(const child of journal.completedUndelivered()) journal.deliver(child);
  let started=false, closed=false, pumping;
  const notify=(id)=>onChange(journal.get(id));
  const enqueue=()=>{ if(started&&!closed) pumping ??= Promise.resolve().then(pump).finally(()=>{pumping=undefined;}); };
  async function pump() {
    while(!closed) {
      const run=journal.recover().find(r=>["queued","resuming"].includes(r.state));
      if(!run) return;
      const attempt=journal.claim(run.id);
      if(!attempt) continue;
      notify(run.id);
      const row=journal.get(run.id);
      let node;
      try {
        node=await openNode({ ...workerOptions, cwd, id:row.id, task:row.task, role:row.role,
          sessionFile:row.session_file, onEvent:(kind,data)=>{
            if(kind==="task_status") {
              if(!data || typeof data!=="object" || Array.isArray(data) || Object.keys(data).some(k=>!["taskId","runId","tree","includeCompleted"].includes(k)) ||
                (data.taskId!==undefined&&typeof data.taskId!=="string") || (data.runId!==undefined&&typeof data.runId!=="string") ||
                (data.tree!==undefined&&typeof data.tree!=="boolean") || (data.includeCompleted!==undefined&&typeof data.includeCompleted!=="boolean")) throw new TypeError("Invalid task_status input");
              const {runId,taskId,tree,includeCompleted}=data;
              if(runId===undefined) return journal.status({scopeRunId:row.id,taskId,tree,includeCompleted});
              // Check run authorization before the taskId filter, which may match nothing.
              const rows=journal.status({scopeRunId:row.id,runId,tree,includeCompleted});
              if(!rows.length) throw new Error("Unknown or unauthorized runId");
              return taskId===undefined?rows:rows.filter(r=>r.taskId===taskId);
            }
            if(kind!=="delegate") return;
            const {id,created}=journal.delegate(row.id,data?.key,data?.task,attempt.attemptId,data?.role,data?.title);
            if(created) notify(id);
            return {accepted:true,jobId:id,state:"queued"};
          }});
        const session=node.session ?? node;
        const sf=node.sessionFile ?? session.sessionFile;
        if(sf) journal.setSession(row.id,sf);
         const {input}=attempt;
        await session.sendCustomMessage(input ? {customType:"worker.event",details:input,content:JSON.stringify(input),display:true} :
          {customType:"worker.task",details:{jobId:row.id,parentId:row.parent_id,task:row.task},content:JSON.stringify({jobId:row.id,parentId:row.parent_id,task:row.task}),display:true},{triggerTurn:true});
        await session.waitForIdle?.();
        const result=typeof node.result==="string" ? node.result : session.messages?.at(-1)?.content?.filter?.(p=>p.type==="text").map(p=>p.text).join("") ?? "";
         journal.complete(row.id,result); // A delegation already moved the parent to waiting_child.
      } catch(error) { if(journal.get(row.id)?.state==="running") journal.fail(row.id,error); }
      finally { const session=node?.session ?? node; await session?.dispose?.(); notify(row.id); }
      const done=journal.get(row.id);
      if(["completed","failed","needs_review"].includes(done?.state) && done.parent_id) { journal.deliver(row.id); notify(done.parent_id); }
    }
  }
  return {
    submit({key,task,title,role}) { if(closed) throw new Error("Pool is closed");
       const {id,state,created}=journal.dispatch(task,{key,title,role});
       if(created) { notify(id); enqueue(); }
       return {id,state}; },
    start() { if(closed)throw new Error("Pool is closed"); if(!started){started=true; enqueue();} return pumping ?? Promise.resolve(); },
    get(id) { return journal.get(id); },
    byKey(key) { const id=journal.rootByKey(key); return id?journal.get(id):undefined; },
    status(options) { return journal.status(options); },
    async close() { if(closed)return; closed=true; await pumping; journal.release(token); journal.close(); },
  };
}
