/**
 * host 半边单元测试：不碰真实 DSH home，全部在临时目录里跑。
 *
 * 覆盖三类风险：
 *  1. 路径安全：sessionId 是路径段，必须挡住 `../` 一类输入。
 *  2. 前置闸门：运行中 / 打开中 / 不存在的会话必须拒绝，且**不产生任何删除**。
 *  3. 删除范围：会话目录 + 投影缓存被删，归档/置顶被清，并 emit `api-session/removed`。
 *
 * @module dsh-session-delete/test/index.test.js
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  assertSessionId,
  createDeleteSession,
  locateSessionDir,
  projectionCachePath,
  SESSION_ID_PATTERN,
} from '../lib/index.js';

/** 每个用例一个临时 DSH home，结束后整体删除。 */
let home;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'session-delete-test-'));
  process.env.DSH_HOME = home;
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  delete process.env.DSH_HOME;
});

/**
 * 造一个只提供被测方法的 ctx 替身。
 * @param options - 可选的服务替身。
 * @returns ctx 替身与已 emit 的事件数组。
 */
function createCtx(options = {}) {
  const emitted = [];
  const services = {
    sessionPersistence: options.persistence,
    sessions: options.sessions,
    agents: options.agents,
    workspaceRegistry: options.registry,
  };
  return {
    emitted,
    ctx: {
      get: (name) => services[name],
      emit: (name, payload) => emitted.push([name, payload]),
    },
  };
}

/** 造一个已持久化的会话目录：`<root>/--tmp-proj--/<id>/session.v4.jsonl.zstd`。 */
async function seedSession(root, sessionId, project = '--tmp-proj--') {
  const dir = join(root, project, sessionId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'log');
  await writeFile(join(dir, 'session.lock'), '');
  return dir;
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

describe('locateSessionDir', () => {
  it('能在任意 project 目录下找到会话目录', async () => {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa', '--Users-someone-code-proj--');
    assert.equal(await locateSessionDir(root, 'session-aaa'), dir);
  });

  it('会话不存在时返回 undefined', async () => {
    const root = join(home, 'sessions');
    await seedSession(root, 'session-aaa');
    assert.equal(await locateSessionDir(root, 'session-bbb'), undefined);
  });

  it('root 不存在时返回 undefined 而不是抛错', async () => {
    assert.equal(await locateSessionDir(join(home, 'missing'), 'session-aaa'), undefined);
  });
});

describe('projectionCachePath', () => {
  it('指向 storages/session_projcache/sessions 下的 per-record 文档', () => {
    assert.equal(
      projectionCachePath('session-aaa'),
      join(home, 'storages', 'session_projcache', 'sessions', 'session-aaa.json'),
    );
  });
});

describe('createDeleteSession', () => {
  /** 组装一个「一切就绪」的上下文；个别用例再覆盖某个替身。 */
  async function setup(overrides = {}) {
    const root = join(home, 'sessions');
    const dir = await seedSession(root, 'session-aaa');
    const cachePath = projectionCachePath('session-aaa');
    await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true });
    await writeFile(cachePath, '{}');

    const calls = { unarchive: 0, unpin: 0 };
    const registry = {
      unarchiveSession: async () => {
        calls.unarchive += 1;
      },
      unpinSession: async () => {
        calls.unpin += 1;
      },
    };
    const persistence = {
      root,
      stat: async (id) => (id === 'session-aaa' ? { header: { id } } : undefined),
    };
    const { ctx, emitted } = createCtx({
      persistence,
      sessions: new Map(),
      agents: new Map(),
      registry,
      ...overrides,
    });
    return { ctx, emitted, dir, cachePath, calls, root };
  }

  it('删除会话目录与投影缓存，清理归档/置顶并广播移除', async () => {
    const { ctx, emitted, dir, cachePath, calls } = await setup();
    const remove = createDeleteSession({ ctx });
    const receipt = await remove({ sessionId: 'session-aaa' });

    assert.equal(receipt.removed, true);
    assert.equal(existsSync(dir), false);
    assert.equal(existsSync(cachePath), false);
    assert.deepEqual(calls, { unarchive: 1, unpin: 1 });
    assert.deepEqual(emitted, [['api-session/removed', 'session-aaa']]);
  });

  it('dryRun 只报告位置，不删任何东西', async () => {
    const { ctx, emitted, dir, cachePath, calls } = await setup();
    const remove = createDeleteSession({ ctx });
    const receipt = await remove({ sessionId: 'session-aaa', dryRun: true });

    assert.equal(receipt.dryRun, true);
    assert.equal(existsSync(dir), true);
    assert.equal(existsSync(cachePath), true);
    assert.deepEqual(calls, { unarchive: 0, unpin: 0 });
    assert.deepEqual(emitted, []);
  });

  it('拒绝正在运行的会话，且不删任何文件', async () => {
    const { ctx, dir } = await setup();
    const agents = new Map([['session-aaa', { id: 'session-aaa' }]]);
    ctx.get = ((original) => (name) => (name === 'agents' ? agents : original(name)))(ctx.get);

    await assert.rejects(createDeleteSession({ ctx })({ sessionId: 'session-aaa' }), /正在运行/);
    assert.equal(existsSync(dir), true);
  });

  it('拒绝仍处于打开状态（live session）的会话', async () => {
    const { ctx, dir } = await setup();
    const sessions = new Map([['session-aaa', { id: 'session-aaa' }]]);
    ctx.get = ((original) => (name) => (name === 'sessions' ? sessions : original(name)))(ctx.get);

    await assert.rejects(createDeleteSession({ ctx })({ sessionId: 'session-aaa' }), /打开状态/);
    assert.equal(existsSync(dir), true);
  });

  it('拒绝不存在的会话', async () => {
    const { ctx } = await setup();
    await assert.rejects(createDeleteSession({ ctx })({ sessionId: 'session-bbb' }), /不存在/);
  });

  it('持久化里存在但目录缺失时报错而不是静默成功', async () => {
    const { ctx, dir } = await setup();
    await rm(dir, { recursive: true, force: true });
    await assert.rejects(createDeleteSession({ ctx })({ sessionId: 'session-aaa' }), /未找到会话的存储目录/);
  });

  it('非法 id 到不了任何文件操作', async () => {
    const { ctx } = await setup();
    await assert.rejects(createDeleteSession({ ctx })({ sessionId: '../../etc' }), /无效的会话 ID/);
  });

  it('没有 workspaceRegistry 时也能删（可选依赖）', async () => {
    const { ctx, dir } = await setup();
    ctx.get = ((original) => (name) => (name === 'workspaceRegistry' ? undefined : original(name)))(ctx.get);
    const receipt = await createDeleteSession({ ctx })({ sessionId: 'session-aaa' });
    assert.equal(receipt.removed, true);
    assert.equal(existsSync(dir), false);
  });
});
