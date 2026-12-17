import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apply, inject, name } from '../index.js';

function fakeContext(workspace) {
  const tools = [];
  const commands = [];
  const events = new Map();
  const commandService = {
    register(definition) { commands.push(definition); return () => {}; },
  };
  const ctx = {
    tools: { register(definition) { tools.push(definition); return () => {}; } },
    workingDirectory: { get(session) { assert.equal(session.id, 'test-session'); return workspace; } },
    get(key) { return key === 'commands' ? commandService : undefined; },
    on(event, listener) { events.set(event, listener); return () => {}; },
    effect(callback) { return callback(); },
    inject(deps, callback) { if (deps.includes('commands')) callback({ get: ctx.get, effect: ctx.effect.bind(ctx) }); },
    logger: { warn() {} },
  };
  return { ctx, tools, commands, events };
}

test('registers one tool, one slash command and a pre-execute listener using only public seams', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-state-rewind-plugin-'));
  try {
    const { ctx, tools, commands, events } = fakeContext(root);
    apply(ctx, { dataDir: path.join(root, '.data') });
    assert.deepEqual(inject, ['tools', 'workingDirectory']);
    assert.equal(name, 'state-rewind');
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, 'state_rewind');
    assert.equal(tools[0].parameters.properties.action.enum.includes('restore'), true);
    assert.equal(typeof tools[0].execute, 'function');
    assert.equal(commands.length, 1);
    assert.equal(commands[0].name, 'state-rewind');
    assert.equal(typeof events.get('tools/pre-execute'), 'function');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('tool and slash command share checkpoint/restore behavior, and pre-execute creates automatic checkpoints', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-state-rewind-plugin-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const { ctx, tools, commands, events } = fakeContext(workspace);
  apply(ctx, { dataDir: path.join(root, '.data'), discoveryTtlMs: 0 });
  const tool = tools[0];
  const agent = { id: 'test-session', session: { id: 'test-session' } };
  const exec = { agent, signal: new AbortController().signal };
  const db = new DatabaseSync(path.join(workspace, 'app.db'));
  db.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('one')");
  try {
    const status = await tool.execute({ action: 'status' }, exec);
    assert.match(status.text, /发现 SQLite：1 个/);
    assert.match(status.text, /app\.db/);

    const created = await tool.execute({ action: 'checkpoint', label: '通过工具' }, exec);
    assert.match(created.text, /已创建检查点 sr-/);
    assert.match(created.text, /通过工具/);
    const id = created.text.match(/sr-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}/)[0];

    db.exec("UPDATE t SET v='two'");
    const before = await events.get('tools/pre-execute')({ name: 'pwsh', agent, signal: exec.signal }, async () => ({ kind: 'allow' }));
    assert.deepEqual(before, { kind: 'allow' });
    const listedAfterAuto = await commands[0].handler({ agent, rawInput: 'list' });
    assert.equal(listedAfterAuto.kind, 'success');
    assert.equal((listedAfterAuto.text.match(/^- sr-/gm) ?? []).length, 2);
    assert.match(listedAfterAuto.text, /自动.*pwsh/);

    const skipped = await events.get('tools/pre-execute')({ name: 'state_rewind', agent, signal: exec.signal }, async () => ({ kind: 'allow' }));
    assert.deepEqual(skipped, { kind: 'allow' });
    const listedAgain = await commands[0].handler({ agent, rawInput: 'list' });
    assert.equal((listedAgain.text.match(/^- sr-/gm) ?? []).length, 2);

    const restored = await commands[0].handler({ agent, rawInput: `restore ${id}` });
    assert.equal(restored.kind, 'success', restored.text);
    assert.match(restored.text, /已恢复检查点/);
    assert.deepEqual(db.prepare('SELECT v FROM t').all().map((row) => row.v), ['one']);
    assert.match(restored.text, /恢复前的当前状态已另存为 sr-/);

    const help = await commands[0].handler({ agent, rawInput: 'help' });
    assert.equal(help.kind, 'success');
    assert.match(help.text, /用法/);

    const typo = await commands[0].handler({ agent, rawInput: `restor ${id}` });
    assert.equal(typo.kind, 'error');
    assert.match(typo.text, /未知子命令/);
    const extra = await commands[0].handler({ agent, rawInput: 'status now' });
    assert.equal(extra.kind, 'error');
    assert.match(extra.text, /不接受额外参数/);
    const extraDelete = await commands[0].handler({ agent, rawInput: `delete ${id} now` });
    assert.equal(extraDelete.kind, 'error');

    const fresh = await tool.execute({ action: 'checkpoint', label: '待删除' }, exec);
    const freshId = fresh.text.match(/sr-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}/)[0];
    const refusedByTool = await tool.execute({ action: 'delete', id: freshId }, exec);
    assert.match(refusedByTool.text, /永久删除.*无法通过本插件恢复/);
    const stillListed = await tool.execute({ action: 'list' }, exec);
    assert.match(stillListed.text, new RegExp(freshId));
    const refusedByCommand = await commands[0].handler({ agent, rawInput: `delete ${freshId}` });
    assert.equal(refusedByCommand.kind, 'error');
    assert.match(refusedByCommand.text, /--yes/);
    const deleted = await commands[0].handler({ agent, rawInput: `delete ${freshId} --yes` });
    assert.equal(deleted.kind, 'success', deleted.text);
    assert.match(deleted.text, /不可撤销/);
    const afterDelete = await tool.execute({ action: 'list' }, exec);
    assert.doesNotMatch(afterDelete.text, new RegExp(freshId));
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
