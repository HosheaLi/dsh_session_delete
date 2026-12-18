# dsh-session-delete

给 DeepSeek Harness（DSH）侧栏会话行加一个**删除会话**入口：菜单项、行内按钮与状态感知的确认框，并真正删除该会话在本机的记录与文件。DSH 自带的能力只有“归档”（隐藏、可恢复），没有删除。

> 状态：已在 DSH `0.3.0-rc.3` 上做真实浏览器端到端验证（删除 → 刷新 → 无残留）；`npm test` 65 项全部通过。逐项事实与证据见 [FACTS.md](FACTS.md)。

中文 | [English](README.en.md) | [事实基线](FACTS.md)

## 功能

- 侧栏会话 “…” 菜单中的“删除会话”（`sidebar.workspaces.session.menu.item`，order 500）。
- 会话行尾的 hover 垃圾桶按钮（`sidebar.workspaces.session.row.action`，order 300）。
- 状态感知的确认框（`shell.overlay`，order 900）：
  - cold：普通“永久删除”；
  - attached + idle：说明会先移出列表、文件延后清理；
  - attached + running：显示“停止并删除”，确认后先停止工作再移出列表。
- 中英文界面文案；默认焦点在“取消”，支持 Escape 与点击遮罩关闭。
- 删除队列（tombstone）在会话释放或 DSH 重启后补删，避免被残留写句柄写回。

## 安装与启用

本包当前没有发布到 npm，按 DSH 的本地 bundle（`link:`）方式接入 profile。

1. 取得本仓库（例如克隆到 `~/code/D05_dsh-session-delete`）。
2. 编辑所用 profile 的 `package.json`（桌面 App 默认是 `~/.dsh/profiles/desktop/package.json`）：

   ```json
   {
     "dependencies": {
       "dsh-session-delete": "link:/absolute/path/to/D05_dsh-session-delete"
     },
     "dsh": {
       "profile": {
         "bundles": [
           "@deepseek-ai/dsh-base",
           "@deepseek-ai/dsh-web-app",
           "@deepseek-ai/dsh-desktop-host",
           "dsh-session-delete"
         ]
       }
     }
   }
   ```

   保留该 profile 已有的其他 bundle 与依赖，只在原有内容上追加。
3. 重启 DSH（插件装配只在启动时执行一次）。在插件管理页应能看到 `dsh-session-delete`，并确认 `include:session-delete` 为启用状态。

## 为什么是两阶段删除

DSH 里“打开过”不等于“正在运行”：会话一经打开，它的 Agent 会常驻内存直到进程退出，而且当前没有卸载单个 Agent 的公开 API（`AgentHandle.dispose()` 只暴露给创建该 Agent 的 owner）。插件无法在本次运行中安全关掉一个仍被占用的写句柄，因此删除分两段：

1. **立即阶段**：归档/停止（未归档时用 `archiveSession({ stopActivity: true })`）→ 从列表移除 → 能删就删文件；
2. **收敛阶段**：把会话 id 写入删除队列（tombstone），等会话真正释放或下次 DSH 启动时再删一次并清队列。

## 行为（状态矩阵）

| 会话状态 | 点击删除后 |
|---|---|
| cold（没在本次运行打开过） | 不归档；立即删文件 + 清工作区记录 + 从列表移除；队列写入后立即移除 |
| attached + idle（打开过、对话已结束） | 归档隐藏 → 立即删文件 → 从列表移除；队列保留作兜底 |
| attached + running（仍在执行） | 确认框显示“停止并删除” → 归档并停止工作 → 从列表移除，文件等会话空闲或重启后清理 |

- 判断“运行中”的依据是 `agent.status === 'running'`，不是“Agent 是否存在”。
- 停止走官方链路：未归档时使用 `archiveSession({ stopActivity: true })`；已归档时优先 `ctx.parallel('workspace/session-stop', { sessionId })`，退化时调用 `agent.cancel({ kind: 'user' })`。
- 列表即时刷新通过 `emit('api-session/removed', sessionId)`，这是 `api-remotes` 白名单中的转发事件。
- DSH 0.3.x 没有释放 live Session 的公开 API；`sessionQuery.listSessions` 的返回会按「本次运行已删除」集合过滤（`hideDeletedSessions`），否则刷新页面触发 `session.list` 会把已删会话重新加进「未分组」。已删但仍在内存中的会话，`inspectSession` 仍返回 `exists: true`，可以再次「永久删除」把它重新移出列表。

## 删除范围

**删除：**

- `$DSH_HOME/sessions/<projectKey>/<sessionId>/`（日志、锁等会话目录）
- `$DSH_HOME/storages/session_projcache/sessions/<sessionId>.json`（投影缓存）
- `$DSH_HOME/storages/session-delete/queue.json` 中的对应 tombstone
- 工作区归档集合、置顶集合与工作区成员列表中的该 id（通过 `workspaceRegistry` 的 `unarchiveSession` / `unpinSession` / `workspace.detachSession`）

**不删除：**

- 附件（内容寻址，可能被其他会话共享）
- 搜索索引（base 组合为 `:memory:` + `openAt: never`，不落盘）
- 子会话（`origin: 'subagent'`）不随父会话级联删除

## 安全边界

- 会话 ID 形状校验：`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`。首字符必须是字母数字，因此不可能是 `.`/`..`，也不含路径分隔符。
- RPC 路由为精确匹配的 `POST /api/session-delete/rpc`；请求体上限 16 KiB；只接受 `application/json`。
- 逐请求栅栏：优先使用宿主 `connection.requestRejection`；不存在时退化为回环 Host（`localhost`/`[::1]`/`127.x.x.x`）+ 同源 Origin 检查。
- DSH `0.3.0-rc.3` 的 WebServer 路由默认要求鉴权，会在进入插件 handler 前做连接鉴权。
- 确认框默认焦点在“取消”，Escape 或点击遮罩关闭；这是不可恢复操作。
- 队列文件权限为 `0600`，写盘使用临时文件 + rename 原子替换。

## 核验脚本

```sh
node scripts/verify-session-gone.mjs <sessionId>          # 人读
node scripts/verify-session-gone.mjs <sessionId> --json   # 机器读
```

脚本只读检查四处：会话目录、投影缓存、删除队列、工作区归档集合与成员关系。退出码：`0` 已彻底消失；`1` 仍有残留（重启 DSH 后队列会再清理一次）；`2` 参数错误。会话根被改到非默认位置时可用 `DSH_SESSIONS_ROOT` 覆盖。

## 兼容性与已知限制

- 运行时验证版本：DSH `0.3.0-rc.3`。插件最初按 DSH 0.2.2 的接口编写，本次未复测 0.2.x。
- 包内没有 `engines.dsh` 和 DSH `peerDependencies`；按 DSH 规则，任意版本都会尝试加载。若后续要声明支持范围，应使用当前运行版本作为下限（例如 `^0.3.0-rc.3`）。
- **已知兼容差异**：DSH `0.3.0-rc.3` 已移除 `connection.requestRejection`。插件会降级到 `localOnly` 检查；本机桌面回环访问正常，但经 `trustedHosts`、LAN IP 或非回环主机访问时，删除 RPC 会被 403 拒绝。建议迁移到 `connection.admit({ headers, method, url, transport: 'http' }).rejection`。
- 跨进程写锁不可见：另一个进程持有 `session.lock` 时插件只看本进程的 live Agent，仍可能删除锁文件。
- 运行中删除是延后清理：被删会话在“显示已归档”视图里可能短暂可见；队列触发在清理进行中到达时不会排队重跑，要等下一次事件或重启。
- 直接绕过 persistence seam 删除文件：DSH 升级若改变会话目录布局、`api-session/removed` 白名单、`workspace/session-stop` 语义或 `workspace.json` 布局，需要同步调整。
- 列表过滤依赖 `sessionQuery.listSessions` 这个服务方法（`session.list` 与 `session.search` 共用）。若它改名或改成不可写，`hideDeletedSessions` 会告警并退化为不过滤；隐藏集在进程内，重启后由启动清队列收尾。更多细节与风险见 [FACTS.md](FACTS.md)。

## 开发

```sh
npm test
```

- Node.js >= 22（DSH 0.3.0 自身要求 Node 24.22.3+ 或 26.13.1+）。
- 无第三方运行依赖，无构建步骤；`lib/` 为手写 JavaScript。
- 测试覆盖：host 路径安全与删除状态矩阵、队列持久化与串行写、client bundle/slot/RPC 契约、确认框渲染。
- 测试使用替身与 fixture，不启动真实 DSH App，也不做真实删除。

## 文档

- [FACTS.md](FACTS.md)：从代码、测试与 DSH 0.3.0-rc.3 运行时核对出的事实基线（路径、协议、状态机、限制、验证记录）。
- [CHANGELOG.md](CHANGELOG.md)：版本更新日志。
- [README.en.md](README.en.md)：English README。

## License

MIT
