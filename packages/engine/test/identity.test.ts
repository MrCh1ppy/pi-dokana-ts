import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { openEngine } from '@dokana/engine';
import type { Delivery } from '@dokana/engine';

function fixture() {
  const workspace = mkdtempSync(join(tmpdir(),'identity-')), file = join(workspace,'root.jsonl');
  writeFileSync(file,''); const manager = SessionManager.open(file,workspace,workspace);
  const root = manager.getSessionId(), branch = manager.appendCustomEntry('anchor',{});
  const identity = {workspace,root,file,branch}, database = join(workspace,'state.db');
  return {workspace,file,manager,root,identity,database, current:() => ({workspace,file,pi:root,leaf:manager.getLeafId(),idle:true})};
}

await test('workspace, root, file, branch and schema fence both open and live capabilities', async () => {
  const f = fixture(); let pos = f.current();
  const options = {...f, current:() => pos, open:() => Promise.reject(new Error('unexpected open')),receive:() => assert.fail(),onError:() => assert.fail()};
  const first = openEngine(options);
  for (const override of [{workspace:tmpdir()},{pi:'other'},{file:join(f.workspace,'other')},{leaf:null}]) {
    pos = {...f.current(),...override}; assert.throws(() => first.controls.spawn(),/identity|branch/u);
  }
  pos = f.current(); await first.close(); assert.throws(() => first.controls.spawn(),/closed/u);
  for (const override of [{workspace:tmpdir()},{root:'other'},{file:join(f.workspace,'other')},{branch:null}]) {
    const identity = {...f.identity,...override};
    assert.throws(() => openEngine({...options,identity,current:() => ({...pos,pi:identity.root,workspace:identity.workspace,file:identity.file})}),/identity/u);
  }
  // Reopen the v1 layout. A failed migration/identity check must not retain the writer.
  {
    using db = new DatabaseSync(f.database);
    db.exec(`ALTER TABLE messages DROP COLUMN resultId; ALTER TABLE messages DROP COLUMN attemptPi;
      ALTER TABLE messages DROP COLUMN attemptFile; ALTER TABLE sessions DROP COLUMN createdDuring; PRAGMA user_version=1`);
  }
  const migrated = openEngine(options); assert.equal(migrated.snapshot().sessions.length,1); await migrated.close();
  { using db = new DatabaseSync(f.database); assert.equal(db.prepare('PRAGMA user_version').get()?.['user_version'],2); db.exec('PRAGMA user_version=99'); }
  assert.throws(() => openEngine(options),/Unsupported/u);
});

for (const kind of ['active branch','sibling branch','conflicting ID','wrong message kind']) {
  await test(`interrupted root delivery checks real JSONL: ${kind}`, async () => {
    const f = fixture(), sent = Promise.withResolvers<Delivery>();
    const options: Parameters<typeof openEngine>[0] = {...f,receive(m) { sent.resolve(m); },onError:err => { throw err; },
      open: (a,controls) => Promise.resolve({history:join(f.workspace,a.id), position:() => ({workspace:f.workspace,file:join(f.workspace,a.id),pi:a.id,leaf:null}),idle:() => false,
        submit:() => controls.send(a.parent,'progress'), close:() => Promise.resolve()})};
    const engine = openEngine(options), child = engine.controls.spawn();
    await engine.controls.send(child,'begin'); const m = await sent.promise;
    if (kind === 'wrong message kind') f.manager.appendMessage({role:'user',content:JSON.stringify(m),timestamp:Date.now()});
    else f.manager.appendCustomMessageEntry('dokana',JSON.stringify(kind === 'conflicting ID' ? {...m,text:'tampered'} : m),true);
    if (kind === 'sibling branch') { f.manager.branch(f.identity.branch); f.manager.appendCustomEntry('sibling',{}); }
    await engine.close();
    const resumed = openEngine({...options,receive:() => assert.fail('replayed')});
    try {
      const row = resumed.snapshot().messages.find(x => x.id === m.id); assert.equal(row?.state,'needs_review');
      const proof = new Map([['active branch','written to context'],['sibling branch','message on another branch'],['conflicting ID','conflicting message ID'],['wrong message kind','wrong message kind']]);
      assert.ok(row.reason?.includes(proof.get(kind) ?? 'missing'));
      if (kind !== 'active branch') assert.throws(() => resumed.decide(m.id,'retry','operator'),/Unsafe/u);
      resumed.decide(m.id,'abandon','operator'); assert.throws(() => resumed.decide(m.id,'retry','again'),/not awaiting/u);
    } finally { await resumed.close(); }
  });
}
