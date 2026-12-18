# 更新日志

## 0.1.1 — 2026-12-18

### 修复

- 修复 DSH 0.3.x 下删除会话后刷新页面，会话重新出现在「未分组」、再次删除提示「会话不存在或已被删除」的问题。
  - `sessionQuery.listSessions` 的结果按本次运行已删除的 id 过滤（`hideDeletedSessions`），`session.list` 与 `session.search` 都不再返回它们。
  - 文件已删但 live 会话还在时，`inspectSession` 的 `exists` 仍为 `true`，可再次「永久删除」把它重新移出列表。
- 文档同步到 DSH `0.3.0-rc.3` 的运行时验证记录。

## 0.1.0 — 2026-11-17

- 初始版本：侧栏会话「删除会话」入口（菜单项 + 行内按钮 + 确认框）、两阶段删除（归档/停止 → 删除 → 队列收敛）与删除队列 tombstone。
