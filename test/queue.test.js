/**
 * 删除队列的单元测试：持久化、去重、损坏容错、串行写。
 *
 * 队列是删除的第二阶段（tombstone），坏掉的队列不能阻塞删除功能，也不能把已删会话
 * 复活成“删不掉”。所以这里固定三条契约：读不存在/损坏 → 空队列；同 id 只留一条；
 * 写盘是原子替换。
 *
 * @module dsh-session-delete/test/queue.test.js
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createDeleteQueue } from '../lib/queue.js';

let home;
let file;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'session-delete-queue-'));
  file = join(home, 'storages', 'session-delete', 'queue.json');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('createDeleteQueue', () => {
  it('文件不存在时返回空队列', async () => {
    const queue = createDeleteQueue({ file });
    assert.deepEqual(await queue.list(), []);
  });

  it('入队后持久化，并去重同一个 id', async () => {
    const queue = createDeleteQueue({ file });
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'attached', title: '旧标题' });
    await queue.enqueue({ sessionId: 'session-bbb', mode: 'running' });
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'running', title: '新标题' });

    const entries = await queue.list();
    assert.equal(entries.length, 2);
    const aaa = entries.find((entry) => entry.sessionId === 'session-aaa');
    assert.equal(aaa.mode, 'running');
    assert.equal(aaa.title, '新标题');
    assert.equal(typeof aaa.queuedAt, 'number');

    // 重新打开（新句柄）也能读回来：模拟重启后的清理。
    const reopened = createDeleteQueue({ file });
    assert.equal((await reopened.list()).length, 2);
  });

  it('remove 移除指定条目，不存在时是 no-op', async () => {
    const queue = createDeleteQueue({ file });
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'cold' });
    await queue.remove('session-bbb');
    assert.deepEqual((await queue.list()).map((entry) => entry.sessionId), ['session-aaa']);
    await queue.remove('session-aaa');
    assert.deepEqual(await queue.list(), []);
  });

  it('文档损坏时按空队列处理，不抛错', async () => {
    await mkdir(join(home, 'storages', 'session-delete'), { recursive: true });
    await writeFile(file, '{ not json');
    const queue = createDeleteQueue({ file });
    assert.deepEqual(await queue.list(), []);
  });

  it('过滤非法条目（缺 sessionId / 空 id）', async () => {
    await mkdir(join(home, 'storages', 'session-delete'), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, entries: [{ mode: 'cold' }, { sessionId: '' }, { sessionId: 'session-ok', mode: 'cold' }] }));
    const queue = createDeleteQueue({ file });
    assert.deepEqual((await queue.list()).map((entry) => entry.sessionId), ['session-ok']);
  });

  it('写盘是原子替换：目录里不残留临时文件', async () => {
    const queue = createDeleteQueue({ file });
    await queue.enqueue({ sessionId: 'session-aaa', mode: 'cold' });
    const { readdir } = await import('node:fs/promises');
    const names = await readdir(join(home, 'storages', 'session-delete'));
    assert.deepEqual(names, ['queue.json']);
    assert.match(await readFile(file, 'utf8'), /"version": 1/);
  });

  it('串行写：并发入队不会互相覆盖', async () => {
    const queue = createDeleteQueue({ file });
    await Promise.all(
      Array.from({ length: 8 }, (_, index) => queue.enqueue({ sessionId: `session-${index}`, mode: 'cold' })),
    );
    const entries = await queue.list();
    assert.equal(entries.length, 8);
    assert.ok(existsSync(file));
  });
});
