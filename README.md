# dsh-session-delete

给 DeepSeek Harness 侧栏的会话行加一个**删除**入口（菜单项 + 行内按钮 + 状态感知的确认框），
真正删除该会话在本机的记录与文件。DSH 自带的能力只有“归档”（隐藏、可恢复），没有删除。

## 为什么删除要分两段

DSH 里“打开过”不等于“正在运行”：会话一经打开，它的 Agent 就常驻内存直到进程退出。
而且 0.2.2 没有卸载单个 Agent 的公开 API —— `agents.resume()` 返回的 `AgentHandle`
带 `dispose()`，但 session controller 只取了 `.agent`，把 handle 丢掉了；Agent 生命周期
的 owner 是常驻的 ctx。所以插件无法在本次运行中安全地关掉一个会话的写句柄。

因此删除是**两阶段**：点击立即生效（列表移除、状态收紧），文件在安全时机真正清理。

## 行为（状态矩阵）

| 会话状态 | 点击删除后 |
|---|---|
| cold（没在本次运行打开过） | 立即删文件 + 清工作区记录 + 从列表移除 |
| attached + idle（打开过、对话已结束） | 归档隐藏 → 立即删文件 → 从列表移除；队列兜底防复活 |
| attached + running（仍在执行） | 确认框显示“停止并删除” → 归档并停止工作 → 从列表移除，文件等会话空闲/重启后清理 |

- **不再误判“运行中”**：判据是 `agent.status === 'running'`，不是“Agent 是否存在”。
- **停止走官方链**：未归档时 `archiveSession({ stopActivity: true })`（先写归档集合让
  ArchivedSessionGate 就位，再让各 provider 停止 turn/jobs/subagent/提醒）；已归档时显式
  走 `workspace/session-stop`。
- **队列收敛**：被删除的 id 记入 `$DSH_HOME/storages/session-delete/queue.json`。插件在
  `agent/disposed` / `session/disposed` / `agent/status → idle` 以及下次 DSH 启动时重跑清理，
  保证已删除的会话不会被写句柄“复活”。

删除范围：

- `$DSH_HOME/sessions/<projectKey>/<sessionId>/` —— 会话目录（日志、锁）
- `$DSH_HOME/storages/session_projcache/sessions/<sessionId>.json` —— 投影缓存文档
- 归档集合、置顶集合、工作区成员列表里的该 id（`unarchiveSession` / `unpinSession` /
  `Workspace.detachSession`）

**不删**：附件（内容寻址、可能被其他会话共享）；搜索索引（base 组合是 `:memory: +
openAt: never`，不落盘；若你的 profile 改成持久化索引，需要自行重建）。

## 删完之后 UI 为什么立刻消失

Host 删除后 `emit('api-session/removed', sessionId)`——这是 `api-remotes` 白名单里的转发
事件，浏览器端 SessionManager 收到后把该行从侧栏摘掉。持久化会话没有 `session/disposed`，
这是唯一能让列表即时刷新的既有通道。

## 确认框与提示

- 打开时先 `inspectSession` 查状态，文案与按钮随状态变化（普通删除 / “停止并删除”）。
- 完成提示：立即删除 → “会话已删除”；延后清理 → “已移出列表；文件将在会话空闲或
  DSH 重启后清理”。
- 失败时保留对话框并显示原因（例如会话已被删除、仍在运行需要确认停止）。

## 安全边界

- 会话 ID 形状校验（`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`）是路径安全边界：删除目标只可能
  落在 `sessions/<project>/<sessionId>` 这一层。
- RPC 逐请求过宿主 `connection.requestRejection`（Host/Origin 反 DNS-rebinding + 浏览器
  会话鉴权），它不在时退化为“回环 Host + 同源 Origin”。
- 确认框默认焦点在“取消”，Escape 关闭；这是不可恢复操作。

## 核验脚本

```sh
node scripts/verify-session-gone.mjs <sessionId>          # 人读
node scripts/verify-session-gone.mjs <sessionId> --json   # 机器读
```

检查四处：会话目录、投影缓存、删除队列、工作区记录。退出码 `0` = 已彻底消失，
`1` = 仍有残留（重启 DSH 后队列会再清理一次），`2` = 参数错误。

## 已知限制

- **跨进程写锁**：另一个进程正持有该会话的 `session.lock` 时，本插件看不到它（只能看本进程
  的 live Agent），删除会移除锁文件。单实例桌面 App 下不会遇到。
- **子会话**（`origin: 'subagent'`）不跟随父会话删除；它们不在侧栏显示，可单独处理。
- 这是绕过 persistence seam 的直接文件删除。DSH 升级后如果会话目录布局、
  `api-session/removed` 转发白名单或 `workspace/session-stop` 语义变化，需要同步调整：
  布局假设集中在 `locateSessionDir` / `sessionsRoot`，生命周期假设集中在 `stopAndArchive`。
- 队列里“仍被占用”的条目：运行中删除的会话在它停止并归档后会通过 `agent/status → idle`
  清一次；仍 attached 的条目要等会话释放或下次启动才清。被删会话在“显示已归档”视图里
  可能短暂可见（默认视图不可见）。

## 开发

```sh
node --test "test/**/*.test.js"
```

- `test/index.test.js`：路径安全、`sessionState` 状态矩阵、`deleteSession` 各分支、队列收敛、
  注册表清理
- `test/queue.test.js`：队列持久化、去重、损坏容错、原子写、串行写
- `test/client.test.js`：bundle 形状、三个 slot 注册参数、RPC 协议面、字典完整性
- `test/render.test.js`：确认框 checking/ready/failed/toast 各阶段的渲染契约
