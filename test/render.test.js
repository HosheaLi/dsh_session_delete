/**
 * 三个 slot 组件的渲染契约测试（替身 React，不依赖 react-dom）。
 *
 * 回归靶子：slot entry 首帧抛错会被宿主吞成“这一格空白”，侧栏菜单、行按钮和确认框都会消失。
 * 这里验证：无请求时确认框只渲染样式、菜单项/行按钮可渲染、点击菜单项会进入待确认状态、
 * 确认框在有待确认请求时渲染标题/描述/取消/删除四个关键结构。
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

/** 替身 React：createElement 产出纯对象树，hooks 只保存/返回初值，effect 不执行。 */
function createReact() {
  const effects = [];
  let stateCursor = 0;
  return {
    effects,
    api: {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
      useState: (initial) => {
        const value = typeof initial === 'function' ? initial() : initial;
        stateCursor += 1;
        return [value, () => {}];
      },
      useEffect: (fn) => {
        effects.push(fn);
      },
      useRef: (value) => ({ current: value }),
    },
  };
}

/** factory 出 exports；返回 React 替身与 exports，便于断言渲染树。 */
async function loadBundle() {
  const entry = await loadEntry();
  const react = createReact();
  const exports = entry.factory((name) => {
    if (name !== 'react') throw new Error(`不允许 require 平台种子之外的模块：${name}`);
    return react.api;
  });
  return { exports, react };
}

/** 捕获 apply 注册的三个组件（slot:name → 组件）。 */
async function capturedComponents() {
  const { exports, react } = await loadBundle();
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
  const logic = exports.__logic;
  logic.setPendingRequest(null);

  const tree = Dialog({ t: (key) => key });
  assert.equal(tree.type, 'style');
  assert.match(tree.props.dangerouslySetInnerHTML.__html, /\.sdel-menu-item/);
});

test('确认框：有待确认请求时渲染标题、描述、取消与删除按钮', async () => {
  const { components, exports } = await capturedComponents();
  const Dialog = components.get('shell.overlay:session-delete.dialog');
  const logic = exports.__logic;
  logic.setPendingRequest({ sessionId: 'session-aaa', displayTitle: '测试会话' });

  const tree = Dialog({ t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key) });

  const dialog = findNode(tree, (node) => node.props?.role === 'dialog');
  assert.notEqual(dialog, undefined);
  assert.equal(dialog.props['aria-modal'], 'true');

  const texts = textsOf(tree);
  assert.ok(texts.includes('dialog.title'));
  assert.ok(texts.includes('dialog.notice'));
  assert.ok(texts.some((text) => text.startsWith('dialog.desc:')));
  assert.ok(texts.includes('dialog.cancel'));
  assert.ok(texts.includes('dialog.confirm'));

  // 危险按钮带危险样式，取消按钮是普通描边按钮。
  const confirmButton = findNode(tree, (node) => node.type === 'button' && textsOf(node).includes('dialog.confirm'));
  assert.match(confirmButton.props.className, /sdel-button-danger/);
  const cancelButton = findNode(tree, (node) => node.type === 'button' && textsOf(node).includes('dialog.cancel'));
  assert.doesNotMatch(cancelButton.props.className, /sdel-button-danger/);

  logic.setPendingRequest(null);
});

test('确认框：标题为空时回落到“未命名会话”', async () => {
  const { components, exports } = await capturedComponents();
  const Dialog = components.get('shell.overlay:session-delete.dialog');
  const logic = exports.__logic;
  logic.setPendingRequest({ sessionId: 'session-aaa', displayTitle: '  ' });

  const tree = Dialog({ t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key) });
  assert.ok(textsOf(tree).some((text) => text.includes('dialog.untitled')));
  logic.setPendingRequest(null);
});
