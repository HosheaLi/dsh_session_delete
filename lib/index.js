/**
 * dsh-session-delete —— host 半边。
 *
 * DSH 内置只有“归档”（隐藏、可恢复），没有删除入口：
 * `@deepseek-ai/dsh-session-persistence-jsonl` 的 README 明确写着
 * “Nothing deletes session files … the seam has no deletion API”。本插件补上这个动作。
 *
 * ## 为什么删除要分两段
 *
 * DSH 里“打开过”不等于“正在运行”：会话一经打开，它的 Agent 就常驻内存，直到进程退出。
 * 而且当前 DSH 没有卸载单个 Agent 的公开 API —— `agents.resume()` 返回的 `AgentHandle`
 * 带 `dispose()`，但 session controller 只取了 `.agent`，把 handle 丢掉了；Agent 生命周期
 * 的 owner 是常驻的 ctx。因此插件无法在本次运行中安全地关掉一个会话的写句柄。
 *
 * 直接删文件的后果是：写句柄仍可能在后续写入（被调度的唤醒、退出前的 flush）时把会话
 * 写回来。所以删除做成**两阶段**：
 *
 *  1. **立即阶段**：归档（顺手停掉运行中的工作，并让 ArchivedSessionGate 挡住后续 step）
 *     → 从侧栏列表移除 → 能删就删文件；
 *  2. **收敛阶段**：把 id 记进删除队列（tombstone）。该会话真正释放后，或下次 DSH 启动
 *     时，再删一次并清掉队列项，保证已删除的会话不会复活。
 *
 * 状态矩阵（`deleteSession`）：
 *
 * | 会话状态 | 行为 |
 * |---|---|
 * | cold（无 Agent / 无 live Session） | 归档跳过 → 立即删文件 → 不留队列 |
 * | attached + idle | 归档 → 立即删文件 → 留队列兜底（写句柄可能重建） |
 * | attached + running | 归档并停止 → 立即从列表移除 → 文件延后到空闲/重启时删 |
 *
 * 删除范围里除会话目录与投影缓存外，还会 `detachSession` 掉工作区归属（`Workspace.detachSession` 是公开 API），
 * 这样侧栏分组不会残留一个幽灵 id。
 *
 * ## 通信面
 *
 * `POST /api/session-delete/rpc`，逐请求过 `connection.requestRejection` 栅栏：exact 路由
 * 优先于 Connection 已鉴权的 `/api` 前缀表，所以鉴权必须在每个请求里做。
 *
 * 删除完成后 `emit('api-session/removed', sessionId)`：这是 api-remotes 白名单里的转发
 * 事件，客户端 SessionManager 收到后把该行从侧栏摘掉 —— 持久化会话没有 `session/disposed`，
 * 这是唯一能让列表即时刷新的既有通道。
 *
 * @module dsh-session-delete
 */

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readdir, rm, stat } from 'node:fs/promises';

import { createDeleteQueue } from './queue.js';

/** RPC 路由路径（位于 Connection 的 `/api` 前缀之下）。 */
export const RPC_PATH = '/api/session-delete/rpc';

/** 请求体上限：只传一个 sessionId，16 KiB 足够。 */
const MAX_BODY_BYTES = 16 * 1024;

/**
 * 允许的会话 ID 形状。它会被当作**路径段**使用，所以这里同时是路径安全边界：
 * 只允许字母数字开头、由 `[A-Za-z0-9._-]` 组成，长度 1..128 —— 不含 `/`、`\`、`~`，
 * 也不可能是 `.` / `..`（首字符必须是字母数字）。
 * 覆盖 DSH 的两种形态：`session-<uuid>` 与裸 `<uuid>`（子会话）。
 */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 覆盖 DSH home 的环境变量，与 `@deepseek-ai/dsh-home-paths` 同一约定。 */
const DSH_HOME_ENV = 'DSH_HOME';

/**
 * 解析 DSH home 下的路径：显式环境变量优先，否则 `~/.dsh`。
 * @param segments - home 之后的路段。
 * @returns 绝对路径。
 */
export function dshHomePath(...segments) {
  const configured = process.env[DSH_HOME_ENV];
  const home = typeof configured === 'string' && configured !== '' ? resolve(configured) : join(homedir(), '.dsh');
  return join(home, ...segments);
}

/**
 * 删除队列文档的默认位置。
 * @returns 绝对路径。
 */
export function queueFilePath() {
  return dshHomePath('storages', 'session-delete', 'queue.json');
}

/**
 * 校验并归一化 RPC 传入的 sessionId。
 * @param value - 原始入参。
 * @returns 合法的 id。
 * @throws 形状不合法时抛错（消息会原样显示在确认框里）。
 */
export function assertSessionId(value) {
  if (typeof value !== 'string' || !SESSION_ID_PATTERN.test(value)) {
    throw new Error('无效的会话 ID');
  }
  return value;
}

/**
 * 会话持久化根目录。
 *
 * 优先读 JSONL 后端实例上的 `root`（它由 base patch 的
 * `root: dshHomePath('sessions')` 解析而来，可能被 profile patch 改到别处），
 * 读不到时回落到 `$DSH_HOME/sessions`。
 * @param ctx - host 插件上下文。
 * @returns 绝对路径。
 */
export function sessionsRoot(ctx) {
  const persistence = ctx.get('sessionPersistence');
  const root = persistence?.root;
  if (typeof root === 'string' && root !== '') return resolve(root);
  return dshHomePath('sessions');
}

/**
 * 在 `<root>/<projectKey>/<sessionId>` 里定位一个会话目录。
 *
 * 不重算 projectKey（那套编码有分隔符折叠与 251 字符截断，重写一遍等于复制一份会漂移的
 * 规则）：直接扫根目录下一层，找哪个 project 目录里真有这个会话。会话目录数量是用户量级，
 * 一次删除扫一遍完全够。
 * @param root - 会话持久化根目录。
 * @param sessionId - 已校验的会话 ID。
 * @returns 会话目录绝对路径；不存在时 `undefined`。
 */
export async function locateSessionDir(root, sessionId) {
  const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (error?.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (entry.isDirectory() !== true) continue;
    const candidate = join(root, entry.name, sessionId);
    const info = await stat(candidate).catch(() => undefined);
    if (info?.isDirectory() === true) return candidate;
  }
  return undefined;
}

/**
 * 该会话的投影缓存文档路径（storage-json 的 per-record 布局）。
 * @param sessionId - 已校验的会话 ID。
 * @returns 绝对路径；文件不存在时删除是 no-op。
 */
export function projectionCachePath(sessionId) {
  return dshHomePath('storages', 'session_projcache', 'sessions', `${sessionId}.json`);
}

/**
 * 读取一个会话在**当前进程**里的生命周期状态。
 *
 * 注意：`attached` 只表示“本次运行打开过它”（Agent 常驻），**不代表正在执行**；
 * 真正的执行判据是 `running`（`agent.status === 'running'`）。
 * @param ctx - host 插件上下文。
 * @param sessionId - 已校验的会话 ID。
 * @returns `{ attached, running, archived }`。
 */
export function sessionState(ctx, sessionId) {
  const agent = ctx.get('agents')?.get?.(sessionId);
  const live = ctx.get('sessions')?.get?.(sessionId);
  const archivedIds = ctx.get('workspaceRegistry')?.archivedSessionIds;
  return {
    attached: agent !== undefined || live !== undefined,
    running: agent?.status === 'running',
    archived: Array.isArray(archivedIds) ? archivedIds.includes(sessionId) : false,
  };
}

/**
 * 删掉一个会话在本机的文件（幂等）。
 * @param options - 依赖。
 * @param options.ctx - host 插件上下文。
 * @param options.sessionId - 已校验的会话 ID。
 * @returns `{ removed, dir?, cachePath }`；`removed` 表示会话目录确实存在并被删掉。
 */
export async function removeSessionData({ ctx, sessionId }) {
  const root = sessionsRoot(ctx);
  const dir = await locateSessionDir(root, sessionId);
  const cachePath = projectionCachePath(sessionId);
  let removed = false;
  if (dir !== undefined) {
    await rm(dir, { recursive: true, force: true });
    removed = true;
  }
  await rm(cachePath, { force: true });
  return { removed, dir, cachePath };
}

/**
 * 把会话从工作区的各种持久集合里摘干净：归档集合、置顶集合、工作区成员列表。
 *
 * 三者都是“id 集合”，删除后留着就是幽灵条目；`Workspace.detachSession` 是公开
 * API，直接用它比等 registry 惰性 prune 更干净。全部是幂等操作，未命中即 no-op。
 * @param options - 依赖。
 * @param options.ctx - host 插件上下文。
 * @param options.sessionId - 已校验的会话 ID。
 */
export async function cleanupRegistry({ ctx, sessionId }) {
  const registry = ctx.get('workspaceRegistry');
  if (registry === undefined) return;
  /** 执行一个可能同步抛错、可能返回 Promise 的操作，失败一律吞成 undefined。 */
  const settle = (operation) => {
    try {
      return Promise.resolve(operation()).then(
        () => undefined,
        () => undefined,
      );
    } catch {
      return Promise.resolve(undefined);
    }
  };
  await Promise.allSettled([
    typeof registry.unarchiveSession === 'function' ? settle(() => registry.unarchiveSession(sessionId)) : undefined,
    typeof registry.unpinSession === 'function' ? settle(() => registry.unpinSession(sessionId)) : undefined,
  ]);
  if (typeof registry.list !== 'function') return;
  for (const workspace of registry.list()) {
    if (Array.isArray(workspace?.sessionIds) !== true || !workspace.sessionIds.includes(sessionId)) continue;
    if (typeof workspace.detachSession !== 'function') continue;
    await settle(() => workspace.detachSession(sessionId));
  }
}

/**
 * 归档并停止该会话的工作。
 *
 * - 未归档：走官方 `archiveSession({ stopActivity: true })` —— 先写归档集合（gate 就位），
 *   再询问各 provider 停止工作（turn / jobs / subagent / schedule）。
 * - 已归档：`archiveSession` 对已归档 id 直接返回、不会停止，所以这里显式走
 *   `workspace/session-stop`。
 * @param options - 依赖。
 * @param options.ctx - host 插件上下文。
 * @param options.sessionId - 已校验的会话 ID。
 * @param options.state - {@link sessionState} 的结果。
 * @param options.logger - 可选 logger。
 */
export async function stopAndArchive({ ctx, sessionId, state, logger }) {
  const registry = ctx.get('workspaceRegistry');
  if (registry === undefined) return { archived: state.archived, stopped: false };
  if (!state.archived) {
    try {
      await registry.archiveSession(sessionId, { stopActivity: true });
      return { archived: true, stopped: state.running };
    } catch (error) {
      // 归档失败不该挡住删除本身：列表移除与文件清理仍要继续。
      logger?.warn?.(`session-delete: 归档会话 ${sessionId} 失败：${String(error?.message ?? error)}`);
      return { archived: false, stopped: false };
    }
  }
  if (!state.running) return { archived: true, stopped: false };
  try {
    if (typeof ctx.parallel === 'function') await ctx.parallel('workspace/session-stop', { sessionId });
    else ctx.get('agents')?.get?.(sessionId)?.cancel?.({ kind: 'user' });
    return { archived: true, stopped: true };
  } catch (error) {
    logger?.warn?.(`session-delete: 停止会话 ${sessionId} 失败：${String(error?.message ?? error)}`);
    return { archived: true, stopped: false };
  }
}

/**
 * 收敛阶段：删除队列里所有**已不再被占用**的会话。
 *
 * 本次运行里仍 attached 的条目原样保留（写句柄还在，删了可能被重建）；等它们真正释放
 * （`agent/disposed` / `session/disposed` / 下次启动）再处理。
 * @param options - 依赖。
 * @param options.ctx - host 插件上下文。
 * @param options.queue - 删除队列句柄。
 * @param options.logger - 可选 logger。
 * @returns `{ removed, skipped }` 统计。
 */
export async function flushDeleteQueue({ ctx, queue, logger }) {
  const entries = await queue.list();
  if (entries.length === 0) return { removed: 0, skipped: 0 };
  let removed = 0;
  let skipped = 0;
  for (const entry of entries) {
    const sessionId = entry?.sessionId;
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
      await queue.remove(entry?.sessionId).catch(() => {});
      skipped += 1;
      continue;
    }
    const state = sessionState(ctx, sessionId);
    // 仍被本次运行占用时默认跳过（写句柄可能重建文件）。唯一例外：删除时还在运行、
    // 现在已停止且已归档的会话 —— 它和“idle attached 立即删除”是同一状态，等到
    // turn 收尾结束再删一次就够了。
    const readyAfterStop = entry?.mode === 'running' && state.attached && !state.running && state.archived;
    if (state.attached && !readyAfterStop) {
      skipped += 1;
      continue;
    }
    try {
      const receipt = await removeSessionData({ ctx, sessionId });
      await cleanupRegistry({ ctx, sessionId });
      if (receipt.removed) ctx.emit('api-session/removed', sessionId);
      await queue.remove(sessionId);
      removed += 1;
    } catch (error) {
      logger?.warn?.(`session-delete: 清理待删会话 ${sessionId} 失败：${String(error?.message ?? error)}`);
      skipped += 1;
    }
  }
  return { removed, skipped };
}

/**
 * 把「本次运行已删除」的会话从 sessionQuery 的列表结果里摘掉。
 *
 * DSH 0.3.x 没有释放单个 Agent / live Session 的公开 API：删掉磁盘文件后，会话仍然
 * 留在 `ctx.sessions` 里。`sessionQuery.listSessions`（`session.list` 与
 * `session.search` 的共同来源）会把 live 会话与持久化会话并列返回，所以客户端下一次
 * `refreshList`（刷新页面就会发生）会把刚删掉的会话加回「未分组」；再点删除时
 * `inspectSession` 只查文件，于是报「会话不存在或已被删除」。
 * 这里在 host 源头按隐藏集过滤，让列表和搜索都不再返回这些 id。
 *
 * @param options - 依赖。
 * @param options.ctx - 能读到 `sessionQuery` 的 host 上下文。
 * @param options.hidden - 本次运行已删除的 sessionId 集合（活到进程结束）。
 * @param options.logger - 可选 logger。
 * @returns 撤销函数；`sessionQuery` 缺席时是 no-op。
 */
export function hideDeletedSessions({ ctx, hidden, logger }) {
  const query = ctx.get('sessionQuery');
  if (query === undefined || typeof query.listSessions !== 'function') {
    logger?.warn?.('session-delete: sessionQuery 不可用，已删除的会话可能重新出现在列表里');
    return () => {};
  }
  const original = query.listSessions;
  const filtered = async function listSessions(signal) {
    const records = await original.call(query, signal);
    return Array.isArray(records) ? records.filter((record) => !hidden.has(record?.header?.id)) : records;
  };
  query.listSessions = filtered;
  return () => {
    if (query.listSessions === filtered) query.listSessions = original;
  };
}

/**
 * 构造删除方法。
 *
 * 每个前置失败都抛带中文原因的 Error —— RPC 层原样回传，确认框直接显示。
 * @param options - 依赖。
 * @param options.ctx - host 插件上下文。
 * @param options.queue - 删除队列句柄。
 * @param options.hidden - 本次运行已删除的 sessionId 集合；删除成功后写入。
 * @param options.logger - 可选 logger。
 * @returns `(args) => Promise<object>`。
 */
export function createDeleteSession({ ctx, logger, queue, hidden }) {
  /**
   * 删除一个会话。
   * @param args - `{ sessionId, stopActivity?, title?, dryRun? }`。
   * @returns 删除回执；`mode` 为 `immediate`（文件已删）或 `deferred`（等会话空闲/重启清理）。
   */
  return async function deleteSession(args) {
    const sessionId = assertSessionId(args?.sessionId);
    const stopActivity = args?.stopActivity === true;
    const dryRun = args?.dryRun === true;

    const persistence = ctx.get('sessionPersistence');
    const snapshot = persistence === undefined ? undefined : await persistence.stat(sessionId).catch(() => undefined);
    const root = sessionsRoot(ctx);
    const dir = await locateSessionDir(root, sessionId);
    const state = sessionState(ctx, sessionId);
    // 已删过的幽灵会话：文件没了，但 live 会话还在（等待队列收敛），或队列里仍有它是
    // tombstone。此时允许再点一次「永久删除」把它重新移出列表，而不是报不存在。
    const entries = await queue.list();
    const queued = entries.some((entry) => entry?.sessionId === sessionId);
    if (snapshot === undefined && dir === undefined && !state.attached && !queued) {
      throw new Error('会话不存在或已被删除。');
    }

    // 运行中的会话必须由调用方明确确认“停止并删除”，否则先停下来问一句。
    if (state.attached && state.running && !stopActivity && !dryRun) {
      throw new Error('该会话仍在运行。确认停止并删除后重试。');
    }

    if (dryRun) {
      return { sessionId, dryRun: true, dir, cachePath: projectionCachePath(sessionId), ...state };
    }

    // 1) 立即阶段：被本次运行占用的会话先归档（隐藏 + gate），运行中的顺带停止。
    //    cold 会话没有任何内存状态，不需要归档。
    const archiveResult = state.attached
      ? await stopAndArchive({ ctx, sessionId, state, logger })
      : { archived: state.archived, stopped: false };

    // 2) 记 tombstone：本次运行没释放的会话，等空闲或下次启动再删一次。
    const mode = state.attached ? (state.running ? 'running' : 'attached') : 'cold';
    await queue.enqueue({
      sessionId,
      mode,
      ...(typeof args?.title === 'string' ? { title: args.title } : {}),
    });

    // 3) 运行中：turn 收尾还要写事件，这里不抢文件；交给 agent/status → flush 收敛。
    if (state.attached && state.running) {
      hidden?.add(sessionId);
      ctx.emit('api-session/removed', sessionId);
      logger?.info?.(`session-delete: 已停止并移出列表 ${sessionId}（文件待会话空闲后清理）`);
      return { sessionId, removed: true, mode: 'deferred', archived: archiveResult.archived, stopped: archiveResult.stopped };
    }

    // 4) cold / idle attached：立即删文件。idle 的写句柄仍可能重建文件，队列留作兜底。
    const receipt = await removeSessionData({ ctx, sessionId });
    await cleanupRegistry({ ctx, sessionId });
    if (mode === 'cold') await queue.remove(sessionId);
    hidden?.add(sessionId);
    ctx.emit('api-session/removed', sessionId);
    logger?.info?.(`session-delete: 已删除会话 ${sessionId}（${receipt.dir ?? '目录已不存在'}）`);
    return {
      sessionId,
      removed: true,
      mode: 'immediate',
      archived: archiveResult.archived,
      stopped: archiveResult.stopped,
      directoryRemoved: receipt.removed,
    };
  };
}

/**
 * 构造 RPC 方法表。
 * @param options - 依赖。
 * @param options.ctx - host 插件上下文。
 * @param options.queue - 删除队列句柄。
 * @param options.hidden - 本次运行已删除的 sessionId 集合；删除成功后写入。
 * @param options.logger - 可选 logger。
 * @returns `{ [method]: (args) => Promise<unknown> }`。
 */
export function createMethods({ ctx, logger, queue, hidden }) {
  /**
   * 查询一个会话的删除前置状态，供确认框决定文案与按钮。
   * @param args - `{ sessionId }`。
   * @returns `{ exists, attached, running, archived, directory, queued }`。
   */
  async function inspectSession(args) {
    const sessionId = assertSessionId(args?.sessionId);
    const persistence = ctx.get('sessionPersistence');
    const snapshot = persistence === undefined ? undefined : await persistence.stat(sessionId).catch(() => undefined);
    const dir = await locateSessionDir(sessionsRoot(ctx), sessionId);
    const state = sessionState(ctx, sessionId);
    const entries = await queue.list();
    const queued = entries.some((entry) => entry?.sessionId === sessionId);
    return {
      sessionId,
      // live 会话即使文件已删也还在列表里（排在删除队列里等收敛），同样算「存在」。
      exists: snapshot !== undefined || dir !== undefined || state.attached || queued,
      attached: state.attached,
      running: state.running,
      archived: state.archived,
      directory: dir !== undefined,
      queued,
    };
  }

  return {
    inspectSession,
    deleteSession: createDeleteSession({ ctx, logger, queue, hidden }),
  };
}

/**
 * 注册 RPC 路由。
 *
 * `webServer` 的就绪时机可能晚于插件 apply（D03 同款问题），所以这里先尝试注册，
 * 失败/未就绪时监听 `internal/service` 重试一次。
 * @param options - 依赖。
 * @param options.ctx - host 插件上下文。
 * @param options.methods - `{ [method]: (args) => Promise<unknown> }`。
 * @param options.logger - 可选 logger。
 * @returns 撤销路由的函数。
 */
export function registerRpcSurface({ ctx, methods, logger }) {
  let dispose;
  let attached = false;

  const json = (status, body) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });

  /** 回环 Host 判定（与 `dsh-client-connection` 同款：只认 localhost / [::1] / 四段 127.x）。 */
  function isLoopbackHostname(hostname) {
    if (hostname === 'localhost' || hostname === '[::1]') return true;
    const parts = hostname.split('.');
    return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  }

  /** 无 Connection 时的最小栅栏：Host 必须是回环，且已附带 Origin 时须同源。 */
  function localOnly(headers) {
    const host = headers.host;
    if (typeof host !== 'string') return false;
    let authority;
    try {
      authority = new URL(`http://${host}`);
    } catch {
      return false;
    }
    if (!isLoopbackHostname(authority.hostname)) return false;
    const origin = headers.origin;
    if (typeof origin !== 'string') return true;
    try {
      return new URL(origin).host === authority.host;
    } catch {
      return false;
    }
  }

  /** 逐请求栅栏：优先官方 `connection.requestRejection`，它不在时退化为回环 + 同源检查。 */
  function fence(headers) {
    const connection = ctx.get('connection');
    if (connection !== undefined && typeof connection.requestRejection === 'function') {
      return connection.requestRejection({ headers });
    }
    return localOnly(headers) ? undefined : 403;
  }

  async function handleFetch(request) {
    if (request.method !== 'POST') return json(405, { ok: false, error: 'method not allowed' });
    const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (contentType !== 'application/json') return json(415, { ok: false, error: 'content-type 必须是 application/json' });
    try {
      const text = await request.text();
      const body = text === '' ? {} : JSON.parse(text);
      const method = body?.method;
      // own-property 判定：原型链上的键（constructor/toString）不能当 handler。
      const handler = typeof method === 'string' && Object.hasOwn(methods, method) ? methods[method] : undefined;
      if (handler === undefined) return json(400, { ok: false, error: `未知方法 ${JSON.stringify(method)}` });
      return json(200, { ok: true, value: await handler(body.args ?? {}) });
    } catch (error) {
      return json(200, { ok: false, error: String(error?.message ?? error) });
    }
  }

  function register() {
    if (attached) return;
    const webServer = ctx.get('webServer') ?? ctx.get('httpServer');
    if (webServer === undefined || typeof webServer.register !== 'function') return;
    const remove = webServer.register({
      kind: 'exact',
      path: RPC_PATH,
      handler: async (req, res) => {
        // 整个处理体必须自带兜底：handler 是 async，逃出去的异常会成为 unhandled rejection。
        try {
          const rejection = fence(req.headers);
          if (rejection !== undefined) {
            res.writeHead(rejection);
            res.end(rejection === 401 ? 'unauthorized' : 'forbidden');
            return;
          }
          if ((req.method ?? '').toUpperCase() !== 'POST') {
            res.writeHead(405);
            res.end();
            return;
          }
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
              res.writeHead(413);
              res.end();
              return;
            }
            chunks.push(chunk);
          }
          const url = new URL(req.url ?? RPC_PATH, 'http://dsh.internal');
          const headers = Object.fromEntries(Object.entries(req.headers).filter(([, value]) => typeof value === 'string'));
          const request = new Request(url, { method: 'POST', headers, body: Buffer.concat(chunks) });
          const response = await handleFetch(request);
          res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
          res.end(await response.text());
        } catch (error) {
          logger?.warn?.(`session-delete: RPC 请求处理失败：${String(error?.message ?? error)}`);
          try {
            res.writeHead(500);
            res.end('internal error');
          } catch {
            /* 响应已经开始，改不了状态码 */
          }
        }
      },
    });
    dispose = remove;
    attached = true;
  }

  function safeRegister() {
    try {
      register();
    } catch (error) {
      logger?.warn?.(`session-delete: 注册 RPC 路由失败：${String(error?.message ?? error)}`);
    }
  }

  safeRegister();
  if (!attached) {
    ctx.on('internal/service', (serviceName) => {
      if (serviceName === 'webServer' || serviceName === 'httpServer') safeRegister();
    });
  }

  return () => {
    try {
      dispose?.();
    } catch (error) {
      logger?.warn?.(`session-delete: 撤销 RPC 路由失败：${String(error?.message ?? error)}`);
    }
    dispose = undefined;
    attached = false;
  };
}

export const name = 'session-delete';

/**
 * 插件入口（同步：async apply 的 Promise 不被 Cordis 当启动工作，其中的异常会成为
 * unhandled rejection）。
 * @param ctx - host 插件上下文。
 */
export function apply(ctx) {
  const logger = ctx.logger;
  const queue = createDeleteQueue({ file: queueFilePath(), logger });
  // 本次运行删掉的会话 id。DSH 不释放 live 会话，只能靠它把 session.list 的结果滤掉；
  // 进程退出后失效，默认按队列里的 tombstone 重新灌入。
  const hidden = new Set();
  void queue.list()
    .then((entries) => {
      for (const entry of entries) {
        if (typeof entry?.sessionId === 'string' && SESSION_ID_PATTERN.test(entry.sessionId)) hidden.add(entry.sessionId);
      }
    })
    .catch(() => {});
  const methods = createMethods({ ctx, logger, queue, hidden });
  const disposeRoute = registerRpcSurface({ ctx, methods, logger });
  ctx.effect(() => disposeRoute, 'session-delete: rpc route');

  // sessionQuery 的列表给 session.list 与 session.search 共用；从这里滤掉已删的 live 会话。
  ctx.inject?.(['sessionQuery'], (scope) => {
    scope.effect(() => hideDeletedSessions({ ctx: scope, hidden, logger }), 'session-delete: hide deleted sessions');
  });

  /** 收敛阶段：同一时间只跑一轮，结束后释放。 */
  let flushing;
  const scheduleFlush = (reason) => {
    if (flushing !== undefined) return;
    flushing = flushDeleteQueue({ ctx, queue, logger })
      .then((result) => {
        if (result.removed > 0) logger?.info?.(`session-delete: 队列清理完成（${reason}，删除 ${result.removed} 项）`);
      })
      .catch((error) => logger?.warn?.(`session-delete: 队列清理失败：${String(error?.message ?? error)}`))
      .finally(() => {
        flushing = undefined;
      });
  };

  // 启动后清一次：上次运行留下的 tombstone 此时已没有 Agent 占用。
  ctx.inject?.(['sessionPersistence'], () => scheduleFlush('startup'));

  // 会话真正释放的那一刻也清一次 —— 本次运行里被删、但当时仍 attached 的条目。
  ctx.on('agent/disposed', () => scheduleFlush('agent-disposed'));
  ctx.on('session/disposed', () => scheduleFlush('session-disposed'));
  ctx.on('agent/status', (payload) => {
    if (payload?.status === 'idle') scheduleFlush('idle');
  });
}
