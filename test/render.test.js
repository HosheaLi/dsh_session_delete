/**
 * 三个 slot 组件的渲染契约测试（替身 React，不依赖 react-dom）。
 *
 * 回归靶子：
 *  1. slot entry 首帧抛错会被宿主吞成“这一格空白”，菜单/按钮/确认框都会消失；
 *  2. 确认框必须在 `checking / ready / failed` 各阶段都能渲染，且文案与按钮随
 *     `running`、`attached` 变化（这次修复的核心体验）。
 *
 * 替身 React 不执行 effect，所以 inspect 请求不会真的发出；对话框状态通过
 * `useState` 的初值注入（按 hook 调用顺序，见 `dialogStates`）。
 *
 * @module dsh-session-delete/test/render.test.js
 */

import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const CLIENT_PATH = new URL('../lib/client.js', import.meta.url);

/** 加载 bundle 入口（同进程一次）。 */
let entryPromise;
async function loadEntry() {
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
      return captured;
    })();
  }
  return entryPromise;
}

/**
 * 替身 React。
 * @param initialStates - 按 `useState` 调用顺序注入的初值（未覆盖的用组件自己的初值）。
 */
function createReact(initialStates = []) {
  const effects = [];
  let cursor = 0;
  return {
    effects,
    api: {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
      useState: (initial) => {
        const value =
          cursor < initialStates.length ? initialStates[cursor] : typeof initial === 'function' ? initial() : initial;
        cursor += 1;
        return [value, () => {}];
      },
      useEffect: (fn) => {
        effects.push(fn);
      },
      useRef: (value) => ({ current: value }),
    },
  };
}

/** 在**同一个模块实例**里 factory + apply，返回组件表、React 替身与 exports。 */
async function capturedComponents(initialStates = []) {
  const entry = await loadEntry();
  const react = createReact(initialStates);
  const exports = entry.factory((name) => {
    if (name !== 'react') throw new Error(`不允许 require 平台种子之外的模块：${name}`);
    return react.api;
  });
  const components = new Map();
  const ctx = {
    effect: (factory) => {
      factory();
    },
    slots: {
      inject: (_key, callback) => callback(),
      register: (options, component) => {
        components.set(`${options.name}:${options.id}`, component);
        return () => {};
      },
    },
    locale: {
      getSnapshot: () => ({ id: 'zh' }),
      register: () => () => {},
    },
  };
  exports.apply(ctx);
  return { components, react, exports };
}

/** 收集渲染树里的文本节点。 */
function textsOf(node, out = []) {
  if (node === null || node === undefined) return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) textsOf(child, out);
    return out;
  }
  if (typeof node === 'object' && node.children !== undefined) {
    for (const child of node.children) textsOf(child, out);
  }
  return out;
}

/** 深度查找满足谓词的节点。 */
function findNode(node, predicate) {
  if (node === null || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, predicate);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (predicate(node)) return node;
  return findNode(node.children, predicate);
}

/**
 * 对话框的状态注入顺序（对应组件内 `useState` 的调用顺序）：
 * `[pendingRequest, phase, info, error, toast]`。
 */
function dialogStates({ request = null, phase = 'idle', info = null, error = null, toast = null } = {}) {
  return [request, phase, info, error, toast];
}

const REQUEST = { sessionId: 'session-aaa', displayTitle: '测试会话' };
const IDLE_INFO = { exists: true, attached: true, running: false, archived: false, directory: true, queued: false };
const RUNNING_INFO = { exists: true, attached: true, running: true, archived: false, directory: true, queued: false };
const COLD_INFO = { exists: true, attached: false, running: false, archived: false, directory: true, queued: false };

/** 以指定状态渲染确认框，返回渲染树。 */
async function renderDialog(options, t = (key) => key) {
  const { components, exports } = await capturedComponents(dialogStates(options));
  const Dialog = components.get('shell.overlay:session-delete.dialog');
  assert.equal(typeof Dialog, 'function');
  const request = options.request ?? null;
  exports.__logic.setPendingRequest(request);
  const tree = Dialog({ t });
  return tree;
}

test('菜单项：role=menuitem，点击进入待确认并关闭菜单', async () => {
  const { components, exports } = await capturedComponents();
  const MenuItem = components.get('sidebar.workspaces.session.menu.item:session-delete');
  assert.equal(typeof MenuItem, 'function');

  const logic = exports.__logic;
  logic.setPendingRequest(null);
  let menuClosed = false;
  const tree = MenuItem({
    sessionId: 'session-aaa',
    displayTitle: '测试会话',
    t: (key) => key,
    useMenuOpenState: () => [false, () => { menuClosed = true; }],
  });

  assert.equal(tree.type, 'button');
  assert.equal(tree.props.role, 'menuitem');
  assert.match(tree.props.className, /sdel-menu-item/);
  assert.deepEqual(textsOf(tree), ['menu.deleteSession']);

  tree.props.onClick();
  assert.equal(menuClosed, true);
  assert.deepEqual(logic.getPendingRequest(), { sessionId: 'session-aaa', displayTitle: '测试会话' });
  logic.setPendingRequest(null);
});

test('行按钮：aria-label 与 title 使用同一文案', async () => {
  const { components } = await capturedComponents();
  const RowButton = components.get('sidebar.workspaces.session.row.action:session-delete');
  const tree = RowButton({ sessionId: 'session-aaa', displayTitle: '', t: (key) => key });
  assert.equal(tree.type, 'button');
  assert.equal(tree.props['aria-label'], 'menu.deleteSession');
  assert.equal(tree.props.title, 'menu.deleteSession');
  assert.match(tree.props.className, /sdel-icon-button/);
});

test('确认框：没有待确认请求时只渲染样式', async () => {
  const { components, exports } = await capturedComponents();
  const Dialog = components.get('shell.overlay:session-delete.dialog');
  exports.__logic.setPendingRequest(null);
  const tree = Dialog({ t: (key) => key });
  // 无请求时组件仍渲染 Fragment[style]（样式常驻，对话框不渲染）。
  const style = findNode(tree, (node) => node.type === 'style');
  assert.notEqual(style, undefined);
  assert.match(style.props.dangerouslySetInnerHTML.__html, /\.sdel-menu-item/);
});

test('确认框：checking 阶段渲染检查中与取消按钮', async () => {
  const tree = await renderDialog({ request: REQUEST, phase: 'checking' });
  const texts = textsOf(tree);
  assert.ok(texts.includes('dialog.title'));
  assert.ok(texts.includes('dialog.checking'));
  assert.ok(texts.includes('dialog.cancel'));
  assert.notEqual(findNode(tree, (node) => node.props?.role === 'dialog'), undefined);
});

test('确认框：idle attached 显示“稍后清理”文案与普通删除按钮', async () => {
  const tree = await renderDialog({ request: REQUEST, phase: 'ready', info: IDLE_INFO }, (key, params) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
  );
  const texts = textsOf(tree);
  assert.ok(texts.includes('dialog.descAttached'));
  assert.ok(texts.includes('dialog.confirm'));
  assert.equal(texts.includes('dialog.confirmRunning'), false);
  assert.ok(texts.includes('dialog.notice'));

  const confirmButton = findNode(tree, (node) => node.type === 'button' && textsOf(node).includes('dialog.confirm'));
  assert.match(confirmButton.props.className, /sdel-button-danger/);
});

test('确认框：running 显示“停止并删除”与运行中说明', async () => {
  const tree = await renderDialog({ request: REQUEST, phase: 'ready', info: RUNNING_INFO }, (key, params) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
  );
  const texts = textsOf(tree);
  assert.ok(texts.some((text) => text.startsWith('dialog.descRunning')));
  assert.ok(texts.includes('dialog.confirmRunning'));
});

test('确认框：cold 会话使用通用描述', async () => {
  const tree = await renderDialog({ request: REQUEST, phase: 'ready', info: COLD_INFO }, (key, params) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
  );
  const texts = textsOf(tree);
  assert.ok(texts.some((text) => text.startsWith('dialog.desc:')));
  assert.ok(texts.includes('dialog.confirm'));
});

test('确认框：failed 阶段显示错误与重试', async () => {
  const tree = await renderDialog({ request: REQUEST, phase: 'failed', error: '会话不存在' });
  const texts = textsOf(tree);
  assert.ok(texts.some((text) => text.includes('会话不存在')));
  assert.ok(texts.includes('dialog.cancel'));
  // failed 阶段的确认按钮复用作“重试”。
  assert.ok(texts.includes('dialog.confirm'));
});

test('确认框：成功 toast 在无对话框时也能渲染', async () => {
  const tree = await renderDialog({
    request: null,
    phase: 'idle',
    toast: { kind: 'info', text: 'toast.deferred' },
  });
  const toast = findNode(tree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('sdel-toast'));
  assert.notEqual(toast, undefined);
  assert.ok(textsOf(tree).includes('toast.deferred'));
});

test('确认框：标题为空时回落到“未命名会话”', async () => {
  const tree = await renderDialog({ request: { sessionId: 'session-aaa', displayTitle: '  ' }, phase: 'ready', info: COLD_INFO }, (key, params) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
  );
  assert.ok(textsOf(tree).some((text) => text.includes('dialog.untitled')));
});
