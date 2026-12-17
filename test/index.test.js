/**
 * host 半边的单元测试：不碰真实 DSH home，全部在临时目录里跑。
 *
 * 重点覆盖“误判运行中”这个真实缺陷：`attached`（本次运行打开过）不等于 `running`
 * （正在执行）。状态矩阵、归档/停止链、两阶段删除与队列收敛都在这里固定下来。
 *
 * @module dsh-session-delete/test/index.test.js
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  assertSessionId,
  cleanupRegistry,
  createDeleteSession,
  createMethods,
  flushDeleteQueue,
  hideDeletedSessions,
  locateSessionDir,
  projectionCachePath,
  queueFilePath,
  removeSessionData,
  SESSION_ID_PATTERN,
  sessionState,
  sessionsRoot,
} from '../lib/index.js';
import { createDeleteQueue } from '../lib/queue.js';

/** 每个用例一个临时 DSH home，结束后整体删除。 */
let home;
let queueFile;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'session-delete-test-'));
  process.env.DSH_HOME = home;
  queueFile = queueFilePath();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  delete process.env.DSH_HOME;
});

/** 造一个已持久化的会话目录：`<root>/--tmp-proj--/<id>/session.v4.jsonl.zstd`。 */
async function seedSession(root, sessionId, project = '--tmp-proj--') {
  const dir = join(root, project, sessionId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'log');
  await writeFile(join(dir, 'session.lock'), '');
  return dir;
}

/** 造一个投影缓存文档。 */
async function seedProjectionCache(sessionId) {
  const cachePath = projectionCachePath(sessionId);
  await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true });
  await writeFile(cachePath, '{}');
  return cachePath;
}

/**
 * 组装一个 host 侧测试环境。
 * @param options - 服务替身与覆盖项。
 * @returns `{ ctx, emitted, calls, queue, persistence }`。
 */
function createHarness(options = {}) {
  const emitted = [];
  const calls = {
    archive: [],
    unarchive: [],
    unpin: [],
    detach: [],
    parallel: [],
  };
  const root = options.root ?? join(home, 'sessions');
  const persistence = {
    root,
    stat: options.stat ?? (async () => ({ header: { id: 'session-aaa' } })),
  };
  const archivedSessionIds = options.archivedSessionIds ?? [];
  const registry = {
    archivedSessionIds,
    archiveSession: async (sessionId, archiveOptions) => {
      calls.archive.push({ sessionId, ...archiveOptions });
      if (archiveOptions?.stopActivity !== true && options.archiveRejects === true) throw new Error('active');
    },
    unarchiveSession: async (sessionId) => {
      calls.unarchive.push(sessionId);
    },
    unpinSession: async (sessionId) => {
      calls.unpin.push(sessionId);
    },
    list: () => options.workspaces ?? [{ sessionIds: [], detachSession: async () => {} }],
  };
  if (options.workspaceWithSession === true) {
    registry.list = () => [
      {
        sessionIds: ['session-aaa'],
        detachSession: async (sessionId) => {
          calls.detach.push(sessionId);
        },
      },
    ];
  }
  const services = {
    sessionPersistence: persistence,
    agents: options.agents ?? new Map(),
    sessions: options.sessions ?? new Map(),
    workspaceRegistry: registry,
  };
  const ctx = {
    get: (name) => services[name],
    emit: (name, payload) => emitted.push([name, payload]),
    parallel: async (name, payload) => {
      calls.parallel.push({ name, ...payload });
      return [];
    },
  };
  const queue = createDeleteQueue({ file: queueFile });
  return { ctx, emitted, calls, queue, persistence, root };
}

describe('assertSessionId', () => {
  it('接受 DSH 的两种会话 id 形态', () => {
    assert.equal(assertSessionId('session-2cc0bff3-4412-4d6b-b4c0-abf9fafa1ea3'), 'session-2cc0bff3-4412-4d6b-b4c0-abf9fafa1ea3');
    assert.equal(assertSessionId('2cc0bff3-4412-4d6b-b4c0-abf9fafa1ea3'), '2cc0bff3-4412-4d6b-b4c0-abf9fafa1ea3');
  });

  it('挡住路径穿越与路径分隔符', () => {
    for (const bad of ['../etc/passwd', 'a/b', 'a\\b', '..', '.', '', 'a b', 'a\0b', 42, null, undefined, {}]) {
      assert.throws(() => assertSessionId(bad), /无效的会话 ID/, `应拒绝 ${JSON.stringify(bad)}`);
    }
  });

  it('拒绝超长 id', () => {
    assert.throws(() => assertSessionId('a'.repeat(129)), /无效的会话 ID/);
    assert.doesNotThrow(() => assertSessionId('a'.repeat(128)));
  });

  it('正则与断言保持同一份形状定义', () => {
    assert.equal(SESSION_ID_PATTERN.test('session-abc'), true);
    assert.equal(SESSION_ID_PATTERN.test('-leading-dash'), false);
  });
});

describe('路径工具', () => {
  it('locateSessionDir 能在任意 project 目录下找到会话目录', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa', '--Users-someone-code-proj--');
    assert.equal(await locateSessionDir(root, 'session-aaa'), dir);
  });

  it('会话不存在 / root 不存在时返回 undefined', async () => {
    const root = join(home, 'sessions');
    await seedSession(root, 'session-aaa');
    assert.equal(await locateSessionDir(root, 'session-bbb'), undefined);
    assert.equal(await locateSessionDir(join(home, 'missing'), 'session-aaa'), undefined);
  });

  it('projectionCachePath 指向 storages/session_projcache/sessions 下的 per-record 文档', () => {
    assert.equal(
      projectionCachePath('session-aaa'),
      join(home, 'storages', 'session_projcache', 'sessions', 'session-aaa.json'),
    );
  });

  it('sessionsRoot 优先用 persistence.root', () => {
    const { ctx } = createHarness({ root: join(home, 'custom-sessions') });
    assert.equal(sessionsRoot(ctx), join(home, 'custom-sessions'));
  });

  it('removeSessionData 幂等：目录不存在也算成功', async () => {
    const { ctx } = createHarness();
    const receipt = await removeSessionData({ ctx, sessionId: 'session-missing' });
    assert.equal(receipt.removed, false);
  });
});

describe('sessionState', () => {
  it('cold：没有 Agent、没有 live Session', () => {
    const { ctx } = createHarness();
    assert.deepEqual(sessionState(ctx, 'session-aaa'), { attached: false, running: false, archived: false });
  });

  it('attached + idle：打开过但对话已结束', () => {
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'idle' }]]);
    const { ctx } = createHarness({ agents });
    assert.deepEqual(sessionState(ctx, 'session-aaa'), { attached: true, running: false, archived: false });
  });

  it('attached + running：真正在执行', () => {
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'running' }]]);
    const { ctx } = createHarness({ agents });
    assert.deepEqual(sessionState(ctx, 'session-aaa'), { attached: true, running: true, archived: false });
  });

  it('只有 live Session 没有 Agent 也算 attached', () => {
    const sessions = new Map([['session-aaa', { id: 'session-aaa' }]]);
    const { ctx } = createHarness({ sessions });
    assert.equal(sessionState(ctx, 'session-aaa').attached, true);
  });

  it('归档集合里有该 id 时 archived 为 true', () => {
    const { ctx } = createHarness({ archivedSessionIds: ['session-aaa'] });
    assert.equal(sessionState(ctx, 'session-aaa').archived, true);
  });
});

describe('inspectSession', () => {
  it('返回存在性、占用状态与排队状态', async () => {
    const root = join(home, 'sessions');
    await seedSession(root, 'session-aaa');
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'idle' }]]);
    const { ctx, queue } = createHarness({ agents });
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'attached' });
    const methods = createMethods({ ctx, queue });

    assert.deepEqual(await methods.inspectSession({ sessionId: 'session-aaa' }), {
      sessionId: 'session-aaa',
      exists: true,
      attached: true,
      running: false,
      archived: false,
      directory: true,
      queued: true,
    });
  });

  it('会话不存在时 exists=false 且不抛错', async () => {
    const { ctx, queue } = createHarness({ stat: async () => undefined });
    const methods = createMethods({ ctx, queue });
    const info = await methods.inspectSession({ sessionId: 'session-gone' });
    assert.equal(info.exists, false);
    assert.equal(info.attached, false);
  });

  it('文件已删但 live 会话还在（队列里有 tombstone）：exists 仍为 true，可再点永久删除', async () => {
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'idle' }]]);
    const { ctx, queue } = createHarness({ agents, stat: async () => undefined });
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'attached' });
    const methods = createMethods({ ctx, queue });
    const info = await methods.inspectSession({ sessionId: 'session-aaa' });
    assert.equal(info.exists, true);
    assert.equal(info.attached, true);
    assert.equal(info.queued, true);
    assert.equal(info.directory, false);
  });
});

describe('deleteSession：状态矩阵', () => {
  it('cold：立即删文件、清注册表、广播移除，不留队列', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa');
    const cachePath = await seedProjectionCache('session-aaa');
    const { ctx, emitted, calls, queue } = createHarness({ workspaceWithSession: true });
    const remove = createDeleteSession({ ctx, queue });

    const receipt = await remove({ sessionId: 'session-aaa', title: '测试会话' });

    assert.equal(receipt.mode, 'immediate');
    assert.equal(existsSync(dir), false);
    assert.equal(existsSync(cachePath), false);
    assert.deepEqual(calls.archive, []);
    assert.deepEqual(calls.detach, ['session-aaa']);
    assert.deepEqual(calls.unarchive, ['session-aaa']);
    assert.deepEqual(calls.unpin, ['session-aaa']);
    assert.deepEqual(emitted, [['api-session/removed', 'session-aaa']]);
    assert.deepEqual(await queue.list(), []);
  });

  it('attached + idle：归档（stopActivity）后立即删文件，队列保留兜底', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa');
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'idle' }]]);
    const { ctx, emitted, calls, queue } = createHarness({ agents, workspaceWithSession: true });
    const remove = createDeleteSession({ ctx, queue });

    const receipt = await remove({ sessionId: 'session-aaa' });

    assert.equal(receipt.mode, 'immediate');
    assert.deepEqual(calls.archive, [{ sessionId: 'session-aaa', stopActivity: true }]);
    assert.equal(existsSync(dir), false);
    assert.deepEqual(emitted, [['api-session/removed', 'session-aaa']]);
    const entries = await queue.list();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].mode, 'attached');
  });

  it('running 未确认：拒绝且不产生任何副作用', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa');
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'running' }]]);
    const { ctx, emitted, calls, queue } = createHarness({ agents });
    const remove = createDeleteSession({ ctx, queue });

    await assert.rejects(remove({ sessionId: 'session-aaa' }), /仍在运行/);
    assert.equal(existsSync(dir), true);
    assert.deepEqual(calls.archive, []);
    assert.deepEqual(emitted, []);
    assert.deepEqual(await queue.list(), []);
  });

  it('running + stopActivity：归档停止、延后删文件、返回 deferred', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa');
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'running' }]]);
    const { ctx, emitted, calls, queue } = createHarness({ agents });
    const remove = createDeleteSession({ ctx, queue });

    const receipt = await remove({ sessionId: 'session-aaa', stopActivity: true });

    assert.equal(receipt.mode, 'deferred');
    assert.deepEqual(calls.archive, [{ sessionId: 'session-aaa', stopActivity: true }]);
    assert.equal(existsSync(dir), true, '运行中的写句柄还可能收尾写事件，不能抢删');
    assert.deepEqual(emitted, [['api-session/removed', 'session-aaa']]);
    const entries = await queue.list();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].mode, 'running');
  });

  it('已归档 + running：走 workspace/session-stop 而不是重复归档', async () => {
    const root = join(home, 'sessions');
    await seedSession(root, 'session-aaa');
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'running' }]]);
    const { ctx, calls, queue } = createHarness({ agents, archivedSessionIds: ['session-aaa'] });
    const remove = createDeleteSession({ ctx, queue });

    const receipt = await remove({ sessionId: 'session-aaa', stopActivity: true });

    assert.equal(receipt.mode, 'deferred');
    assert.deepEqual(calls.archive, []);
    assert.deepEqual(calls.parallel, [{ name: 'workspace/session-stop', sessionId: 'session-aaa' }]);
  });

  it('归档失败不阻断删除', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa');
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'idle' }]]);
    const { ctx, queue } = createHarness({ agents, archiveRejects: true });
    const remove = createDeleteSession({ ctx, queue });

    const receipt = await remove({ sessionId: 'session-aaa' });
    assert.equal(receipt.removed, true);
    assert.equal(existsSync(dir), false, '归档失败时立即删除仍应继续');
  });

  it('dryRun 只报告状态', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa');
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'running' }]]);
    const { ctx, emitted, calls, queue } = createHarness({ agents });
    const remove = createDeleteSession({ ctx, queue });

    const receipt = await remove({ sessionId: 'session-aaa', dryRun: true });
    assert.equal(receipt.dryRun, true);
    assert.equal(receipt.running, true);
    assert.equal(existsSync(dir), true);
    assert.deepEqual(calls.archive, []);
    assert.deepEqual(emitted, []);
  });

  it('不存在的会话报错', async () => {
    const { ctx, queue } = createHarness({ stat: async () => undefined });
    await assert.rejects(createDeleteSession({ ctx, queue })({ sessionId: 'session-gone' }), /不存在/);
  });

  it('持久化存在但目录缺失：仍能清理注册表并广播', async () => {
    const { ctx, emitted, queue } = createHarness();
    const receipt = await createDeleteSession({ ctx, queue })({ sessionId: 'session-aaa' });
    assert.equal(receipt.removed, true);
    assert.equal(receipt.directoryRemoved, false);
    assert.deepEqual(emitted, [['api-session/removed', 'session-aaa']]);
  });

  it('幽灵会话（文件已删、仍 attached）再次删除：不报不存在，重新广播移除并记入隐藏集', async () => {
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'idle' }]]);
    const { ctx, emitted, queue } = createHarness({ agents, stat: async () => undefined });
    const hidden = new Set();
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'attached' });
    const receipt = await createDeleteSession({ ctx, queue, hidden })({ sessionId: 'session-aaa' });
    assert.equal(receipt.mode, 'immediate');
    assert.deepEqual(emitted.filter(([name]) => name === 'api-session/removed'), [['api-session/removed', 'session-aaa']]);
    assert.equal(hidden.has('session-aaa'), true);
  });
});

describe('hideDeletedSessions', () => {
  it('listSessions 过滤掉已删除的 id，撤销后恢复原方法', async () => {
    const records = [{ header: { id: 'session-aaa' } }, { header: { id: 'session-bbb' } }];
    const original = async () => records;
    const query = { listSessions: original };
    const ctx = { get: (name) => (name === 'sessionQuery' ? query : undefined) };
    const hidden = new Set(['session-aaa']);
    const dispose = hideDeletedSessions({ ctx, hidden });
    assert.deepEqual((await query.listSessions()).map((record) => record.header.id), ['session-bbb']);
    dispose();
    assert.equal(query.listSessions, original);
  });

  it('sessionQuery 缺席时是 no-op 并告警', () => {
    const warnings = [];
    const dispose = hideDeletedSessions({
      ctx: { get: () => undefined },
      hidden: new Set(['session-aaa']),
      logger: { warn: (message) => warnings.push(message) },
    });
    assert.equal(typeof dispose, 'function');
    assert.equal(warnings.length, 1);
    assert.doesNotThrow(dispose);
  });
});

describe('flushDeleteQueue：收敛阶段', () => {
  it('仍被占用的条目跳过', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa');
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'idle' }]]);
    const { ctx, queue } = createHarness({ agents });
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'attached' });

    const result = await flushDeleteQueue({ ctx, queue });
    assert.deepEqual(result, { removed: 0, skipped: 1 });
    assert.equal(existsSync(dir), true);
    assert.equal((await queue.list()).length, 1);
  });

  it('running 项在停止并归档后允许收敛删除', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa');
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'idle' }]]);
    const { ctx, queue } = createHarness({ agents, archivedSessionIds: ['session-aaa'] });
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'running' });

    const result = await flushDeleteQueue({ ctx, queue });
    assert.deepEqual(result, { removed: 1, skipped: 0 });
    assert.equal(existsSync(dir), false);
    assert.deepEqual(await queue.list(), []);
  });

  it('running 项仍在运行时跳过', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa');
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'running' }]]);
    const { ctx, queue } = createHarness({ agents, archivedSessionIds: ['session-aaa'] });
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'running' });

    const result = await flushDeleteQueue({ ctx, queue });
    assert.deepEqual(result, { removed: 0, skipped: 1 });
    assert.equal(existsSync(dir), true);
  });

  it('attached 项即使 idle 也不在运行中重复删（等释放/重启）', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa');
    const agents = new Map([['session-aaa', { id: 'session-aaa', status: 'idle' }]]);
    const { ctx, queue } = createHarness({ agents, archivedSessionIds: ['session-aaa'] });
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'attached' });

    const result = await flushDeleteQueue({ ctx, queue });
    assert.deepEqual(result, { removed: 0, skipped: 1 });
    assert.equal(existsSync(dir), true);
  });

  it('已释放的条目被删除并从队列移除', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa');
    const cachePath = await seedProjectionCache('session-aaa');
    const { ctx, emitted, queue } = createHarness();
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'attached' });

    const result = await flushDeleteQueue({ ctx, queue });
    assert.deepEqual(result, { removed: 1, skipped: 0 });
    assert.equal(existsSync(dir), false);
    assert.equal(existsSync(cachePath), false);
    assert.deepEqual(emitted, [['api-session/removed', 'session-aaa']]);
    assert.deepEqual(await queue.list(), []);
  });

  it('目录已被删过：幂等移除条目，不广播', async () => {
    const { ctx, emitted, queue } = createHarness();
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'attached' });
    const result = await flushDeleteQueue({ ctx, queue });
    assert.deepEqual(result, { removed: 1, skipped: 0 });
    assert.deepEqual(emitted, []);
    assert.deepEqual(await queue.list(), []);
  });

  it('清理非法 id 的条目', async () => {
    const { ctx, queue } = createHarness();
    await mkdir(join(home, 'storages', 'session-delete'), { recursive: true });
    await writeFile(queueFile, JSON.stringify({ version: 1, entries: [{ sessionId: '../../etc', mode: 'cold' }] }));
    const result = await flushDeleteQueue({ ctx, queue });
    assert.deepEqual(result, { removed: 0, skipped: 1 });
    assert.deepEqual(await queue.list(), []);
  });

  it('同一轮里混合可删与不可删', async () => {
    const root = join(home, 'sessions');
    await seedSession(root, 'session-a');
    await seedSession(root, 'session-b');
    const agents = new Map([['session-b', { id: 'session-b', status: 'idle' }]]);
    const { ctx, queue } = createHarness({ agents });
    await queue.enqueue({ sessionId: 'session-a', mode: 'attached' });
    await queue.enqueue({ sessionId: 'session-b', mode: 'attached' });

    const result = await flushDeleteQueue({ ctx, queue });
    assert.deepEqual(result, { removed: 1, skipped: 1 });
    assert.deepEqual((await queue.list()).map((entry) => entry.sessionId), ['session-b']);
  });
});

describe('cleanupRegistry', () => {
  it('摘掉归档、置顶与工作区归属', async () => {
    const { ctx, calls } = createHarness({ workspaceWithSession: true });
    await cleanupRegistry({ ctx, sessionId: 'session-aaa' });
    assert.deepEqual(calls.unarchive, ['session-aaa']);
    assert.deepEqual(calls.unpin, ['session-aaa']);
    assert.deepEqual(calls.detach, ['session-aaa']);
  });

  it('没有 workspaceRegistry 时静默返回', async () => {
    const ctx = { get: () => undefined };
    await assert.doesNotReject(cleanupRegistry({ ctx, sessionId: 'session-aaa' }));
  });
});

describe('apply：插件装配', () => {
  it('注册 RPC 路由、收敛钩子与启动清理注入', async () => {
    const { apply, RPC_PATH } = await import('../lib/index.js');
    const registered = [];
    const listeners = [];
    const injected = [];
    const services = {
      sessionPersistence: { root: join(home, 'sessions'), stat: async () => undefined },
      webServer: {
        register: (route) => {
          registered.push(route);
          return () => {};
        },
      },
    };
    const ctx = {
      logger: { warn: () => {}, info: () => {} },
      get: (name) => services[name],
      emit: () => {},
      effect: (factory) => {
        factory();
      },
      on: (name) => {
        listeners.push(name);
        return () => {};
      },
      inject: (deps, callback) => {
        injected.push({ deps, callback });
        return () => {};
      },
    };

    apply(ctx);

    assert.equal(registered.length, 1);
    assert.equal(registered[0].kind, 'exact');
    assert.equal(registered[0].path, RPC_PATH);
    assert.equal(typeof registered[0].handler, 'function');
    assert.deepEqual(listeners.sort(), ['agent/disposed', 'agent/status', 'session/disposed']);
    assert.deepEqual(injected.map((entry) => entry.deps), [['sessionQuery'], ['sessionPersistence']]);
    assert.equal(typeof injected[0].callback, 'function');
  });

  it('webServer 晚就绪时监听 internal/service 重试注册', async () => {
    const { apply } = await import('../lib/index.js');
    const registered = [];
    const listeners = [];
    const services = { sessionPersistence: { root: join(home, 'sessions'), stat: async () => undefined } };
    const ctx = {
      logger: { warn: () => {}, info: () => {} },
      get: (name) => services[name],
      emit: () => {},
      effect: (factory) => {
        factory();
      },
      on: (name, handler) => {
        listeners.push({ name, handler });
        return () => {};
      },
      inject: () => () => {},
    };

    apply(ctx);
    assert.equal(registered.length, 0);

    // 宿主随后提供 webServer：收到 internal/service 通知后补注册。
    services.webServer = {
      register: (route) => {
        registered.push(route);
        return () => {};
      },
    };
    const listener = listeners.find((entry) => entry.name === 'internal/service');
    assert.notEqual(listener, undefined);
    listener.handler('webServer');
    assert.equal(registered.length, 1);
  });
});
