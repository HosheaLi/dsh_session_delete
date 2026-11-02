# dsh-session-delete

给 DeepSeek Harness 侧栏的会话行加一个**删除**入口（菜单项 + 行内按钮 + 确认框），
真正删除该会话在本机的记录与文件。DSH 自带的能力只有“归档”（隐藏、可恢复），没有删除。

## 装了什么

| 落点 | 内容 |
|---|---|
| Host 半边 | `POST /api/session-delete/rpc`，方法 `deleteSession({ sessionId, dryRun? })` |
| `sidebar.workspaces.session.menu.item` | 会话行 “…” 菜单里的“删除会话”（order 500，归档 400 / 复制 Session ID 450 之后） |
| `sidebar.workspaces.session.row.action` | 行尾 hover 垃圾桶按钮（order 300） |
| `shell.overlay` | frame-wide 确认框（红色“永久删除”） |

## 删除范围

- `$DSH_HOME/sessions/<projectKey>/<sessionId>/` —— 会话目录（日志、锁）
- `$DSH_HOME/storages/session_projcache/sessions/<sessionId>.json` —— 投影缓存文档
- 归档 / 置顶集合里的该 id（`workspaceRegistry.unarchiveSession` / `unpinSession`）

**不删**：

- 附件（`attachments/v1/objects` 是内容寻址、可能被他会话共享）
- 工作区记录里的 `sessionIds`：registry 读路径会过滤已不存在的会话、下一次 mutation 时自行
  prune；绕开 registry 直接改 `workspace.json` 会被它内存里的 state 覆盖回去，所以不做
- 搜索索引：base 组合是 `path: ':memory:'` + `openAt: never`，不落盘。若你的 profile 把
  `session-query-sqlite` 改成持久化路径，删除后索引里的残行需要自行重建索引（未处理）

## 安全边界

- 会话 ID 形状校验（`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`）是路径安全边界：拒绝 `/`、`\`、
  `..` 一类输入，删除目标只会落在 `sessions/<project>/<sessionId>` 这一层。
- 运行中的会话、仍驻留内存（打开着）的会话拒绝删除：dispose 由持有它的 Agent fiber 控制，
  插件拆不掉；直接删文件会被正在跑的写句柄写回来。
- RPC 逐请求过宿主 `connection.requestRejection`（Host/Origin 反 DNS-rebinding + 浏览器
  会话鉴权），它不在时退化为“回环 Host + 同源 Origin”。
- 确认框默认焦点在“取消”，Escape 关闭；这是不可恢复操作。

## 删完之后 UI 为什么立刻消失

Host 删除后 `emit('api-session/removed', sessionId)`——这是 `api-remotes` 白名单里的转发
事件，浏览器端 SessionManager 收到后把该行从侧栏摘掉。持久化会话没有 `session/disposed`，
这是唯一能让列表即时刷新的既有通道。

## 已知限制

- 跨进程写锁：另一个进程正持有该会话的 `session.lock` 时，本插件看不到它（只能看本进程
  的 live Agent），删除会移除锁文件。单实例桌面 App 下不会遇到。
- 子会话（`origin: 'subagent'`）不跟随父会话删除；它们不在侧栏显示，可单独处理。
- 这是绕过 persistence seam 的直接文件删除。DSH 升级后如果会话目录布局或
  `api-session/removed` 转发白名单变化，需要同步调整（`lib/index.js` 里 `locateSessionDir`
  与 `sessionsRoot` 集中了布局假设）。

## 开发

```sh
node --test "test/**/*.test.js"
```

`test/index.test.js` 覆盖路径安全、前置闸门、删除范围、dryRun；`test/client.test.js` 覆盖
bundle 形状、三个 slot 注册参数、locale 字典注册与 RPC 协议面。
