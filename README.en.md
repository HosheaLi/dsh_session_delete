# dsh-session-delete

Adds a **Delete session** action to DeepSeek Harness (DSH) sidebar session rows: a menu item, an inline button, and a state-aware confirmation dialog that actually removes the session's local records and files. DSH itself only offers archiving (hide and restore); it has no delete.

> Status: end-to-end verified in a real browser on DSH `0.3.0-rc.3` (delete → reload → no residue); `npm test` passes 65/65. See [FACTS.md](FACTS.md) for the full evidence-backed baseline.

[中文](README.md) | English | [Fact baseline](FACTS.md)

## Features

- **Delete session** in the sidebar session `…` menu (`sidebar.workspaces.session.menu.item`, order 500).
- A hover trash button at the end of each session row (`sidebar.workspaces.session.row.action`, order 300).
- A state-aware confirmation dialog (`shell.overlay`, order 900):
  - cold: a plain "Delete permanently";
  - attached + idle: explains that the row is removed now and files are cleaned up later;
  - attached + running: offers "Stop and delete", stopping work before removing the row.
- Chinese and English UI strings; focus starts on Cancel, Escape and overlay clicks close the dialog.
- A tombstone queue cleans up sessions that were still held in memory, after the session is released or DSH restarts.

## Install and enable

This package is not published to npm. Install it as a local DSH bundle (`link:`).

1. Get the repository (for example clone it to `~/code/D05_dsh-session-delete`).
2. Edit the profile's `package.json` (the desktop app uses `~/.dsh/profiles/desktop/package.json`):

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

   Keep the profile's existing bundles and dependencies; only append this entry.
3. Restart DSH (plugin composition happens once at startup). The Plugins page should list `dsh-session-delete`, and `include:session-delete` should be enabled.

## Why deletion is two-phase

In DSH, "opened" does not mean "running": once a session is opened, its Agent stays in memory until the process exits, and there is no public API to unload a single Agent (`AgentHandle.dispose()` is available only to the owner that created it). The plugin cannot safely close a write handle that is still held, so deletion has two phases:

1. **Immediate phase**: archive/stop (using `archiveSession({ stopActivity: true })` when not archived) → remove from the list → delete files when possible.
2. **Convergence phase**: write the session id to the deletion queue (tombstone); when the session is released or DSH restarts, delete again and clear the entry.

## Behavior (state matrix)

| Session state | What clicking Delete does |
|---|---|
| cold (never opened in this run) | No archive; delete files + clean workspace records + remove from the list; the queue entry is written then immediately removed |
| attached + idle (opened before, conversation finished) | Archive/hide → delete files immediately → remove from the list; keep the queue entry as a fallback |
| attached + running (still executing) | Dialog shows "Stop and delete" → archive and stop work → remove from the list; files are cleaned up once idle or after restart |

- "Running" is decided by `agent.status === 'running'`, not by whether an Agent exists.
- Stopping uses the official path: `archiveSession({ stopActivity: true })` when not yet archived; when already archived, `ctx.parallel('workspace/session-stop', { sessionId })`, falling back to `agent.cancel({ kind: 'user' })`.
- Immediate list refresh uses `emit('api-session/removed', sessionId)`, a forwarded event on the `api-remotes` allowlist.
- DSH 0.3.x exposes no public API to release a live Session; the result of `sessionQuery.listSessions` is filtered by the ids deleted in this run (`hideDeletedSessions`), otherwise a reload's `session.list` puts the deleted session back under "Ungrouped". A deleted session that is still live reports `exists: true` from `inspectSession`, so "Delete permanently" can remove it from the list again.

## What is deleted

**Deleted:**

- `$DSH_HOME/sessions/<projectKey>/<sessionId>/` — the session directory (logs, locks, etc.)
- `$DSH_HOME/storages/session_projcache/sessions/<sessionId>.json` — projection cache
- The matching tombstone in `$DSH_HOME/storages/session-delete/queue.json`
- The id in the workspace archive set, pin set, and workspace membership lists (via `workspaceRegistry`: `unarchiveSession` / `unpinSession` / `workspace.detachSession`)

**Not deleted:**

- Attachments (content-addressed and possibly shared by other sessions)
- Search index (the base composition uses `:memory:` + `openAt: never`, so it is not on disk)
- Subagent sessions (`origin: 'subagent'`) are not cascaded from the parent session

## Security boundary

- Session id validation: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`. The first character must be alphanumeric, so `.`/`..` and path separators are impossible.
- The RPC route is an exact `POST /api/session-delete/rpc`; the body limit is 16 KiB; only `application/json` is accepted.
- Per-request fence: prefers the host's `connection.requestRejection`; when absent it falls back to a loopback Host (`localhost`/`[::1]`/`127.x.x.x`) plus same-origin Origin check.
- In DSH `0.3.0-rc.3`, WebServer routes require authentication by default and the host admits the connection before the plugin handler runs.
- The confirmation dialog focuses Cancel, and Escape or a backdrop click closes it; deletion is irreversible.
- The queue file is written with mode `0600` using a temporary file + atomic rename.

## Verification script

```sh
node scripts/verify-session-gone.mjs <sessionId>          # human-readable
node scripts/verify-session-gone.mjs <sessionId> --json   # machine-readable
```

The script is read-only and checks four places: the session directory, projection cache, deletion queue, and workspace archive/membership records. Exit codes: `0` fully gone; `1` residual data remains (the queue retries after a DSH restart); `2` invalid arguments. Set `DSH_SESSIONS_ROOT` to override the session root when it is not the default.

## Compatibility and known limitations

- Runtime verified: DSH `0.3.0-rc.3`. The plugin was originally written against DSH 0.2.2 interfaces; 0.2.x was not re-tested here.
- There is no `engines.dsh` and no DSH `peerDependencies`, so DSH will try to load the plugin on any version. If you later declare a supported range, use the running version as the lower bound (for example `^0.3.0-rc.3`).
- **Known compatibility gap**: DSH `0.3.0-rc.3` removed `connection.requestRejection`. The plugin falls back to its `localOnly` check: local desktop loopback access works, but deletion RPC requests through `trustedHosts`, a LAN IP, or any non-loopback Host are rejected with 403. Migrating to `connection.admit({ headers, method, url, transport: 'http' }).rejection` is recommended.
- Cross-process write locks are invisible: if another process holds `session.lock`, the plugin only sees live Agents in this process and may still remove the lock file.
- Deletion of a running session is deferred: the removed session may briefly appear in the "show archived" view; a cleanup trigger arriving during an in-flight flush is not queued for a rerun and waits for the next event or restart.
- The plugin deletes files outside the persistence seam: a DSH upgrade that changes the session directory layout, the `api-session/removed` allowlist, `workspace/session-stop` semantics, or the `workspace.json` layout requires matching changes.
- The list filter depends on the `sessionQuery.listSessions` service method (shared by `session.list` and `session.search`). If it is renamed or made non-writable, `hideDeletedSessions` warns and degrades to no filtering; the hidden set lives for one process, and a restart finishes cleanup from the startup queue flush. See [FACTS.md](FACTS.md) for details and risks.

## Development

```sh
npm test
```

- Node.js >= 22 (DSH 0.3.0 itself requires Node 24.22.3+ or 26.13.1+).
- No third-party runtime dependencies and no build step; `lib/` is hand-written JavaScript.
- Tests cover: host path safety and the delete state matrix, queue persistence and serialized writes, client bundle/slot/RPC contracts, and confirmation dialog rendering.
- Tests use stubs and fixtures; they do not start a real DSH App or perform real deletions.

## Documentation

- [FACTS.md](FACTS.md): the fact baseline verified from code, tests, and the DSH 0.3.0-rc.3 runtime (paths, protocol, state machine, limits, verification record).
- [CHANGELOG.md](CHANGELOG.md): release notes.
- [README.md](README.md): Chinese README.

## License

MIT
