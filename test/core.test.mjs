import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StateRewind, resolveOptions } from '../lib/core.js';

function makeFixture(t, config = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-state-rewind-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(workspace, { recursive: true });
  const core = new StateRewind({ dataDir, discoveryTtlMs: 0, ...config });
  return { root, workspace, dataDir, core };
}

function createDatabase(file, sql, wal = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  if (wal) {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA wal_autocheckpoint=0');
  }
  db.exec(sql);
  return db;
}

function rows(db, sql) {
  return db.prepare(sql).all().map((row) => Object.values(row));
}

test('discovers real SQLite files and skips fakes, dependencies and symlinks', (t) => {
  const { root, workspace, core } = makeFixture(t);
  const main = createDatabase(path.join(workspace, 'app.db'), 'CREATE TABLE t(x); INSERT INTO t VALUES (1)');
  const nested = createDatabase(path.join(workspace, 'data', 'analytics.sqlite3'), 'CREATE TABLE t(x); INSERT INTO t VALUES (2)');
  main.close();
  nested.close();
  fs.writeFileSync(path.join(workspace, 'fake.sqlite'), 'not a database');
  createDatabase(path.join(workspace, 'node_modules', 'dependency.db'), 'CREATE TABLE t(x)').close();
  const outside = path.join(root, 'outside.db');
  fs.writeFileSync(outside, fs.readFileSync(path.join(workspace, 'app.db')));
  try {
    fs.symlinkSync(outside, path.join(workspace, 'linked.db'));
  } catch (error) {
    // Creating symlinks on Windows can require Developer Mode or elevation.
    if (error.code !== 'EPERM') throw error;
  }

  const discovered = core.discover(workspace);
  assert.deepEqual(discovered.databases.map((database) => database.relativePath), ['app.db', 'data/analytics.sqlite3']);
  assert.equal(discovered.truncated, false);
});

test('checkpoints WAL state, restores it through the online backup API, and can undo via the safety snapshot', async (t) => {
  const { workspace, core } = makeFixture(t);
  const db = createDatabase(path.join(workspace, 'app.db'), "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes(body) VALUES ('before')", true);
  t.after(() => { try { db.close(); } catch { /* closed already */ } });

  const checkpoint = await core.checkpoint(workspace, { label: 'before edit', sessionId: 'session-one' });
  assert.equal(checkpoint.ok, true, JSON.stringify(checkpoint));
  assert.equal(checkpoint.snapshot.entries.length, 1);
  assert.equal(checkpoint.snapshot.entries[0].relativePath, 'app.db');
  assert.equal(checkpoint.snapshot.label, 'before edit');
  assert.equal(checkpoint.snapshot.sessionId, 'session-one');

  db.exec("UPDATE notes SET body='after' WHERE id=1; INSERT INTO notes(body) VALUES ('extra')");
  assert.deepEqual(rows(db, 'SELECT id, body FROM notes ORDER BY id'), [[1, 'after'], [2, 'extra']]);

  const restored = await core.restore(workspace, checkpoint.snapshot.id, { sessionId: 'session-one' });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.deepEqual(restored.restored, ['app.db']);
  assert.match(restored.safetySnapshotId, /^sr-/);
  assert.deepEqual(rows(db, 'SELECT id, body FROM notes ORDER BY id'), [[1, 'before']]);

  const safetyMeta = core.list(workspace).find((item) => item.id === restored.safetySnapshotId);
  assert.equal(safetyMeta.reason, 'pre-restore');
  const undo = await core.restore(workspace, restored.safetySnapshotId);
  assert.equal(undo.ok, true, JSON.stringify(undo));
  assert.deepEqual(rows(db, 'SELECT id, body FROM notes ORDER BY id'), [[1, 'after'], [2, 'extra']]);
  db.close();
});

test('automatic checkpoints deduplicate unchanged state and record changed state with the trigger', async (t) => {
  const { workspace, core } = makeFixture(t);
  const file = path.join(workspace, 'cache.sqlite');
  const db = createDatabase(file, "CREATE TABLE items(value TEXT); INSERT INTO items VALUES ('one')");
  t.after(() => { try { db.close(); } catch { /* noop */ } });

  const first = await core.autoEnsure({ workspace, sessionId: 's', trigger: 'pwsh' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.match(first.snapshot.label, /pwsh/);
  assert.equal(first.snapshot.reason, 'auto');

  const duplicate = await core.autoEnsure({ workspace, sessionId: 's', trigger: 'read' });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.skipped, true);
  assert.equal(duplicate.reason, 'unchanged');
  assert.equal(core.list(workspace).length, 1);

  db.exec("INSERT INTO items VALUES ('two')");
  const changed = await core.autoEnsure({ workspace, sessionId: 's', trigger: 'pwsh' });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.equal(changed.skipped, undefined);
  assert.match(changed.snapshot.label, /pwsh/);
  assert.equal(core.list(workspace).length, 2);

  const disabled = new StateRewind({ dataDir: core.options.dataDir, autoCheckpoint: false });
  assert.deepEqual(await disabled.autoEnsure({ workspace, trigger: 'pwsh' }), { ok: true, skipped: true, reason: 'disabled' });
  db.close();
});

test('delete removes a checkpoint, rejects invalid ids, and corrupt snapshots are refused before changes', async (t) => {
  const { workspace, core } = makeFixture(t);
  const file = path.join(workspace, 'app.db');
  const db = createDatabase(file, "CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('original')");
  t.after(() => { try { db.close(); } catch { /* noop */ } });
  const checkpoint = await core.checkpoint(workspace);
  assert.equal(checkpoint.ok, true);

  const snapshotFile = path.join(core.options.dataDir, checkpoint.snapshot.workspaceKey, checkpoint.snapshot.id, '0.sqlite');
  const bytes = fs.readFileSync(snapshotFile);
  bytes[bytes.length - 1] ^= 0xff;
  fs.writeFileSync(snapshotFile, bytes);
  db.exec("UPDATE t SET v='current'");
  const refused = await core.restore(workspace, checkpoint.snapshot.id);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /校验失败/);
  assert.deepEqual(rows(db, 'SELECT v FROM t'), [['current']]);
  assert.equal(core.list(workspace).length, 1, 'a failed validation must not create a safety snapshot');

  assert.equal((await core.delete(workspace, '../outside')).ok, false);
  assert.equal((await core.delete(workspace, checkpoint.snapshot.id)).ok, true);
  assert.equal(core.list(workspace).length, 0);
  assert.equal((await core.restore(workspace, checkpoint.snapshot.id)).ok, false);
  db.close();
});

test('retention removes the oldest checkpoints beyond maxSnapshots', async (t) => {
  const { workspace, core } = makeFixture(t, { maxSnapshots: 2 });
  const db = createDatabase(path.join(workspace, 'app.db'), 'CREATE TABLE t(x); INSERT INTO t VALUES (0)');
  t.after(() => { try { db.close(); } catch { /* noop */ } });
  const ids = [];
  for (let index = 1; index <= 3; index += 1) {
    db.exec(`INSERT INTO t VALUES (${index})`);
    const result = await core.checkpoint(workspace, { label: `checkpoint-${index}` });
    assert.equal(result.ok, true, JSON.stringify(result));
    ids.push(result.snapshot.id);
    if (index === 3) assert.deepEqual(result.pruned, [ids[0]]);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  const listed = core.list(workspace);
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.map((item) => item.id).sort(), ids.slice(1).sort());
  db.close();
});

test('restore recreates a deleted database, leaves unrelated new files alone, and refuses metadata path escape', async (t) => {
  const { workspace, core } = makeFixture(t);
  const first = createDatabase(path.join(workspace, 'a.sqlite'), "CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('a1')");
  const secondFile = path.join(workspace, 'nested', 'b.sqlite');
  const second = createDatabase(secondFile, "CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('b1')");
  first.close();
  second.close();
  const checkpoint = await core.checkpoint(workspace);
  assert.equal(checkpoint.ok, true);
  assert.equal(checkpoint.snapshot.entries.length, 2);

  const liveFirst = new DatabaseSync(path.join(workspace, 'a.sqlite'));
  t.after(() => { try { liveFirst.close(); } catch { /* noop */ } });
  liveFirst.exec("UPDATE t SET v='a2'");
  fs.rmSync(secondFile);
  const later = createDatabase(path.join(workspace, 'later.sqlite'), "CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('keep')");
  later.close();
  fs.writeFileSync(path.join(workspace, 'notes.txt'), 'keep this file');

  const restored = await core.restore(workspace, checkpoint.snapshot.id);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.deepEqual(restored.restored.sort(), ['a.sqlite', 'nested/b.sqlite']);
  assert.deepEqual(rows(liveFirst, 'SELECT v FROM t'), [['a1']]);
  const reopened = new DatabaseSync(secondFile, { readOnly: true });
  assert.deepEqual(rows(reopened, 'SELECT v FROM t'), [['b1']]);
  reopened.close();
  assert.ok(fs.existsSync(path.join(workspace, 'later.sqlite')), 'unrelated new databases stay');
  assert.equal(fs.readFileSync(path.join(workspace, 'notes.txt'), 'utf8'), 'keep this file');

  const metaFile = path.join(core.options.dataDir, checkpoint.snapshot.workspaceKey, checkpoint.snapshot.id, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  meta.entries[0].relativePath = '../escape.sqlite';
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  const refused = await core.restore(workspace, checkpoint.snapshot.id);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /相对路径/);
  liveFirst.close();
});

test('oversized databases are skipped and a workspace with no databases reports a no-op', async (t) => {
  const { workspace, core } = makeFixture(t, { maxDatabaseMiB: 1 });
  assert.equal((await core.checkpoint(workspace)).kind, 'no-databases');
  const db = new DatabaseSync(path.join(workspace, 'huge.sqlite'));
  db.exec('PRAGMA page_size=4096; PRAGMA journal_mode=DELETE; CREATE TABLE t(x); WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<20000) INSERT INTO t SELECT randomblob(300) FROM n');
  db.close();
  assert.ok(fs.statSync(path.join(workspace, 'huge.sqlite')).size > 1024 * 1024);
  const result = await core.checkpoint(workspace);
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'no-databases');
  assert.match(result.warnings.join('\n'), /超过单库/);
});

test('configuration uses safe bounded defaults', () => {
  const options = resolveOptions({ maxSnapshots: -3, maxDatabases: 'bad', maxDatabaseMiB: 999999, extensions: ['DB', '.sqlite'] });
  assert.equal(options.maxSnapshots, 1);
  assert.equal(options.maxDatabases, 16);
  assert.equal(options.maxDatabaseMiB, 4096);
  assert.deepEqual(options.extensions, ['.db', '.sqlite']);
  assert.equal(options.autoCheckpoint, true);
});

test('restore at the retention limit protects the source checkpoint until copying finishes', async (t) => {
  const { workspace, core } = makeFixture(t, { maxSnapshots: 1 });
  const db = createDatabase(path.join(workspace, 'app.db'), "CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('baseline')");
  t.after(() => { try { db.close(); } catch { /* noop */ } });
  const checkpoint = await core.checkpoint(workspace);
  assert.equal(checkpoint.ok, true);
  db.exec("UPDATE t SET v='mutated'");
  const restored = await core.restore(workspace, checkpoint.snapshot.id);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.deepEqual(rows(db, 'SELECT v FROM t'), [['baseline']]);
  assert.match(restored.safetySnapshotId, /^sr-/);
  assert.deepEqual(restored.pruned, [checkpoint.snapshot.id], 'after the copy, retention may evict the just-used source and reports it');
  assert.deepEqual(core.list(workspace).map((item) => item.id), [restored.safetySnapshotId]);
  db.close();
});

test('partial checkpoints disclose missing databases and automatic failure details stay inspectable', async (t) => {
  const { workspace, core } = makeFixture(t, { maxDatabaseMiB: 1 });
  const small = createDatabase(path.join(workspace, 'small.sqlite'), "CREATE TABLE t(v); INSERT INTO t VALUES ('ok')");
  small.close();
  const huge = new DatabaseSync(path.join(workspace, 'huge.sqlite'));
  huge.exec('PRAGMA page_size=4096; PRAGMA journal_mode=DELETE; CREATE TABLE t(x); WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<20000) INSERT INTO t SELECT randomblob(300) FROM n');
  huge.close();
  const result = await core.checkpoint(workspace);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.snapshot.partial, true);
  assert.equal(result.snapshot.entries.length, 1);
  assert.equal(result.snapshot.discoveredCount, 2);
  assert.match(result.warnings.join('\n'), /huge\.sqlite.*超过单库/);

  fs.rmSync(path.join(workspace, 'small.sqlite'));
  const automatic = await core.autoEnsure({ workspace, trigger: 'pwsh' });
  assert.equal(automatic.ok, false);
  assert.equal(automatic.kind, 'no-databases');
  assert.match(core.lastError(workspace), /huge\.sqlite.*超过单库/);

  const blocked = path.join(core.options.dataDir, 'is-a-file');
  fs.writeFileSync(blocked, 'not a directory');
  const broken = new StateRewind({ dataDir: blocked });
  const failed = await broken.autoEnsure({ workspace, trigger: 'pwsh' });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /ENOTDIR|not a directory|exist/i);
  assert.match(broken.lastError(workspace), /ENOTDIR|not a directory|exist/i);
});
