import { StateRewind, formatBytes } from './lib/core.js';

const TOOL_NAME = 'state_rewind';
const HELP = [
  '用法：/state-rewind [status | list | checkpoint [label] | restore <id> | delete <id> --yes]',
  '省略参数等同于 status。也可直接对助手说“用 state_rewind 恢复 <id>”。',
  'delete 会永久删除检查点，必须显式加 --yes；工具调用需传 confirm: true。',
].join('\n');

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function resolveTarget(ctx, agent) {
  const workingDirectory = ctx.get?.('workingDirectory') ?? ctx.workingDirectory;
  const session = agent?.session ?? agent;
  if (!workingDirectory || !session) return null;
  try {
    const workspace = workingDirectory.get(session);
    if (!workspace || typeof workspace !== 'string') return null;
    return { workspace, sessionId: String(agent?.id ?? '') };
  } catch {
    return null;
  }
}

function labelForReason(reason) {
  if (reason === 'auto') return '自动';
  if (reason === 'pre-restore') return '恢复前备份';
  return '手动';
}

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatSnapshot(meta) {
  const counts = `${meta.entries.length} 库 · ${formatBytes(meta.totalBytes)}`;
  const partial = meta.partial === true ? ' · 部分覆盖' : '';
  const warnings = Array.isArray(meta.warnings) && meta.warnings.length > 0 ? ` · 提醒：${meta.warnings.join('；')}` : '';
  return `- ${meta.id} · ${formatTime(meta.createdAt)} · [${labelForReason(meta.reason)}] ${meta.label} · ${counts}${partial}${warnings}`;
}

function formatList(core, workspace) {
  const snapshots = core.list(workspace);
  if (snapshots.length === 0) {
    return '当前工作区还没有 SQLite 状态检查点。运行 checkpoint 可立即留存一份；自动快照只在发现 SQLite 数据库且状态变化时创建。';
  }
  const total = snapshots.reduce((sum, meta) => sum + (Number(meta.totalBytes) || 0), 0);
  return [
    `当前工作区检查点（${snapshots.length}/${core.options.maxSnapshots}，共 ${formatBytes(total)}）：`,
    ...snapshots.map(formatSnapshot),
  ].join('\n');
}

function formatStatus(core, workspace, sessionId) {
  const info = core.discover(workspace);
  const snapshots = core.list(workspace);
  const total = snapshots.reduce((sum, meta) => sum + (Number(meta.totalBytes) || 0), 0);
  const lines = [
    `状态时光机 · ${workspace}`,
    `自动快照：${core.options.autoCheckpoint ? '开启' : '关闭'} · 会话：${sessionId || '未知'}`,
    `发现 SQLite：${info.databases.length} 个${info.truncated ? '（达到扫描上限，列表可能不完整）' : ''} · 检查点：${snapshots.length}/${core.options.maxSnapshots} · 占用 ${formatBytes(total)}`,
  ];
  if (info.databases.length === 0) {
    lines.push('发现的 SQLite 数据库：无（仅识别带 SQLite 文件头的 ' + core.options.extensions.join('、') + ' 文件）');
  } else {
    lines.push('发现的 SQLite 数据库：');
    for (const database of info.databases) {
      lines.push(`- ${database.relativePath} · ${formatBytes(database.size)}`);
    }
  }
  const lastError = core.lastError(workspace);
  if (lastError) lines.push(`最近一次自动快照失败：${lastError}`);
  if (snapshots.length > 0) {
    lines.push('最近检查点：');
    for (const meta of snapshots.slice(0, 5)) lines.push(formatSnapshot(meta));
    if (snapshots.length > 5) lines.push(`…其余 ${snapshots.length - 5} 个用 list 查看`);
  }
  lines.push('仅覆盖 SQLite 文件；其他数据库、外部 API 和已发出的请求不在恢复范围内。');
  return lines.join('\n');
}

async function runAction(core, ctx, agent, args, source = 'tool') {
  const action = typeof args?.action === 'string' ? args.action : 'status';
  const target = resolveTarget(ctx, agent);
  if (target === null) return { ok: false, text: '操作未完成：当前会话没有可用工作目录。' };
  const { workspace, sessionId } = target;
  try {
    if (action === 'status') return { ok: true, text: formatStatus(core, workspace, sessionId) };
    if (action === 'list') return { ok: true, text: formatList(core, workspace) };
    if (action === 'checkpoint') {
      const result = await core.checkpoint(workspace, {
        sessionId,
        label: typeof args?.label === 'string' ? args.label : '',
        trigger: source,
      });
      if (!result.ok) {
        const details = result.warnings?.length ? `\n提醒：\n- ${result.warnings.join('\n- ')}` : '';
        return { ok: false, text: `创建检查点未完成：${result.error}${details}` };
      }
      const partial = result.snapshot.partial === true;
      const scope = partial
        ? `（部分覆盖：只保存了 ${result.snapshot.entries.length}/${result.snapshot.discoveredCount} 个已发现数据库）`
        : '';
      const summary = formatSnapshot(result.snapshot).replace(/^- sr-\S+ · /, '');
      const lines = [
        `${partial ? '已创建检查点，但覆盖不完整' : '已创建检查点'} ${result.snapshot.id}${scope}：${summary}`,
        `快照文件位于插件数据目录（${core.options.dataDir}），不写入项目工作区。`,
      ];
      if (result.warnings?.length) lines.push(`提醒：\n- ${result.warnings.join('\n- ')}`);
      if (result.pruned?.length) lines.push(`已按保留上限 ${core.options.maxSnapshots} 清理旧检查点：${result.pruned.join('、')}`);
      return { ok: true, text: lines.join('\n') };
    }
    if (action === 'restore') {
      const id = typeof args?.id === 'string' ? args.id.trim() : '';
      if (!id) return { ok: false, text: 'restore 需要指定检查点 id；先用 list 查看。' };
      const result = await core.restore(workspace, id, { sessionId });
      if (result.ok) {
        const lines = [
          `已恢复检查点 ${id}：${result.restored.join('、')}`,
          result.safetySnapshotId
            ? `恢复前的当前状态已另存为 ${result.safetySnapshotId}（保存的是恢复前发现的 SQLite 文件）。如需撤回：若本次恢复重建了此前已删除的数据库，要先手工删除这些重建文件，再用该检查点恢复其余文件。`
            : '恢复前工作区没有已发现的 SQLite 数据库，因此本次恢复没有自动的恢复前备份。',
        ];
        if (result.safetyWarnings?.length) lines.push(`恢复前备份提醒：\n- ${result.safetyWarnings.join('\n- ')}`);
        if (result.safetyPruned?.length) lines.push(`恢复前备份时按保留上限清理了：${result.safetyPruned.join('、')}`);
        if (result.pruned?.length) lines.push(`恢复后按保留上限 ${core.options.maxSnapshots} 清理了旧检查点：${result.pruned.join('、')}`);
        lines.push('恢复只覆盖该检查点记录的 SQLite 文件；未记录的新数据库不会被删除，文件修改不会回退。');
        return { ok: true, text: lines.join('\n') };
      }
      const lines = [`恢复未完成：${result.error || '未知错误'}`];
      if (result.restored?.length) {
        lines.push(`已恢复：${result.restored.join('、')}（部分恢复；请先处理下面的错误）`);
        if (result.safetySnapshotId) {
          lines.push(`恢复前的状态备份为 ${result.safetySnapshotId}，可用于回退；如本次恢复了此前已删除的数据库，还需先手工删除重建文件。`);
        } else {
          lines.push('本次没有可用的恢复前状态备份。');
        }
      }
      if (result.errors?.length) lines.push(`错误：\n- ${result.errors.join('\n- ')}`);
      if (result.details?.length) lines.push(`细节：\n- ${result.details.join('\n- ')}`);
      return { ok: false, text: lines.join('\n') };
    }
    if (action === 'delete') {
      const id = typeof args?.id === 'string' ? args.id.trim() : '';
      if (!id) return { ok: false, text: 'delete 需要指定检查点 id；先用 list 查看。' };
      if (args?.confirm !== true) {
        return { ok: false, text: `永久删除检查点 ${id} 会同时删除它的所有快照副本，之后无法通过本插件恢复。确认时，工具调用请传 confirm: true，命令请在末尾加 --yes。` };
      }
      const result = await core.delete(workspace, id);
      return result.ok
        ? { ok: true, text: `已永久删除检查点 ${id}，此操作不可撤销。` }
        : { ok: false, text: `删除未完成：${result.error}` };
    }
    return { ok: false, text: `未知 action：${action}。\n${HELP}` };
  } catch (error) {
    return { ok: false, text: `操作未完成：${messageOf(error)}` };
  }
}

function parseCommand(rawInput) {
  const text = String(rawInput ?? '').trim();
  if (text === '') return { action: 'status' };
  const match = text.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const verb = match[1].toLowerCase();
  const rest = (match[2] ?? '').trim();
  if (['status', 'list'].includes(verb)) {
    return rest ? { action: 'error', message: `${verb} 不接受额外参数` } : { action: verb };
  }
  if (verb === 'checkpoint') return { action: 'checkpoint', label: rest };
  if (verb === 'restore') {
    if (!rest || /\s/.test(rest)) return { action: 'error', message: 'restore 需要且只接受一个检查点 id' };
    return { action: 'restore', id: rest };
  }
  if (verb === 'delete') {
    const parts = rest.split(/\s+/).filter(Boolean);
    if (parts.length === 0 || parts.length > 2 || (parts.length === 2 && !['--yes', 'confirm'].includes(parts[1]))) {
      return { action: 'error', message: 'delete 的格式为：delete <id> --yes' };
    }
    return { action: 'delete', id: parts[0], confirm: parts[1] === '--yes' || parts[1] === 'confirm' };
  }
  if (verb === 'help' || verb === '-h' || verb === '--help') {
    return rest ? { action: 'error', message: 'help 不接受额外参数' } : { action: 'help' };
  }
  return { action: 'error', message: `未知子命令：${verb}` };
}

export const name = 'state-rewind';
export const inject = ['tools', 'workingDirectory'];

export function apply(ctx, config = {}) {
  const core = new StateRewind(config);

  ctx.effect(() => ctx.tools.register({
    name: TOOL_NAME,
    description: 'Save and restore local SQLite database checkpoints for the current workspace. Actions: status (detected databases, retention, recent checkpoints), checkpoint (snapshot now, optional label; check the result for partial coverage), list (all checkpoint ids), restore (validate and restore one checkpoint id, saving the current state first), delete (permanently remove one checkpoint id; requires confirm: true). The plugin also takes an automatic checkpoint before other model tool calls when SQLite state changed. Only SQLite files are covered; newly created database files and workspace files are not removed or reverted. Tool responses are in Chinese.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'checkpoint', 'list', 'restore', 'delete'],
          description: 'Operation to perform. Use status or list first when unsure which checkpoint to restore.',
        },
        id: {
          type: 'string',
          description: 'Checkpoint id shown by status or list. Required for restore and delete.',
        },
        label: {
          type: 'string',
          description: 'Short optional note stored with a checkpoint, for example “before migration”.',
        },
        confirm: {
          type: 'boolean',
          description: 'Must be true to permanently delete the checkpoint named by id. Deleting its last snapshot copy is irreversible.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    async execute(args, exec) {
      const result = await runAction(core, ctx, exec.agent, args, 'model_tool');
      return { text: result.text };
    },
  }));

  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      if (exec?.name !== TOOL_NAME && exec?.agent && exec?.signal?.aborted !== true) {
        const target = resolveTarget(ctx, exec.agent);
        if (target !== null) {
          await core.autoEnsure({
            workspace: target.workspace,
            sessionId: target.sessionId,
            trigger: String(exec.name || 'tool'),
          });
        }
      }
    } catch (error) {
      try { ctx.logger?.warn?.(`[state-rewind] automatic checkpoint failed: ${messageOf(error)}`); } catch { /* best effort */ }
    }
    return next();
  });

  ctx.inject(['commands'], (host) => {
    const commands = host.get('commands');
    host.effect(() => commands.register({
      name: 'state-rewind',
      description: 'SQLite 状态时光机：status | list | checkpoint [label] | restore <id> | delete <id>',
      input: { hint: 'status | list | checkpoint [label] | restore <id> | delete <id>' },
      handler: async (invocation) => {
        const parsed = parseCommand(invocation.rawInput);
        if (parsed.action === 'error') return { kind: 'error', text: `${parsed.message}\n${HELP}` };
        if (parsed.action === 'help') return { kind: 'success', text: HELP };
        const result = await runAction(core, ctx, invocation.agent, parsed, 'user_command');
        return { kind: result.ok ? 'success' : 'error', text: result.text };
      },
    }));
  });
}

export { StateRewind, formatBytes };
