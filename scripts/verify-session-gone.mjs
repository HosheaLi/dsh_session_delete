#!/usr/bin/env node
/**
 * 只读核验：一个会话是否已经从本机彻底消失。
 *
 * 删除是两阶段的（立即移出列表 + 收敛阶段清文件），所以“删干净”需要四处都对：
 *   1. 会话目录        `$DSH_HOME/sessions/<projectKey>/<sessionId>/`
 *   2. 投影缓存        `$DSH_HOME/storages/session_projcache/sessions/<sessionId>.json`
 *   3. 删除队列        `$DSH_HOME/storages/session-delete/queue.json`（tombstone）
 *   4. 工作区记录      `$DSH_HOME/storages/workspace.json`（归档集合 + 工作区成员）
 *
 * 用法：
 *   node scripts/verify-session-gone.mjs <sessionId>
 *   node scripts/verify-session-gone.mjs <sessionId> --json
 *
 * 退出码：0 = 已彻底消失；1 = 仍有残留（详见输出）；2 = 参数错误。
 *
 * @module dsh-session-delete/scripts/verify-session-gone
 */

import { stat, readFile } from 'node:fs/promises';

import { SESSION_ID_PATTERN, dshHomePath, locateSessionDir, projectionCachePath, queueFilePath } from '../lib/index.js';

/**
 * 读一个 JSON 文件；不存在或损坏时返回 undefined。
 * @param path - 绝对路径。
 * @returns 解析后的值。
 */
async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    return undefined;
  }
}

/**
 * 判断路径是否存在。
 * @param path - 绝对路径。
 * @returns 是否存在。
 */
async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 采集一个会话的四处残留状态。
 * @param sessionId - 会话 id。
 * @returns 报告对象。
 */
async function inspect(sessionId) {
  // 会话根默认与 base patch 一致；root 被 profile patch 改过时可用 DSH_SESSIONS_ROOT 指正。
  const sessionsRoot = process.env.DSH_SESSIONS_ROOT ?? dshHomePath('sessions');
  const dir = await locateSessionDir(sessionsRoot, sessionId);
  const cachePath = projectionCachePath(sessionId);
  const cache = await exists(cachePath);

  const queue = await readJson(queueFilePath());
  const queueEntries = Array.isArray(queue?.entries) ? queue.entries : [];
  const queued = queueEntries.some((entry) => entry?.sessionId === sessionId);

  const workspace = await readJson(dshHomePath('storages', 'workspace.json'));
  const archived = Array.isArray(workspace?.global?.archivedSessionIds) && workspace.global.archivedSessionIds.includes(sessionId);
  const memberships = [];
  for (const [workspaceId, record] of Object.entries(workspace?.tables?.workspaces ?? {})) {
    if (Array.isArray(record?.sessionIds) && record.sessionIds.includes(sessionId)) {
      memberships.push({ workspaceId, title: typeof record.title === 'string' ? record.title : record.title ?? record.path ?? workspaceId });
    }
  }

  const residual = dir !== undefined || cache || queued || archived || memberships.length > 0;
  return {
    sessionId,
    sessionsRoot,
    directory: dir ?? null,
    projectionCache: cache ? cachePath : null,
    queue: queued ? { path: queueFilePath(), entry: queueEntries.find((entry) => entry?.sessionId === sessionId) ?? null } : null,
    archived,
    workspaceMemberships: memberships,
    verdict: residual ? 'residual' : 'gone',
  };
}

const args = process.argv.slice(2);
const sessionId = args.find((argument) => !argument.startsWith('--'));
const asJson = args.includes('--json');

if (sessionId === undefined || !SESSION_ID_PATTERN.test(sessionId)) {
  process.stderr.write('用法：node scripts/verify-session-gone.mjs <sessionId> [--json]\n');
  process.exit(2);
}

const report = await inspect(sessionId);

if (asJson) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  const lines = [
    `session          ${report.sessionId}`,
    `sessions root    ${report.sessionsRoot}`,
    `会话目录         ${report.directory ?? '已删除'}`,
    `投影缓存         ${report.projectionCache ?? '已删除'}`,
    `删除队列         ${report.queue === null ? '无' : `仍待清理（${JSON.stringify(report.queue.entry)}）`}`,
    `归档集合         ${report.archived ? '仍包含该 id' : '无'}`,
    `工作区成员       ${report.workspaceMemberships.length === 0 ? '无' : report.workspaceMemberships.map((item) => item.title).join('、')}`,
    `结论             ${report.verdict === 'gone' ? '已彻底消失 ✓' : '仍有残留 ✗（重启 DSH 后队列会再清理一次）'}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

process.exit(report.verdict === 'gone' ? 0 : 1);
