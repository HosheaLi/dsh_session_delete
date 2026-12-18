# 事实基线（FACTS）

> 本文件只记录能从当前代码、测试与 DSH 运行时直接核对的结论，不写路线图与设想。
> 核对日期：2026-12-18；文档更新前的代码基线：`529a25a`；运行环境：DSH `0.3.0-rc.3`、Node `v26.13.0`。
> 代码与本文件冲突时以代码和测试为准，并同步修订本文件。

## 1. 包身份

| 项 | 值 |
|---|---|
| 包名 | `dsh-session-delete` |
| 版本 | `0.1.1` |
| 模块类型 | `"type": "module"` |
| 入口 | `lib/index.js` |
| License | MIT，`"private": true` |
| Node 要求 | `engines.node >= 22` |
| 运行依赖 | 无 |
| 构建步骤 | 无；`lib/` 是手写 JavaScript，直接作为发布产物 |
| 测试命令 | `npm test`（`node --test "test/**/*.test.js"`） |

### 导出面

- `.` → `lib/index.js`
- `./client` → `lib/client.js`
- `./locale/*.json` → `locale/*.json`
- `./icon` → `icon.svg`
- `./package.json`

主机入口 `lib/index.js` 具名导出：`apply`、`name`、`RPC_PATH`、`SESSION_ID_PATTERN`、`dshHomePath`、`queueFilePath`、`assertSessionId`、`sessionsRoot`、`locateSessionDir`、`projectionCachePath`、`sessionState`、`removeSessionData`、`cleanupRegistry`、`stopAndArchive`、`flushDeleteQueue`、`hideDeletedSessions`、`createDeleteSession`、`createMethods`、`registerRpcSurface`。

### 与 DSH 的接线

- `package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，patch 插入一行：`id: session-delete`、`name: dsh-session-delete`。
- `package.json` 的 `dsh.client`：`platform: "web"`，`inject: ["@deepseek-ai/dsh-client-ui-slots", "@deepseek-ai/dsh-client-ui-workspace"]`。
- 插件没有声明 `engines.dsh`，也没有 DSH `peerDependencies`：按 DSH 的版本规则，没有这两项时插件可在任意 DSH 版本加载。
- 运行时验证（DSH `0.3.0-rc.3`）：bundle 为 `enabled: true`，`include:session-delete` 为 `enabled: true, fiberPhase: "active"`；客户端三个 slot occupant 均为 `active: true`。
- 界面验证（DSH `0.3.0-rc.3`，无头 Chrome 走真实 UI）：删除 attached 会话后行消失；刷新页面后该会话不会回到「未分组」。
- 历史上按 DSH 0.2.2 的接口编写；本次只复核了 `0.3.0-rc.3`。

## 2. 目录与文件

```text
.
├── .gitignore
├── FACTS.md                    # 本文件
├── README.md                   # 中文说明
├── README.en.md                # 英文说明
├── cordis.patch.yml            # host 半边 bundle patch
├── icon.svg                    # 插件图标
├── lib/
│   ├── index.js                # host 半边
│   ├── client.js               # client 半边（手写 bundle）
│   └── queue.js                # 删除队列
├── locale/
│   ├── zh.json                 # 插件元数据（meta.title / meta.description）
│   └── en.json
├── scripts/
│   └── verify-session-gone.mjs # 只读核验脚本
└── test/
    ├── index.test.js
    ├── client.test.js
    ├── queue.test.js
    └── render.test.js
```

`.gitignore` 只忽略 `node_modules/`。

## 3. 功能与 UI

### 三个 slot

客户端在 `apply(ctx)` 中通过 `ctx.slots.inject(...)` + `ctx.slots.register(...)` 注册：

| Slot | id | order | locale | 组件 |
|---|---|---|---|---|
| `sidebar.workspaces.session.menu.item` | `session-delete` | 500 | `dsh-session-delete` | `DeleteSessionMenuItem` |
| `sidebar.workspaces.session.row.action` | `session-delete` | 300 | `dsh-session-delete` | `DeleteSessionRowButton` |
| `shell.overlay` | `session-delete.dialog` | 900 | `dsh-session-delete` | `DeleteSessionDialog` |

- 菜单项和行按钮自身不执行删除，只写入模块级 `pendingRequest`，由 `shell.overlay` 中的确认框消费。
- 确认框打开时先调用 `inspectSession`，再按状态显示文案与按钮。
- 默认焦点在“取消”；Escape 关闭；点击遮罩关闭；`deleting` 阶段禁用按钮。
- 完成 toast 停留 3600 ms。
- RPC 超时 20000 ms；使用 `fetch`，`credentials: "same-origin"`。
- 三个 slot 的组件都只 `require('react')` 平台种子；`react` 是唯一平台模块依赖。
- 运行时中英文字典内嵌在 `lib/client.js`，通过 `ctx.locale.register('dsh-session-delete', 'zh'/'en', dict)` 注册。
- `locale/zh.json` 与 `locale/en.json` 提供插件管理器的 `meta.title`、`meta.description`（结构为扁平字符串键）；运行时确认框文案不读取这两个文件。

### 交互流程

1. 用户点击会话行 “…” 菜单的“删除会话”或行尾垃圾桶按钮。
2. 确认框执行 `inspectSession({ sessionId })`；返回 `exists: false` 时显示“会话不存在或已被删除”。
3. `ready` 阶段按 `running` / `attached` 显示不同说明与主按钮：
   - cold：`永久删除`
   - attached + idle：`永久删除`，说明文件会延后清理
   - attached + running：`停止并删除`
4. 确认后调用 `deleteSession({ sessionId, stopActivity, title })`。
5. 回执 `mode: "deferred"` 显示“已移出列表；文件将在会话空闲或 DSH 重启后清理”，否则显示“会话已删除”。

## 4. 状态矩阵与删除语义

`sessionState(ctx, sessionId)` 返回：

- `attached`：`ctx.get('agents')?.get(sessionId) !== undefined` 或 `ctx.get('sessions')?.get(sessionId) !== undefined`
- `running`：`agent?.status === 'running'`
- `archived`：`workspaceRegistry.archivedSessionIds` 是否包含该 id

`deleteSession(args)` 的行为：

| 状态 | 归档/停止 | 队列 | 文件 | 返回值 |
|---|---|---|---|---|
| cold（无 live Agent/Session） | 不归档 | 先入队，随后立即移除 | 立即删除会话目录与投影缓存 | `mode: "immediate"` |
| attached + idle | `archiveSession(sessionId, { stopActivity: true })` | 保留 tombstone | 立即删除会话目录与投影缓存 | `mode: "immediate"` |
| attached + running，且调用方确认 `stopActivity: true` | `archiveSession(sessionId, { stopActivity: true })` | 保留 tombstone（`mode: "running"`） | 不立即删除，等待收敛阶段 | `mode: "deferred"`；立即 `emit('api-session/removed', id)` |
| attached + running，未确认停止且非 dryRun | — | — | — | 抛错：`该会话仍在运行。确认停止并删除后重试。` |

其他前置行为：

- `sessionId` 必须先通过 `assertSessionId`，否则抛错 `无效的会话 ID`。
- 会话既无持久化 `stat` 快照又找不到目录时抛错：`会话不存在或已被删除。`
- `dryRun: true` 只返回 `{ sessionId, dryRun: true, dir, cachePath, ...state }`，不归档、不入队、不删文件。
- `stopAndArchive`：未归档时调用 `workspaceRegistry.archiveSession(id, { stopActivity: true })`；已归档且仍在运行时优先 `ctx.parallel('workspace/session-stop', { sessionId })`，否则 `agent.cancel({ kind: 'user' })`；归档/停止失败只记日志，不阻塞后续删除。
- 立即删除路径在删除文件与清理 registry 后执行 `ctx.emit('api-session/removed', sessionId)`；running 的 deferred 路径在入队后立即 emit。
- `inspectSession` 返回 `{ sessionId, exists, attached, running, archived, directory, queued }`；`exists` 为 `snapshot || dir || attached || queued`，所以文件已删但 live 会话还在（队列有 tombstone）时仍算存在，可再点一次「永久删除」。

### 已删会话的列表过滤

- DSH 0.3.x 没有释放单个 Agent / live Session 的公开 API，删掉文件后会话仍在 `ctx.sessions` 里；`sessionQuery.listSessions` 会把 live 会话与持久化会话并列返回。
- `apply` 里用 `ctx.inject(['sessionQuery'], ...)` 调 `hideDeletedSessions`，包装这个服务的 `listSessions`，把本次运行删掉的 id 从结果里过滤掉（`session.list` 与 `session.search` 共用该来源）。
- 隐藏集 `hidden` 在 `apply` 闭环内：删除成功时写入，启动时也会把 `queue.json` 的 tombstone 灌入；进程退出后失效。`hideDeletedSessions` 返回撤销函数，按 `ctx.effect` 注册。
- 恢复路径：文件已删但 `attached` 或 `queued` 仍为 true 时，`inspectSession.exists` 仍为 true，`deleteSession` 也不再抛「不存在」而是重新广播移除。
- 若不包装：删除后刷新页面会再次调用 `session.list`，把已删会话加回「未分组」；再点删除时 `inspectSession` 只查文件，于是报「删除失败: 会话不存在或已被删除」，重试按钮（「永久删除」）只会重复同一次检查。

## 5. 删除范围与路径

路径解析使用 `DSH_HOME` 环境变量，缺省为 `~/.dsh`。

| 对象 | 路径 | 说明 |
|---|---|---|
| 会话根 | `sessionPersistence.root`（优先）否则 `$DSH_HOME/sessions` | 通过 `locateSessionDir` 扫描一层 project 目录定位 `<root>/<project>/<sessionId>` |
| 会话目录 | 上表定位结果 | `rm(dir, { recursive: true, force: true })` |
| 投影缓存 | `$DSH_HOME/storages/session_projcache/sessions/<sessionId>.json` | `rm(..., { force: true })` |
| 删除队列 | `$DSH_HOME/storages/session-delete/queue.json` | 见 §6 |
| 工作区记录 | `workspaceRegistry` 提供的方法 | `unarchiveSession`、`unpinSession`、遍历 `list()` 并对包含该 id 的 `workspace.detachSession(id)` |

明确**不删除**：

- 附件（内容寻址，可能被其他会话共享）
- 搜索索引（base 组合配置为 `:memory:` + `openAt: never`）
- 子会话（`origin: 'subagent'`）不跟随父会话级联删除

`scripts/verify-session-gone.mjs` 另外读取 `$DSH_HOME/storages/workspace.json`，核对：
`global.archivedSessionIds` 与 `tables.workspaces.*.sessionIds`。该路径对应 DSH 0.3.0-rc.3 的 workspace domain 单文件布局。

## 6. 删除队列（tombstone）

- 文件：`$DSH_HOME/storages/session-delete/queue.json`
- 结构：`{ "version": 1, "entries": [{ "sessionId", "mode", "title?", "queuedAt" }] }`
- `mode` 取值为 `cold` / `attached` / `running`，按删除时的状态写入。
- 同 `sessionId` 只保留一条；重复入队会刷新 `mode`/`title`/`queuedAt`。
- 写盘：先写同目录临时文件 `${file}.tmp-${pid}-${Date.now()}`，再 `rename` 原子替换；文件权限 `0600`。
- 读盘：文件不存在返回空数组；JSON 损坏或结构非法时记 warn 并返回空数组；过滤掉没有非空字符串 `sessionId` 的条目。
- 写操作内部串行，避免并发覆盖。
- 收敛触发：
  - `ctx.inject(['sessionPersistence'], ...)` 启动后清一次（原因 `startup`）
  - `agent/disposed`
  - `session/disposed`
  - `agent/status` 且 `payload.status === 'idle'`
- 同一时间只跑一轮 `flushDeleteQueue`；未结束时后续触发直接返回。
- 收敛时跳过仍在本次运行中 `attached` 的条目；唯一例外是 `entry.mode === 'running' && state.attached && !state.running && state.archived` 的条目，此时允许清理。
- 成功删除后从队列移除该 id；只有会话目录确实存在并被删掉（`receipt.removed`）时才重新 `emit('api-session/removed', id)`。

## 7. RPC 协议面

- 路由：`POST /api/session-delete/rpc`
- 请求体：`{ "method": string, "args": object }`，`Content-Type: application/json`
- 响应体：成功 `{ "ok": true, "value": ... }`；失败 `{ "ok": false, "error": string }`
- 方法：
  - `inspectSession({ sessionId })`
  - `deleteSession({ sessionId, stopActivity?, title?, dryRun? })`
- 请求体上限：16 KiB；超限返回 413。
- 非 POST 返回 405；Content-Type 非 `application/json` 返回 415；未知 method 返回 400；handler 抛错返回 200 + `{ ok: false, error }`；处理体异常返回 500。
- 注册方式：`webServer.register({ kind: 'exact', path: RPC_PATH, handler })`；`webServer` 不在时调用 `ctx.get('httpServer')`；启动时未就绪则监听 `internal/service` 并在 `webServer`/`httpServer` 出现后重试一次。
- 逐请求栅栏 `fence(headers)`：
  1. 若 `ctx.get('connection')?.requestRejection` 是函数，交给它判定；
  2. 否则 `localOnly`：Host 必须为 `localhost`、`[::1]` 或 `127.x.x.x`；若带 `Origin`，其 authority 必须与 Host 相同。
  3. 拒绝时写 401 或 403。
- 兼容性事实：DSH `0.3.0-rc.3` 已移除 `connection.requestRejection`，插件会走上述 `localOnly` 分支；新版 `webServer` 路由默认 `auth: 'required'`，会在进入 handler 前做宿主的连接鉴权。经 `trustedHosts`/非回环地址访问时，插件的 `localOnly` 仍会拒绝，删除 RPC 返回 403。

## 8. 安全边界

- 会话 ID 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`；首字符必须是字母数字，因此不会成为 `.` / `..`，也不含路径分隔符。
- 删除目标只可能是 `<sessionsRoot>/<一层 project 目录>/<sessionId>` 与会话 ID 对应的投影缓存文件。
- RPC 有逐请求 Host/Origin/鉴权栅栏（见 §7）。
- 队列文件权限 `0600`，写入使用原子替换。
- 仓库内未发现硬编码凭据；无 `.env`、`.credentials.yaml`、`*.secret.*`、`*.local.json`。
- 没有使用 `eval` 或等价动态执行；没有忽略 TLS 校验。

## 9. 测试

- 4 个测试文件，10 个 suite，65 个测试全部通过（Node `v26.13.0`）。
- `test/index.test.js`：ID 校验、路径工具、`sessionState`、`inspectSession`、`deleteSession` 状态矩阵、队列收敛、`cleanupRegistry`、`apply` 装配、`webServer` 晚就绪重试。
- `test/queue.test.js`：队列持久化、去重、损坏容错、原子写、串行写、remove no-op。
- `test/client.test.js`：bundle 形状、三个 slot 注册参数、locale 注册、RPC 参数/错误透传/非 JSON 响应、字典完整性。
- `test/render.test.js`：菜单项、行按钮、确认框各阶段渲染与 toast。
- 测试使用替身/fixture，不启动真实 DSH App，也不执行真实会话删除。
- 另做过一次临时 `DSH_HOME` + 无头 Chrome 的端到端验证（会话数据为副本）：cold 删除、attached 删除、删除后刷新、幽灵会话再次删除与列表过滤均符合预期。

## 10. 核验脚本

`node scripts/verify-session-gone.mjs <sessionId> [--json]`

- 只读检查四处：会话目录、投影缓存、删除队列、工作区归档集合与成员关系。
- 环境变量 `DSH_SESSIONS_ROOT` 可覆盖会话根目录（用于把 `root` 指向非默认位置）。
- 输出结论 `gone` 或 `residual`。
- 退出码：`0` 已彻底消失；`1` 仍有残留（重启 DSH 后队列可能再清理一次）；`2` 参数错误。

## 11. 已知限制与兼容风险

1. **跨进程写锁不可见**：另一个进程持有 `session.lock` 时，本插件只看本进程的 live Agent，仍可能删除锁文件；单实例桌面 App 下不会遇到。
2. **运行中删除是延后清理**：`mode: "running"` 的文件要等会话释放、收到 idle/disposed 事件或下次 DSH 启动；被删会话在“显示已归档”视图里可能短暂可见。
3. **队列触发可能合并**：清理进行中到达的新事件不会排队重跑，要等下一次事件或重启。
4. **子会话不级联**：`origin: 'subagent'` 的会话不会随父会话删除。
5. **附件与搜索索引不删**：附件按内容寻址共享；搜索索引在 base 组合中为内存库，不落盘。
6. **`sessionPersistence.root` 不是公开契约**：插件通过该属性读会话根；在 DSH `0.3.0-rc.3` 的 JSONL 后端中是 `private` 的 TypeScript 字段，运行时仍存在但升级后可能变化。
7. **`connection.requestRejection` 已在新版移除**：本机回环访问正常；非回环访问会被插件的 `localOnly` 拒绝。建议改用 `connection.admit({ headers, method, url, transport: 'http' }).rejection` 作为中间分支。
8. **没有 `engines.dsh`**：当前任意版本都加载；若声明支持范围，应使用当前运行版本作为下限，例如 `^0.3.0-rc.3`。
9. **直接绕过 persistence seam 删除文件**：DSH 升级若改变会话目录布局、`api-session/removed` 白名单、`workspace/session-stop` 语义或 `workspace.json` 布局，需要同步调整；布局假设集中在 `lib/index.js` 的 `sessionsRoot`/`locateSessionDir`/`projectionCachePath` 与 `scripts/verify-session-gone.mjs`。

10. **列表过滤是服务方法级包装**：`hideDeletedSessions` 依赖 `sessionQuery.listSessions` 仍存在且可写（DSH 0.3.0-rc.3 确认）。改名/改成只读时函数会警告并降级为不过滤，已删的 live 会话会重新出现在列表里。隐藏集只在单个进程内有效。

## 12. 运行时核对记录（2026-12-18）

- `Runtime.getVersion` → `0.3.0-rc.3`
- `list_bundles`：`dsh-session-delete`、`version: 0.1.1`、`source: link:/Users/lihaoxuan/HosheaLi/code/D05_dsh-session-delete`、`enabled: true`、`installed: true`
- `list_plugins`：`include:session-delete`、`enabled: true`、`fiberPhase: "active"`
- Client Slots：
  - `shell.overlay` occupant `session-delete.dialog`：`active: true`
  - `sidebar.workspaces.session.row.action` occupant `session-delete`：`active: true`
  - `sidebar.workspaces.session.menu.item` occupant `session-delete`：`active: true`
- 未带鉴权 POST `/api/session-delete/rpc` → `HTTP/1.1 401 Unauthorized`
- `npm test` → `tests 65`，`pass 65`，`fail 0`
- 桌面 App 于 2026-12-18 08:25 重启，加载 0.1.1；重启后 `storages/session-delete/queue.json` 的 `entries` 已被启动清理清空（0 条）

### 复现与修复的界面证据（2026-12-17，临时 DSH_HOME + 无头 Chrome，会话数据为副本）

- 修复前：删除 attached 会话后行立刻消失；刷新页面后「未分组」出现该会话，`session.list` 仍列出它（336 条），再点删除报「会话不存在或已被删除」。
- 修复后：同样的 attached 会话删除 → 刷新页面 →「未分组」不再出现；`session.list` 336 → 335 条。
- 修复后 `inspectSession` 对该幽灵会话返回 `exists: true, attached: true, directory: false, queued: true`；再次调用 `deleteSession` 返回 `mode: "immediate"`，不再报不存在。
- cold 会话删除回归：`mode: "immediate"`、`directoryRemoved: true`，列表同步减少 1 条。
