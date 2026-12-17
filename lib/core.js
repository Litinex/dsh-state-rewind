import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const MiB = 1024 * 1024;
const SNAPSHOT_SCHEMA = 1;
const DEFAULT_EXTENSIONS = ['.sqlite', '.sqlite3', '.db', '.db3'];
const DEFAULT_EXCLUDED_DIRS = [
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__',
  '.dsh-state-rewind',
];

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

function expandHome(value) {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function pathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInside(parent, child) {
  const parentKey = pathKey(parent);
  const childKey = pathKey(child);
  return childKey === parentKey || childKey.startsWith(parentKey + path.sep);
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function looksLikeSqlite(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const header = Buffer.alloc(16);
    const bytes = fs.readSync(fd, header, 0, 16, 0);
    return bytes === 16 && header.equals(SQLITE_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function quickCheck(file, readOnly) {
  const db = readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file);
  try {
    const row = db.prepare('PRAGMA quick_check').get();
    const value = row === undefined ? undefined : Object.values(row)[0];
    if (value !== 'ok') throw new Error(`SQLite quick_check: ${String(value)}`);
  } finally {
    try { db.close(); } catch { /* best effort */ }
  }
}

function timestampId(now = new Date()) {
  const iso = now.toISOString();
  const stamp = iso.slice(0, 19).replaceAll('-', '').replaceAll(':', '').replace('T', '-');
  return `sr-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

export function resolveOptions(config = {}) {
  const raw = config && typeof config === 'object' ? config : {};
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const dataDir = raw.dataDir
    ? path.resolve(expandHome(String(raw.dataDir)))
    : path.join(dshHome, 'state-rewind');
  const extensions = (Array.isArray(raw.extensions) && raw.extensions.length > 0
    ? raw.extensions
    : DEFAULT_EXTENSIONS)
    .map((item) => String(item).trim().toLowerCase())
    .filter(Boolean)
    .map((item) => item.startsWith('.') ? item : `.${item}`);
  const excludeDirs = new Set([
    ...DEFAULT_EXCLUDED_DIRS,
    ...(Array.isArray(raw.excludeDirs) ? raw.excludeDirs : []).map((item) => String(item).toLowerCase()),
  ]);
  return {
    dataDir,
    autoCheckpoint: raw.autoCheckpoint !== false,
    extensions: [...new Set(extensions)],
    excludeDirs,
    maxDatabases: clampInt(raw.maxDatabases, 16, 1, 64),
    maxDatabaseMiB: clampInt(raw.maxDatabaseMiB, 256, 1, 4096),
    maxSnapshots: clampInt(raw.maxSnapshots, 20, 1, 200),
    maxScanEntries: clampInt(raw.maxScanEntries, 6000, 100, 200000),
    maxDepth: clampInt(raw.maxDepth, 8, 1, 32),
    discoveryTtlMs: clampInt(raw.discoveryTtlMs, 3000, 0, 60000),
  };
}

/**
 * SQLite state checkpoints backed by VACUUM INTO snapshots and SQLite's
 * online backup API for restores. File discovery and metadata are plugin-owned.
 */
export class StateRewind {
  constructor(config = {}) {
    this.options = resolveOptions(config);
    this._locks = new Map();
    this._discoveryCache = new Map();
    this._lastSignatures = new Map();
    this._lastErrors = new Map();
  }

  async _exclusive(key, operation) {
    const previous = this._locks.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => gate);
    this._locks.set(key, tail);
    await previous.catch(() => {});
    try {
      return await operation();
    } finally {
      release();
      if (this._locks.get(key) === tail) this._locks.delete(key);
    }
  }

  _info(workspace) {
    if (!workspace || typeof workspace !== 'string') throw new Error('当前会话没有可用工作目录');
    const resolved = path.resolve(workspace);
    let real = resolved;
    try { real = fs.realpathSync.native(resolved); } catch { /* keep resolved */ }
    const key = sha256Text(pathKey(real)).slice(0, 16);
    return { workspace: resolved, realWorkspace: real, key, dir: path.join(this.options.dataDir, key) };
  }

  _isExcludedPath(abs) {
    return pathKey(abs) === pathKey(this.options.dataDir);
  }

  discover(workspace) {
    const root = this._info(workspace).realWorkspace;
    const databases = [];
    let visited = 0;
    let truncated = false;
    let hitLimit = false;
    const stack = [{ abs: root, rel: '', depth: 0 }];

    while (stack.length > 0 && !hitLimit) {
      const current = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(current.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));
      const directories = [];
      for (const entry of entries) {
        visited += 1;
        if (visited > this.options.maxScanEntries) {
          truncated = true;
          hitLimit = true;
          break;
        }
        if (entry.isSymbolicLink()) continue;
        const abs = path.join(current.abs, entry.name);
        const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (current.depth >= this.options.maxDepth) {
            truncated = true;
            continue;
          }
          if (this.options.excludeDirs.has(entry.name.toLowerCase())) continue;
          if (this._isExcludedPath(abs)) continue;
          directories.push({ abs, rel, depth: current.depth + 1 });
          continue;
        }
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        if (!this.options.extensions.some((extension) => lower.endsWith(extension))) continue;
        let stat;
        try { stat = fs.statSync(abs); } catch { continue; }
        if (!stat.isFile() || stat.size === 0 || !looksLikeSqlite(abs)) continue;
        if (databases.length >= this.options.maxDatabases) {
          truncated = true;
          hitLimit = true;
          break;
        }
        databases.push({ relativePath: rel, absolutePath: abs, size: stat.size, mtimeMs: stat.mtimeMs });
      }
      for (let index = directories.length - 1; index >= 0; index -= 1) stack.push(directories[index]);
    }
    databases.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    return { workspace: root, databases, truncated };
  }

  _fingerprint(absolutePath) {
    const stat = fs.statSync(absolutePath);
    let wal = '0:0';
    try {
      const walStat = fs.statSync(`${absolutePath}-wal`);
      wal = `${walStat.size}:${walStat.mtimeMs.toFixed(3)}`;
    } catch { /* no WAL */ }
    return `${stat.size}:${stat.mtimeMs.toFixed(3)}:${stat.ctimeMs.toFixed(3)}:${wal}`;
  }

  _stateSignature(databases) {
    const parts = [];
    for (const database of databases) {
      try {
        parts.push(`${database.relativePath.toLowerCase()}=${this._fingerprint(database.absolutePath)}`);
      } catch { /* a vanished file is represented by its absence */ }
    }
    parts.sort();
    return sha256Text(parts.join('|'));
  }

  _readMeta(dir) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      if (meta?.schema !== SNAPSHOT_SCHEMA || typeof meta.id !== 'string' || !Array.isArray(meta.entries)) return null;
      return meta;
    } catch {
      return null;
    }
  }

  _listMeta(info) {
    let names;
    try { names = fs.readdirSync(info.dir, { withFileTypes: true }); } catch { return []; }
    const snapshots = [];
    for (const name of names) {
      if (!name.isDirectory() || !name.name.startsWith('sr-')) continue;
      const meta = this._readMeta(path.join(info.dir, name.name));
      if (meta !== null && meta.workspaceKey === info.key) snapshots.push(meta);
    }
    snapshots.sort((left, right) => {
      const delta = Date.parse(right.createdAt) - Date.parse(left.createdAt);
      return delta !== 0 ? delta : right.id.localeCompare(left.id);
    });
    return snapshots;
  }

  list(workspace) {
    return this._listMeta(this._info(workspace));
  }

  _lastSignature(info) {
    if (this._lastSignatures.has(info.key)) return this._lastSignatures.get(info.key);
    const newest = this._listMeta(info)[0];
    const signature = newest?.stateSignature ?? null;
    if (signature !== null) this._lastSignatures.set(info.key, signature);
    return signature;
  }

  _prune(info, protectedIds = new Set()) {
    const all = this._listMeta(info);
    const removed = [];
    for (let index = this.options.maxSnapshots; index < all.length; index += 1) {
      const snapshot = all[index];
      if (protectedIds.has(snapshot.id)) continue;
      try {
        fs.rmSync(path.join(info.dir, snapshot.id), { recursive: true, force: true });
        removed.push(snapshot.id);
      } catch { /* a later prune can retry */ }
    }
    return removed;
  }

  async _createUnlocked(info, input) {
    const reason = ['auto', 'manual', 'pre-restore'].includes(input.reason) ? input.reason : 'manual';
    const trigger = String(input.trigger ?? 'manual').slice(0, 64);
    const label = String(input.label ?? '').trim().slice(0, 160);
    const discovered = input.discovery ?? this.discover(info.realWorkspace);
    const warnings = [];
    if (discovered.truncated) warnings.push('数据库发现达到数量或扫描上限，只覆盖已发现的部分');
    const limitBytes = this.options.maxDatabaseMiB * MiB;
    const candidates = [];
    for (const database of discovered.databases) {
      let stat;
      try { stat = fs.statSync(database.absolutePath); } catch { continue; }
      if (stat.size > limitBytes) {
        warnings.push(`${database.relativePath}: 超过单库 ${this.options.maxDatabaseMiB} MiB 上限，已跳过`);
        continue;
      }
      candidates.push({ ...database, size: stat.size, mtimeMs: stat.mtimeMs });
    }
    if (candidates.length === 0) {
      return {
        ok: false,
        kind: 'no-databases',
        error: discovered.databases.length === 0
          ? '当前工作区未发现 SQLite 数据库（支持 ' + this.options.extensions.join(' ') + '）'
          : '当前工作区没有符合大小上限的 SQLite 数据库',
        warnings,
      };
    }
    fs.mkdirSync(info.dir, { recursive: true, mode: 0o700 });
    const id = timestampId();
    const tempDir = path.join(info.dir, `.tmp-${id}`);
    const finalDir = path.join(info.dir, id);
    fs.mkdirSync(tempDir, { recursive: false, mode: 0o700 });
    const entries = [];
    try {
      for (let index = 0; index < candidates.length; index += 1) {
        const database = candidates[index];
        const snapshotFile = `${index}.sqlite`;
        const snapshotPath = path.join(tempDir, snapshotFile);
        try {
          const fingerprint = this._fingerprint(database.absolutePath);
          let source;
          try {
            source = new DatabaseSync(database.absolutePath);
            source.exec('PRAGMA busy_timeout = 3000');
            source.exec(`VACUUM INTO '${snapshotPath.replaceAll("'", "''")}'`);
          } finally {
            try { source?.close(); } catch { /* best effort */ }
          }
          const snapshotStat = fs.statSync(snapshotPath);
          if (snapshotStat.size > limitBytes) throw new Error(`快照超过 ${this.options.maxDatabaseMiB} MiB 上限`);
          try { fs.chmodSync(snapshotPath, 0o600); } catch { /* best effort on platforms without POSIX modes */ }
          quickCheck(snapshotPath, true);
          entries.push({
            relativePath: database.relativePath.replaceAll('\\', '/'),
            snapshotFile,
            originalBytes: database.size,
            snapshotBytes: snapshotStat.size,
            sha256: sha256File(snapshotPath),
            fingerprint,
          });
        } catch (error) {
          warnings.push(`${database.relativePath}: ${errorMessage(error)}`);
          try { fs.rmSync(snapshotPath, { force: true }); } catch { /* best effort */ }
        }
      }
      if (entries.length === 0) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        return { ok: false, kind: 'snapshot-failed', error: '所有 SQLite 快照均失败', warnings };
      }
      const now = new Date();
      const partial = entries.length < discovered.databases.length || discovered.truncated;
      const meta = {
        schema: SNAPSHOT_SCHEMA,
        id,
        workspace: info.workspace,
        workspaceKey: info.key,
        sessionId: String(input.sessionId ?? ''),
        createdAt: now.toISOString(),
        reason,
        trigger,
        label: label || (reason === 'auto' ? `自动快照：${trigger} 之前` : reason === 'pre-restore' ? '恢复前自动备份' : '手动检查点'),
        entries,
        totalBytes: entries.reduce((sum, entry) => sum + entry.snapshotBytes, 0),
        partial,
        discoveredCount: discovered.databases.length,
        stateSignature: this._stateSignature(entries.map((entry) => ({
          relativePath: entry.relativePath,
          absolutePath: path.join(info.realWorkspace, ...entry.relativePath.split('/')),
        }))),
        warnings,
      };
      fs.writeFileSync(path.join(tempDir, 'meta.json'), JSON.stringify(meta, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tempDir, finalDir);
      this._lastSignatures.set(info.key, meta.stateSignature);
      this._lastErrors.delete(info.key);
      const pruned = this._prune(info, new Set(input.protectIds ?? []));
      return { ok: true, snapshot: meta, pruned, warnings };
    } catch (error) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
      return { ok: false, kind: 'snapshot-failed', error: errorMessage(error), warnings };
    }
  }

  async checkpoint(workspace, input = {}) {
    const info = this._info(workspace);
    return this._exclusive(info.key, async () => this._createUnlocked(info, { ...input, reason: input.reason ?? 'manual' }));
  }

  /**
   * Save a checkpoint only when the quick file-stat signature differs from the
   * latest checkpoint. A missing database is a no-op rather than a new snapshot.
   */
  async autoEnsure({ workspace, sessionId = '', trigger = 'tool' }) {
    if (!this.options.autoCheckpoint) return { ok: true, skipped: true, reason: 'disabled' };
    const info = this._info(workspace);
    return this._exclusive(info.key, async () => {
      try {
        const now = Date.now();
        let cached = this._discoveryCache.get(info.key);
        if (cached === undefined || now - cached.at > this.options.discoveryTtlMs) {
          cached = { at: now, discovered: this.discover(info.realWorkspace) };
          this._discoveryCache.set(info.key, cached);
        }
        if (cached.discovered.databases.length === 0) {
          return { ok: true, skipped: true, reason: 'no-databases' };
        }
        const signature = this._stateSignature(cached.discovered.databases);
        if (signature === this._lastSignature(info)) {
          return { ok: true, skipped: true, reason: 'unchanged' };
        }
        const result = await this._createUnlocked(info, {
          reason: 'auto',
          trigger,
          sessionId,
          discovery: cached.discovered,
        });
        if (!result.ok) {
          const detail = [result.error || '自动检查点失败', ...(result.warnings ?? [])].filter(Boolean).join('；');
          this._lastErrors.set(info.key, detail);
        }
        return result;
      } catch (error) {
        const detail = errorMessage(error);
        this._lastErrors.set(info.key, detail);
        return { ok: false, kind: 'exception', error: detail };
      }
    });
  }

  delete(workspace, id) {
    const info = this._info(workspace);
    return this._exclusive(info.key, async () => {
      if (typeof id !== 'string' || !/^sr-[A-Za-z0-9-]+$/.test(id)) {
        return { ok: false, error: '检查点 ID 格式无效' };
      }
      const directory = path.join(info.dir, id);
      const meta = this._readMeta(directory);
      if (meta === null || meta.workspaceKey !== info.key) {
        return { ok: false, error: `未找到检查点 ${id}` };
      }
      fs.rmSync(directory, { recursive: true, force: true });
      this._lastSignatures.delete(info.key);
      return { ok: true, id };
    });
  }

  async restore(workspace, id, input = {}) {
    const info = this._info(workspace);
    return this._exclusive(info.key, async () => {
      if (typeof id !== 'string' || !/^sr-[A-Za-z0-9-]+$/.test(id)) {
        return { ok: false, error: '检查点 ID 格式无效' };
      }
      const directory = path.join(info.dir, id);
      const meta = this._readMeta(directory);
      if (meta === null || meta.workspaceKey !== info.key) {
        return { ok: false, error: `未找到当前工作区的检查点 ${id}` };
      }

      const targets = [];
      for (const entry of meta.entries) {
        const relative = String(entry.relativePath ?? '').replaceAll('\\', '/');
        if (!relative || path.isAbsolute(relative) || relative.split('/').includes('..')) {
          return { ok: false, error: `快照包含无效相对路径：${relative}` };
        }
        const target = path.resolve(info.realWorkspace, ...relative.split('/'));
        if (!isInside(info.realWorkspace, target) || pathKey(target) === pathKey(info.realWorkspace)) {
          return { ok: false, error: `快照路径越界：${relative}` };
        }
        const snapshotPath = path.join(directory, String(entry.snapshotFile ?? ''));
        if (!fs.existsSync(snapshotPath)) {
          return { ok: false, error: `快照文件缺失：${relative}`, details: [entry.snapshotFile] };
        }
        try {
          if (sha256File(snapshotPath) !== entry.sha256) throw new Error('SHA-256 不一致');
          quickCheck(snapshotPath, true);
        } catch (error) {
          return { ok: false, error: `快照校验失败（${relative}）：${errorMessage(error)}` };
        }
        targets.push({ relative, target, snapshotPath });
      }

      const current = this.discover(info.realWorkspace);
      const eligible = current.databases.filter((database) => database.size <= this.options.maxDatabaseMiB * MiB);
      const covered = new Set(eligible.map((database) => pathKey(database.absolutePath)));
      for (const item of targets) {
        if (fs.existsSync(item.target) && !covered.has(pathKey(item.target))) {
          return {
            ok: false,
            error: `当前文件 ${item.relative} 未被恢复前的自动备份覆盖（可能是无效数据库、超过大小上限或扫描被截断）；未执行恢复`,
          };
        }
      }

      let safetySnapshot = null;
      let safety = null;
      if (eligible.length > 0) {
        safety = await this._createUnlocked(info, {
          reason: 'pre-restore',
          label: `恢复 ${id} 前的自动备份`,
          trigger: 'restore',
          sessionId: input.sessionId ?? '',
          discovery: current,
          protectIds: [id],
        });
        if (!safety.ok) {
          return {
            ok: false,
            error: `恢复前无法保存当前状态，未做任何更改：${safety.error}`,
            details: safety.warnings,
          };
        }
        safetySnapshot = safety.snapshot.id;
      }

      const restored = [];
      const errors = [];
      for (const item of targets) {
        let snapshotDb;
        try {
          fs.mkdirSync(path.dirname(item.target), { recursive: true });
          if (!fs.existsSync(item.target)) {
            for (const suffix of ['-wal', '-shm']) {
              try { fs.rmSync(`${item.target}${suffix}`, { force: true }); } catch { /* best effort */ }
            }
          }
          snapshotDb = new DatabaseSync(item.snapshotPath, { readOnly: true });
          await backup(snapshotDb, item.target, {});
          snapshotDb.close();
          snapshotDb = undefined;
          quickCheck(item.target, false);
          restored.push(item.relative);
        } catch (error) {
          try { snapshotDb?.close(); } catch { /* best effort */ }
          errors.push(`${item.relative}: ${errorMessage(error)}`);
          break;
        }
      }
      this._discoveryCache.delete(info.key);
      this._lastSignatures.delete(info.key);
      const pruned = errors.length === 0 ? this._prune(info) : [];
      return {
        ok: errors.length === 0,
        partial: errors.length > 0 && restored.length > 0,
        snapshotId: id,
        restored,
        errors,
        safetySnapshotId: safetySnapshot,
        safetyWarnings: safety?.warnings ?? [],
        safetyPruned: safety?.pruned ?? [],
        pruned,
        error: errors.length > 0 ? '恢复过程中出现错误' : undefined,
      };
    });
  }

  lastError(workspace) {
    try { return this._lastErrors.get(this._info(workspace).key) ?? null; } catch { return null; }
  }
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '?';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MiB) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / MiB).toFixed(1)} MiB`;
}

export { SNAPSHOT_SCHEMA };
