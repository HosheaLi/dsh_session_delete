/**
 * client 半边（手写 bundle）的契约测试。
 *
 * 浏览器里 `react` 是宿主种子、模块由 `window.__ModuleLoader__` 装载，所以这里用最小
 * React 替身跑 factory，验证：bundle 形状、apply 注册的三个 slot 及其 id/order/locale、
 * locale 字典注册、以及 RPC 协议面（成功/失败/超时）。组件真实渲染由装到运行时后的
 * 页面验证覆盖。
 *
 * @module dsh-session-delete/test/client.test.js
 */

import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const CLIENT_PATH = new URL('../lib/client.js', import.meta.url);

/** 加载 bundle 入口对象；同一进程只加载一次（与宿主 loader 行为一致）。 */
let entryPromise;
async function loadBundleEntry() {
  if (entryPromise === undefined) {
    entryPromise = (async () => {
      let captured;
      const previousWindow = globalThis.window;
      globalThis.window = { __ModuleLoader__: { load: (entry) => { captured = entry; } } };
      try {
        await import(pathToFileURL(CLIENT_PATH.pathname).href);
      } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
      }
      if (captured === undefined) throw new Error('bundle 必须调用 window.__ModuleLoader__.load');
      return captured;
    })();
  }
  return entryPromise;
}

/** 最小 React 替身：factory 期只需要这些 hook 存在。 */
function reactSeed() {
  return {
    createElement: () => null,
    Fragment: Symbol('Fragment'),
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, () => {}],
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  };
}

/** factory 出本用例专属的 exports。 */
async function loadBundle() {
  const entry = await loadBundleEntry();
  assert.equal(entry.id, 'dsh-session-delete');
  return entry.factory((name) => {
    if (name !== 'react') throw new Error(`bundle 不允许 require 平台种子之外的模块：${name}`);
    return reactSeed();
  });
}

test('bundle 形状：导出 apply / inject，只 require react', async () => {
  const exports = await loadBundle();
  assert.equal(typeof exports.apply, 'function');
  assert.deepEqual(exports.inject, ['slots', 'locale']);
});

test('apply 注册三个 slot：菜单项、行按钮、确认框', async () => {
  const exports = await loadBundle();
  const injections = [];
  const registrations = [];
  const locales = [];
  const ctx = {
    effect: (factory) => {
      factory();
    },
    slots: {
      inject: (key, callback) => {
        injections.push(key);
        return callback();
      },
      register: (options, component) => {
        registrations.push({ options, component });
        return () => {};
      },
    },
    locale: {
      register: (ns, locale, dict) => {
        locales.push({ ns, locale, dict });
        return () => {};
      },
    },
  };
  exports.apply(ctx);

  assert.deepEqual(injections.sort(), ['shell.overlay', 'sidebar.workspaces.session.menu.item', 'sidebar.workspaces.session.row.action']);
  assert.equal(registrations.length, 3);
  assert.deepEqual(
    registrations.map((entry) => [entry.options.name, entry.options.id, entry.options.order, entry.options.locale]),
    [
      ['sidebar.workspaces.session.menu.item', 'session-delete', 500, 'dsh-session-delete'],
      ['sidebar.workspaces.session.row.action', 'session-delete', 300, 'dsh-session-delete'],
      ['shell.overlay', 'session-delete.dialog', 900, 'dsh-session-delete'],
    ],
  );
  for (const entry of registrations) assert.equal(typeof entry.component, 'function');
  assert.deepEqual(locales.map((entry) => entry.locale).sort(), ['en', 'zh']);
  for (const entry of locales) assert.equal(entry.ns, 'dsh-session-delete');
});

test('RPC：包一层 { method, args } 并解出 value', async () => {
  const exports = await loadBundle();
  const { deleteSession } = exports.__logic;
  const calls = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: true, value: { removed: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const receipt = await deleteSession('session-aaa');
    assert.deepEqual(receipt, { removed: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/session-delete/rpc');
    assert.deepEqual(JSON.parse(calls[0].init.body), { method: 'deleteSession', args: { sessionId: 'session-aaa' } });
    assert.equal(calls[0].init.credentials, 'same-origin');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('RPC：把 host 的错误原因透传给确认框', async () => {
  const exports = await loadBundle();
  const { deleteSession } = exports.__logic;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: '该会话正在运行，请先停止后再删除。' }), { status: 200 });
  try {
    await assert.rejects(deleteSession('session-aaa'), /该会话正在运行/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('RPC：非 JSON 响应给出可读错误', async () => {
  const exports = await loadBundle();
  const { deleteSession } = exports.__logic;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html>oops</html>', { status: 502 });
  try {
    await assert.rejects(deleteSession('session-aaa'), /非 JSON/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('字典：中文与英文都覆盖菜单和确认框文案', async () => {
  const exports = await loadBundle();
  for (const dict of [exports.__logic.ZH, exports.__logic.EN]) {
    assert.equal(typeof dict['menu.deleteSession'], 'string');
    assert.equal(typeof dict['dialog.title'], 'string');
    assert.equal(typeof dict['dialog.confirm'], 'string');
    assert.equal(typeof dict['dialog.cancel'], 'string');
    // 宿主 locale 查找是扁平键：任何值都不能是对象（嵌套键会渲染成 key）。
    for (const value of Object.values(dict)) assert.equal(typeof value, 'string');
  }
  assert.match(exports.__logic.ZH['dialog.desc'], /\{title\}/);
});
