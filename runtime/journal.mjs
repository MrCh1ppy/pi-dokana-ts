import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { mkdirSync } from "node:fs";

/** Durable source of truth. A single SQLite writer also serializes competing owners. */
export class Journal {
  constructor(file) {
    this.file = resolve(file);
    mkdirSync(dirname(this.file), { recursive: true });
    this.db = new DatabaseSync(this.file, { timeout: 5000 });
    try {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, task TEXT NOT NULL, created_at TEXT NOT NULL, title TEXT);
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), parent_id TEXT REFERENCES runs(id), delegate_key TEXT, session_file TEXT, state TEXT NOT NULL, result TEXT, error TEXT, role TEXT, UNIQUE(parent_id, delegate_key));
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id), kind TEXT NOT NULL, payload TEXT NOT NULL, at TEXT);
      CREATE TABLE IF NOT EXISTS waits(parent_id TEXT PRIMARY KEY REFERENCES runs(id), child_id TEXT NOT NULL UNIQUE REFERENCES runs(id));
      CREATE TABLE IF NOT EXISTS deliveries(child_id TEXT PRIMARY KEY REFERENCES runs(id), parent_id TEXT NOT NULL REFERENCES runs(id), event TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS owner(id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL, pid INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS root_keys(key TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id));`);
      const hasColumn=(table,name)=>this.db.prepare(`PRAGMA table_info(${table})`).all().some(col=>col.name===name);
      if(!hasColumn("runs","role") || this.db.prepare("SELECT 1 FROM runs WHERE role IS NULL LIMIT 1").get()) throw new Error("Unsupported journal: missing worker role");
      if(!hasColumn("runs","error") || !hasColumn("events","at") || !hasColumn("tasks","title")) this.transaction(() => {
        // Recheck under the writer lock. Leave historical rows (and their unknown times) intact.
        if(!hasColumn("runs","error")) this.db.exec("ALTER TABLE runs ADD COLUMN error TEXT");
        if(!hasColumn("events","at")) this.db.exec("ALTER TABLE events ADD COLUMN at TEXT");
        if(!hasColumn("tasks","title")) this.db.exec("ALTER TABLE tasks ADD COLUMN title TEXT");
      });
    } catch(error) { this.db.close(); throw error; }
  }
  transaction(fn) { this.db.exec("BEGIN IMMEDIATE"); try { const v=fn(); this.db.exec("COMMIT"); return v; } catch(e) { this.db.exec("ROLLBACK"); throw e; } }
  acquire(token) { return this.transaction(() => { const old=this.db.prepare("SELECT pid FROM owner WHERE id=1").get(); if(old){ let alive=true; try{process.kill(old.pid,0);}catch(e){if(e.code==="ESRCH")alive=false;else throw e;} if(alive)throw new Error("Pool already owned"); this.db.prepare("DELETE FROM owner WHERE id=1").run(); } this.db.prepare("INSERT INTO owner VALUES(1,?,?)").run(token,process.pid); }); }
  release(token) { this.db.prepare("DELETE FROM owner WHERE id=1 AND token=?").run(token); }
  createTask(task,id=randomUUID(),title=null) { this.db.prepare("INSERT INTO tasks(id,task,created_at,title) VALUES(?,?,?,?)").run(id,task,new Date().toISOString(),title); return id; }
  createRun(taskId,{id=randomUUID(),parentId=null,delegateKey=null,role}={}) {
    if(typeof role !== "string" || !role.trim()) throw new Error("Missing worker role");
    this.db.prepare("INSERT INTO runs(id,task_id,parent_id,delegate_key,role,state) VALUES(?,?,?,?,?,'queued')").run(id,taskId,parentId,delegateKey,role);
    return id;
  }
  dispatch(task, { key, id=randomUUID(), taskId=randomUUID(), role, title=null }={}) {
    if(typeof key!=="string" || !key.trim()) throw new TypeError("stable key is required");
    if(typeof task!=="string" || !task.trim()) throw new TypeError("task is required");
    return this.transaction(() => {
      const priorId=this.rootByKey(key);
      if(priorId!==undefined) {
        const prior=this.get(priorId);
        if(prior.task!==task) throw new Error("Root key already used with a different task");
        if(prior.role!==role) throw new Error("Root key already used with a different role");
        // A missing title on either side is compatible with old intents and callers.
        if(prior.title!==null && title!==null && prior.title!==title) throw new Error("Root key already used with a different title");
        return {id:prior.id,state:prior.state,created:false};
      }
      this.createTask(task,taskId,title);
      this.createRun(taskId,{id,role});
      this.db.prepare("INSERT INTO root_keys VALUES(?,?)").run(key,id);
      this.event(id,"queued");
      return {id,state:"queued",created:true};
    });
  }
  delegate(parent,key,task,attemptId,role,title=null) {
    if(typeof key!=="string" || !key.trim()) throw new Error("A stable delegate key is required");
    if(typeof task!=="string" || !task.trim()) throw new Error("A non-empty task is required");
    return this.transaction(() => {
      const prior=this.db.prepare("SELECT runs.id,runs.role,tasks.task,tasks.title FROM runs JOIN tasks ON tasks.id=runs.task_id WHERE parent_id=? AND delegate_key=?").get(parent,key);
      if(prior) {
        if(prior.task!==task) throw new Error("Delegate key already used with a different task");
        if(prior.role!==role) throw new Error("Delegate key already used with a different role");
        if(prior.title!==null && title!==null && prior.title!==title) throw new Error("Delegate key already used with a different title");
        return {id:prior.id,created:false};
      }
      if(this.child(parent)) throw new Error("Parent already has an outstanding child");
      const active=this.db.prepare("SELECT seq FROM events WHERE run_id=? AND kind='attempt_started' ORDER BY seq DESC LIMIT 1").get(parent);
      if(this.get(parent)?.state!=="running" || !active || active.seq!==attemptId) throw new Error("Delegate requires the active parent turn");
      const id=this.createRun(this.createTask(task,undefined,title),{parentId:parent,delegateKey:key,role});
      this.db.prepare("INSERT INTO waits VALUES(?,?)").run(parent,id);
      this.db.prepare("UPDATE runs SET state='waiting_child' WHERE id=?").run(parent);
      this.event(parent,"waiting_child",{childId:id,attemptId});
      this.event(id,"queued");
      return {id,created:true};
    });
  }
  setSession(id,file) { this.db.prepare("UPDATE runs SET session_file=COALESCE(session_file,?) WHERE id=?").run(file,id); return this.get(id)?.session_file; }
  claim(id) {
    return this.transaction(() => {
      const row=this.db.prepare("SELECT state FROM runs WHERE id=?").get(id);
      if(!["queued","resuming"].includes(row?.state)) return null;
      const input=row.state==="resuming" ? this.delivery(id) : undefined;
      if(row.state==="resuming") {
        if(!input) throw new Error("Resuming run is missing its child delivery");
        // Transfer the outstanding wait to this attempt; keep the delivery for replay/audit.
        this.db.prepare("DELETE FROM waits WHERE parent_id=?").run(id);
      }
      this.db.prepare("UPDATE runs SET state='running' WHERE id=?").run(id);
      const attemptId=this.event(id,"attempt_started",{childId:input?.jobId ?? null});
      return {attemptId,input};
    });
  }
  event(id,kind,payload={}) { return this.db.prepare("INSERT INTO events(run_id,kind,payload,at) VALUES(?,?,?,?)").run(id,kind,JSON.stringify(payload),new Date().toISOString()).lastInsertRowid; }
  complete(id,result) { return this.transaction(() => { const r=this.db.prepare("UPDATE runs SET state='completed',result=?,error=NULL WHERE id=? AND state='running'").run(result,id); if(!r.changes)return false; this.event(id,'completed',{result}); return true; }); }
  fail(id,error) { return this.transaction(() => { const message=String(error); const r=this.db.prepare("UPDATE runs SET state='failed',error=? WHERE id=? AND state='running'").run(message,id); if(!r.changes)return false; this.event(id,'failed',{error:message}); return true; }); }
  deliver(child) { return this.transaction(() => { const old=this.db.prepare("SELECT event FROM deliveries WHERE child_id=?").get(child); if(old)return JSON.parse(old.event); const c=this.get(child); if(!["completed","failed","needs_review"].includes(c.state))throw new Error('Child is not terminal'); const w=this.db.prepare("SELECT parent_id FROM waits WHERE child_id=?").get(child); if(!w)return null; const event={type:c.state,jobId:child,parentId:w.parent_id,result:c.result,error:c.error}; this.db.prepare("INSERT INTO deliveries VALUES(?,?,?)").run(child,w.parent_id,JSON.stringify(event)); this.db.prepare("UPDATE runs SET state='resuming' WHERE id=? AND state='waiting_child'").run(w.parent_id); this.event(w.parent_id,'result_delivered',event); return event; }); }
  get(id) { const r=this.db.prepare("SELECT runs.*,tasks.task,tasks.title FROM runs JOIN tasks ON tasks.id=runs.task_id WHERE runs.id=?").get(id); return r&&{...r}; }
  status({rootIds=[],runId=null,taskId=null,tree=false,includeCompleted=false,scopeRunId=null}={}) {
    // Read all related rows from one WAL snapshot; this path never calls the write transaction helper.
    this.db.exec("BEGIN");
    try {
      // Seed traversal only from authorized runs. A worker's own run is never a result.
      const selected=this.db.prepare(`WITH RECURSIVE
        owned_roots(id) AS (
          SELECT id FROM runs WHERE parent_id IS NULL AND id IN (SELECT value FROM json_each(:rootIds))
        ),
        ancestors(id,parent_id) AS (
          SELECT id,parent_id FROM runs WHERE id=:runId
          UNION SELECT r.id,r.parent_id FROM runs r JOIN ancestors a ON r.id=a.parent_id
        ),
        selected(id) AS (
          SELECT id FROM runs WHERE
            (:runId IS NULL AND ((:scope IS NULL AND id IN owned_roots) OR (parent_id=:scope AND id<>:scope)))
            OR (id=:runId AND ((:scope IS NULL AND EXISTS (SELECT 1 FROM ancestors WHERE id IN owned_roots))
              OR (id<>:scope AND :scope IN (SELECT id FROM ancestors))))
          UNION SELECT r.id FROM runs r JOIN selected s ON r.parent_id=s.id
            WHERE :tree AND r.id IS NOT :scope
        )
        SELECT r.id,r.task_id,r.parent_id,r.role,r.state,t.title,t.created_at FROM selected s
        JOIN runs r ON r.id=s.id JOIN tasks t ON t.id=r.task_id
        WHERE (:taskId IS NULL OR r.task_id=:taskId) AND (:showHistory OR r.state NOT IN ('completed','failed','cancelled'))
        ORDER BY t.created_at,r.rowid`)
        .all({rootIds:JSON.stringify(rootIds),runId,taskId,scope:scopeRunId,tree:Number(tree===true),
          showHistory:Number(runId!==null || taskId!==null || tree===true || includeCompleted===true)});
      const recentEvents=this.db.prepare("SELECT kind,at FROM events WHERE run_id=? ORDER BY seq DESC LIMIT 10");
      const lastAttempt=this.db.prepare("SELECT seq FROM events WHERE run_id=? AND kind='attempt_started' ORDER BY seq DESC LIMIT 1");
      const wait=this.db.prepare("SELECT child_id FROM waits WHERE parent_id=?");
      return selected.map(row=>{
        const attempt=row.state==="running" ? lastAttempt.get(row.id) : undefined;
        return {taskId:row.task_id,runId:row.id,parentId:row.parent_id,role:row.role,title:row.title,status:row.state,
          activeAttempt:attempt?Number(attempt.seq):null,createdAt:row.created_at,waitingFor:wait.get(row.id)?.child_id??null,
          recentEvents:recentEvents.all(row.id).reverse().map(({kind,at})=>({kind,at}))};
      });
    } finally { this.db.exec("COMMIT"); }
  }
  rootByKey(key) { return this.db.prepare("SELECT run_id FROM root_keys WHERE key=?").get(key)?.run_id; }
  delivery(parent) { const r=this.db.prepare("SELECT d.event FROM waits w JOIN deliveries d ON d.child_id=w.child_id WHERE w.parent_id=?").get(parent); return r&&JSON.parse(r.event); }
  child(parent) { return this.db.prepare("SELECT r.* FROM waits w JOIN runs r ON r.id=w.child_id WHERE w.parent_id=?").get(parent); }
  completedUndelivered() { return this.db.prepare("SELECT r.id FROM runs r JOIN waits w ON w.child_id=r.id LEFT JOIN deliveries d ON d.child_id=r.id WHERE r.state IN ('completed','failed','needs_review') AND d.child_id IS NULL").all().map(x=>x.id); }
  recover() { return this.db.prepare("SELECT * FROM runs WHERE state IN ('queued','running','waiting_child','resuming','needs_review') ORDER BY rowid").all(); }
  recoverAfterCrash() { this.transaction(() => { const active=this.db.prepare("SELECT id FROM runs WHERE state='running'").all(); for(const {id} of active){this.db.prepare("UPDATE runs SET state='needs_review',error='Process stopped while run outcome was uncertain' WHERE id=?").run(id);this.event(id,'needs_review',{reason:'uncertain_after_restart'});} }); }
  close() { this.db.close(); }
}
