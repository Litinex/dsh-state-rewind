# SQLite 状态时光机 · dsh-state-rewind

给 DeepSeek Harness 的本地 SQLite 开发库加一层可恢复的状态检查点。它补的是“文件已经回滚，数据库还停在测试跑到一半”的那一层，不替代会话回退或 Git。

## 它做什么

- 在当前工作区发现带真实 SQLite 文件头的 `.sqlite`、`.sqlite3`、`.db`、`.db3` 文件。
- 每次**其他模型工具调用**执行前，若发现数据库文件及其 WAL 的大小／修改时间与最近检查点不同，先生成自动检查点。统计信息与最近检查点相同时跳过。
- 手动检查点、按 ID 列表、恢复、删除均可由助手通过 `state_rewind` 工具完成；用户也可以直接输入 `/state-rewind`，不经过模型。
- 恢复前先校验快照的 SHA-256 与 SQLite 完整性，并把当前 SQLite 状态另存为 `pre-restore` 检查点，再用 SQLite 在线备份 API 写回。写回失败时保留错误和已恢复文件清单，不把部分成功报告为成功。
- 快照默认保存在 `%DSH_HOME%\state-rewind`（未设置时为 `~/.dsh/state-rewind`），不写入项目工作区，不联网、不上传数据。

## 安装

这是一个可安装的本地 DSH bundle，要求运行中的 DeepSeek Harness 为 `0.3.0-rc.3` 或兼容的 0.3.x。

### 方式一：下载 Release 发布包

1. 打开 [Releases](https://github.com/Litinex/dsh-state-rewind/releases)，在 `v0.1.0` 下下载 `dsh-state-rewind-0.1.0.tgz`。
2. 解压下载的文件，会得到包含 `package.json`、`index.js`、`lib/` 等文件的 `package` 目录。
3. 打开 DeepSeek Harness 的 **插件 → 添加插件**，选择解压出的目录，安装后启用 **SQLite 状态时光机**。

PowerShell 解压示例：

```powershell
mkdir "$HOME\dsh-state-rewind-0.1.0" -Force
tar -xzf "$HOME\Downloads\dsh-state-rewind-0.1.0.tgz" -C "$HOME\dsh-state-rewind-0.1.0"
# 然后在「插件 → 添加插件」选择：
# $HOME\dsh-state-rewind-0.1.0\package
```

### 方式二：使用仓库源码

在 GitHub 页面选择 **Code → Download ZIP**，或克隆 `main` 分支后，打开 **插件 → 添加插件**，选择仓库目录（含 `package.json` 的那一层），再启用。

## 使用

直接输入：

```text
/state-rewind
/state-rewind checkpoint before-import
/state-rewind list
/state-rewind restore sr-20261217-104700-9fbd1d
/state-rewind delete sr-20261217-104700-9fbd1d --yes
```

或者对助手说“列出当前 SQLite 检查点”“恢复 `sr-…`”。工具 `state_rewind` 的参数为 `action`（`status`／`checkpoint`／`list`／`restore`／`delete`），以及可选 `id`、`label`、`confirm`。删除永久生效：命令行必须附带 `--yes`，工具调用必须传 `confirm: true`；只提供 ID 时会返回提示且不删除。当前运行时反馈为中文，英文元数据页已注明。

一条检查点包含当时发现的所有合格 SQLite 数据库。恢复只覆盖该检查点记录的文件；检查点之后新建的数据库不会被删除，代码、文档等普通文件也不在处理范围内。

检查点覆盖不完整时（发现列表被截断、部分数据库超过大小上限或快照失败），手动检查点会明确标注“部分覆盖”及实际数量，警告逐条列出受影响的库；`status` 和 `list` 也会继续显示这些警告，不只显示数量。

## 配置

在当前 profile 中把 bundle 的配置写在 `state-rewind` 行下，保存后重新启用该插件即可重建运行状态。下面是默认值：

```yaml
autoCheckpoint: true
maxSnapshots: 20          # 每个工作区保留的检查点数，含自动、手动与恢复前备份；超出后清理最旧且未被保护的
maxDatabaseMiB: 256       # 单个数据库及快照的大小上限；超限的库跳过并在提醒中说明
maxDatabases: 16          # 每次最多快照的数据库数
maxScanEntries: 6000      # 发现时的文件系统条目预算
maxDepth: 8
discoveryTtlMs: 3000      # 自动发现列表缓存；手动 status/checkpoint 总是重新扫描
extensions: [".sqlite", ".sqlite3", ".db", ".db3"]
excludeDirs: ["node_modules", ".git", "dist", "build", ".venv"]
dataDir: "C:\\Users\\<you>\\.dsh\\state-rewind"
```

默认还跳过 `.hg`、`.svn`、`coverage`、`.next`、`.nuxt`、`.cache`、`venv`、`__pycache__`。被跳过的目录名按不区分大小写匹配；符号链接不跟随。配置值在加载时夹到安全范围，例如 `maxSnapshots` 为 1–200。

## 边界与注意

- **只处理本地 SQLite 文件。** PostgreSQL、MySQL、Redis、MongoDB、Docker 卷、浏览器存储和外部 API 不在范围内。后续版本可按同一检查点接口增加适配器。
- 非 SQLite 文件、加密数据库、远程 libsql／Turso 数据库和只存在内存中的 SQLite 不会被识别。
- 多个数据库逐个用 `VACUUM INTO` 备份，构成每个库内部一致的快照，但不是跨库事务级原子快照；恢复同样按文件逐个写回，中途失败会报告部分恢复。
- 自动快照是尽力而为：数据库被独占锁住、磁盘满或文件无权限时可能失败，原因会显示在 `state_rewind status` 的“最近一次自动快照失败”里。需要确定成功时使用手动 `checkpoint` 并检查返回结果。
- 自动去重依据主库与 `-wal` 的统计信息。只读访问或 WAL 收尾有时会改变这些信息，从而多留一份内容相同的自动快照；这不影响恢复正确性，但会占用保留名额。重要实验前可用带标签的手动检查点标记基线。
- 状态变化检测依据主库与 `-wal` 文件的统计信息，不逐次计算数据库内容哈希。正常 SQLite 写入会改变这些信息；极端文件系统时间戳精度问题可能让同尺寸的极快写入被合并，重要实验前可手动 `checkpoint`。
- 恢复会替换 SQLite 中的表数据，但应用进程自己的内存缓存、已打开的游标或 ORM 身份映射不会自动刷新；需要时重启应用再验证。被恢复前的状态会留作 `pre-restore` 快照。
- 若恢复目标在恢复前被删除，恢复会重建它；此后用 `pre-restore` 快照撤回时不会自动删除这个重建文件，需要手工处理该文件。新数据库不被删除也是同一规则。
- 到达保留上限时，恢复过程会先保护正在读取的源检查点，避免恢复前备份的清理动作把源文件删掉；恢复完成后才按上限清理，并在返回文本里列出被清理的 ID。上限很小时，刚用过的源检查点也可能在这时被清理，而 `pre-restore` 备份会保留下来用于撤回。
- 检查点包含数据库的完整副本，可能含敏感业务数据。请像保护原数据库一样保护插件数据目录与备份；插件不加密静态快照。POSIX 系统上目录与快照尽量设为仅当前用户可读写的权限。
- 插件卸载不会删除已有快照；不再需要时可先备份后手工删除数据目录中的对应工作区子目录。

## 验证

在插件目录运行 `npm test`（等价于 `node --test test/*.test.mjs`，需要 Node 24+ 的 `node:sqlite`）。12 项测试覆盖：真实 SQLite 发现与忽略规则、WAL 下检查点／在线恢复／恢复前快照撤回、自动去重、损坏快照拒绝、保留上限与恢复时源检查点保护、部分覆盖提示、自动失败原因保留、删除已删库的重建、路径越界拒绝、超大数据库跳过、配置夹取、命令拼写错误、永久删除确认以及工具与斜杠命令共用同一套逻辑。

## 许可

MIT。图标为原创 SVG：SQLite 数据柱配一条回转箭头。
