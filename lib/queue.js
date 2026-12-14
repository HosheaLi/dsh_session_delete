/**
 * 删除队列（tombstone）：记录“用户已确认删除、但当前仍被占用”的会话。
 *
 * 为什么需要它：DSH 的会话在打开后会有一个常驻内存的 Agent 持有写句柄，而当前 DSH 没有
 * 卸载单个 Agent 的公开 API（`AgentHandle.dispose()` 由 session controller 持有后丢弃）。
 * 直接删文件后，写句柄仍可能把文件写回来（例如 DSH 退出时的 flush、被调度的唤醒）。
 *
 * 所以删除是一条**两阶段**路径：
 *  1. 立即阶段：归档隐藏 + 从列表移除 + 尽量删文件；
 *  2. 收敛阶段：队列里的 id 在会话真正释放后（或下次 DSH 启动时）再删一次，保证不复活。
 *
 * 队列是一个 JSON 文档，写盘用 tmp + rename 原子替换；所有操作走同一条串行链，避免
 * 并发写把队列覆盖成半成品。
 *
 * @module dsh-session-delete/queue
 */

import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 队列文档版本：将来改形状时据此迁移或丢弃旧文档。 */
const QUEUE_VERSION = 1;

/**
 * 创建删除队列句柄。
 *
 * @param options - 依赖。
 * @param options.file - 队列 JSON 的绝对路径。
 * @param options.logger - 可选 logger（缺省静默）。
 * @returns 队列操作集（全部返回 Promise，内部串行）。
 */
export function createDeleteQueue({ file, logger }) {
  /** 串行链：上一个操作无论成败都继续下一个。 */
  let chain = Promise.resolve();

  /**
   * 把一个队列操作排进串行链。
   * @param operation - 无参操作。
   * @returns 该操作的结果。
   */
  function serialize(operation) {
    const next = chain.then(operation, operation);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * 读取队列。文件不存在、损坏或形状非法时返回空列表 —— 队列只是回收辅助数据，
   * 绝不能让一份坏文档阻塞删除功能。
   * @returns 条目数组（`{ sessionId, mode, title?, queuedAt }`）。
   */
  async function read() {
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    try {
      const parsed = JSON.parse(text);
      const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
      return entries.filter((entry) => typeof entry?.sessionId === 'string' && entry.sessionId !== '');
    } catch (error) {
      logger?.warn?.(`session-delete: 删除队列文档损坏，按空队列处理：${String(error?.message ?? error)}`);
      return [];
    }
  }

  /**
   * 原子写回队列。
   * @param entries - 完整条目数组。
   */
  async function write(entries) {
    await mkdir(dirname(file), { recursive: true });
    const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(temporary, `${JSON.stringify({ version: QUEUE_VERSION, entries }, null, 2)}\n`, { mode: 0o600 });
    try {
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  return {
    /**
     * 列出全部待清理条目。
     * @returns 条目数组。
     */
    list() {
      return serialize(read);
    },

    /**
     * 加入（或刷新）一个待清理条目。同 id 只保留一条。
     * @param entry - `{ sessionId, mode, title?, queuedAt? }`。
     * @returns 写入后的完整条目数组。
     */
    enqueue(entry) {
      return serialize(async () => {
        const entries = await read();
        const next = entries.filter((current) => current.sessionId !== entry.sessionId);
        next.push({
          sessionId: entry.sessionId,
          mode: entry.mode,
          ...(typeof entry.title === 'string' && entry.title !== '' ? { title: entry.title } : {}),
          queuedAt: entry.queuedAt ?? Date.now(),
        });
        await write(next);
        return next;
      });
    },

    /**
     * 删除一个条目（不存在时是 no-op，不重写文件）。
     * @param sessionId - 会话 id。
     */
    remove(sessionId) {
      return serialize(async () => {
        const entries = await read();
        const next = entries.filter((entry) => entry.sessionId !== sessionId);
        if (next.length !== entries.length) await write(next);
        return next;
      });
    },
  };
}
