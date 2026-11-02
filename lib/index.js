/**
 * dsh-session-delete —— host 半边。
 *
 * DSH 目前只有“归档”（把会话从分组里隐藏、可恢复），没有任何删除入口：
 * `@deepseek-ai/dsh-session-persistence-jsonl` 的 README 明确写着
 * “Nothing deletes session files … the seam has no deletion API”。本插件补上这个动作：
 * 在侧栏会话行提供“删除会话”，**真正**移除该会话在本机的记录与文件。
 *
 * 删除由三层组成，顺序即代码顺序：
 *  1. **前置闸门**：会话必须是已持久化、且当前不在使用中（没有存活 Agent、内存里也没有
 *     live Session）。“打开着的会话”不能删，因为 dispose 由持有它的 Agent fiber 控制，
 *     插件无法安全拆掉它；直接删文件会让正在跑的写句柄把会话写回来。
 *  2. **注册表清理**：归档/置顶集合里如果还有这个 id，先用官方 API 摘掉
 *     （`workspaceRegistry.unarchiveSession` / `unpinSession`）。工作区自己的 `sessionIds`
 *     不动：registry 的读路径会过滤掉已不存在的会话，下一次 mutation 时自行 prune ——
 *     绕开 registry 直接改 `workspace.json` 会让它内存里的 state 把改动覆盖回去。
 *  3. **文件删除**：会话目录（`<root>/<projectKey>/<sessionId>/`）与投影缓存文档
 *     （`storages/session_projcache/sessions/<sessionId>.json`）。
 *     搜索索引是 `:memory: + openAt: never`，不落盘，无需处理；附件是内容寻址、可被其
 *     他会话共享，保留。
 *
 * 删完之后 `emit('api-session/removed', sessionId)`：这是 api-remotes 白名单里的事件，
 * Host 会转发给浏览器，客户端 SessionManager 收到后把该行从侧栏列表里摘掉 —— 持久化
 * 会话没有 `session/disposed`，这是唯一能让 UI 立刻消失的既有通道。
 *
 * 通信面是 `POST /api/session-delete/rpc`，逐请求过 `connection.requestRejection`
 * 栅栏（与 dsh-workspace-scope 同一套理由：exact 路由优先于 Connection 已鉴权的 `/api`
 * 前缀表，所以鉴权必须在每个请求里做，不能只在注册时判断一次）。
 *
 * @module dsh-session-delete
 */

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readdir, rm, stat } from 'node:fs/promises';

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
 * 解析 DSH home：显式环境变量优先，否则 `~/.dsh`。
 * @returns 绝对路径。
 */
export function dshHomePath(...segments) {
  const configured = process.env[DSH_HOME_ENV];
  const home = typeof configured === 'string' && configured !== '' ? resolve(configured) : join(homedir(), '.dsh');
  return join(home, ...segments);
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
 * 构造删除方法。
 *
 * 每个前置失败都抛带中文原因的 Error —— RPC 层原样回传，确认框直接显示。
 * @param options - 依赖。
 * @param options.ctx - host 插件上下文。
 * @param options.logger - 可选 logger（缺省静默）。
 * @returns `(args) => Promise<object>`。
 */
export function createDeleteSession({ ctx, logger }) {
  /**
   * 删除一个会话。
   * @param args - `{ sessionId, dryRun? }`。
   * @returns 删除回执（dryRun 时只报告将要删除的位置）。
   */
  return async function deleteSession(args) {
    const sessionId = assertSessionId(args?.sessionId);

    // 1) 前置闸门：运行中的会话、仍驻留内存的会话都不能删。
    const agent = ctx.get('agents')?.get(sessionId);
    if (agent !== undefined) {
      throw new Error('该会话正在运行，请先停止后再删除。');
    }
    const live = ctx.get('sessions')?.get(sessionId);
    if (live !== undefined) {
      throw new Error('该会话仍处于打开状态，请先切换到其他会话再删除。');
    }

    // 2) 必须是一个已持久化的会话。stat() 只读 header，不开冷会话。
    const persistence = ctx.get('sessionPersistence');
    if (persistence === undefined) throw new Error('会话持久化服务不可用。');
    const snapshot = await persistence.stat(sessionId);
    if (snapshot === undefined) throw new Error('会话不存在或已被删除。');

    // 3) 定位文件。
    const root = sessionsRoot(ctx);
    const dir = await locateSessionDir(root, sessionId);
    if (dir === undefined) throw new Error(`未找到会话的存储目录（${root}）。`);
    const cachePath = projectionCachePath(sessionId);

    if (args?.dryRun === true) {
      return { sessionId, dryRun: true, dir, cachePath };
    }

    // 4) 注册表清理：归档/置顶集合里残留的 id 先摘掉（都是幂等 API，未命中即 no-op）。
    const registry = ctx.get('workspaceRegistry');
    if (registry !== undefined) {
      await Promise.allSettled([
        typeof registry.unarchiveSession === 'function' ? registry.unarchiveSession(sessionId) : undefined,
        typeof registry.unpinSession === 'function' ? registry.unpinSession(sessionId) : undefined,
      ]);
    }

    // 5) 删文件。会话目录先删：它包含写句柄的 lease 与 log；投影缓存是纯派生数据。
    await rm(dir, { recursive: true, force: true });
    await rm(cachePath, { force: true });

    // 6) 通知浏览器把这行摘掉。持久化会话没有 session/disposed，只能走这个白名单事件。
    ctx.emit('api-session/removed', sessionId);
    logger?.info?.(`session-delete: 已删除会话 ${sessionId}（${dir}）`);
    return { sessionId, removed: true, dir, cachePath };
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
 * 插件入口（同步：见 D03 同款说明，async apply 的 Promise 不被 Cordis 当启动工作）。
 * @param ctx - 插件上下文。
 */
export function apply(ctx) {
  const logger = ctx.logger;
  const methods = { deleteSession: createDeleteSession({ ctx, logger }) };
  const disposeRoute = registerRpcSurface({ ctx, methods, logger });
  ctx.effect(() => disposeRoute, 'session-delete: rpc route');
}
