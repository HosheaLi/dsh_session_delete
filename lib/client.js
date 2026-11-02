/**
 * dsh-session-delete —— client 半边（浏览器）。
 *
 * 手写 bundle：`window.__ModuleLoader__.load({ id, factory })`，factory 内只 require
 * 平台种子 `react`。三个落点：
 *  1. `sidebar.workspaces.session.menu.item`：会话行 “…” 菜单里的“删除会话”（order 500，
 *     排在归档 400、复制 Session ID 450 之后）。
 *  2. `sidebar.workspaces.session.row.action`：行尾 hover 按钮（垃圾桶图标，order 300，
 *     排在归档 100、置顶 200 之后）。
 *  3. `shell.overlay`：frame-wide 确认框。侧栏行内渲染 Modal 会被滚动容器裁剪，宿主自己的
 *     归档确认框也走这个 slot。
 *
 * 三个 slot 组件通过模块级 `requestStore` 通信（它们是同一个 bundle 内的模块，scope 都是
 * root）。确认后调 `POST /api/session-delete/rpc`；Host 删文件并 emit
 * `api-session/removed`，客户端 SessionManager 会把该行摘掉 —— 因此 UI 不需要自己刷新列表。
 *
 * 样式只依赖 `--dsw-alias-*` 主题 token，控件 markup 按宿主同类控件手写（不 require
 * `@deepseek-ai/dsh-client-ui-primitives`：那会随宿主版本漂移，且不是平台种子）。
 *
 * @module dsh-session-delete/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require('react');
    const { createElement: h, useEffect, useRef, useState } = React;

    /** RPC 路径必须与 host 半边的 `RPC_PATH` 一致。 */
    const RPC_PATH = '/api/session-delete/rpc';

    /** 本插件的 locale 命名空间。 */
    const NS = 'dsh-session-delete';

    /** RPC 超时：删文件不该慢，但宿主挂起时不能把确认框永远挂在“正在删除…”。 */
    const RPC_TIMEOUT_MS = 20000;

    /** 内嵌字典（client bundle 不能 import JSON；plugin metadata 用 locale/*.json）。 */
    // 字典是**扁平键**：宿主的 locale 查找按字面 key 取（`dicts[locale][key]`），不做点号分段。
    const ZH = {
      'menu.deleteSession': '删除会话',
      'dialog.title': '永久删除会话？',
      'dialog.desc': '“{title}”将从本机永久删除：会话记录、消息文件与本地投影缓存都会被移除。此操作不可恢复。',
      'dialog.untitled': '未命名会话',
      'dialog.notice': '删除后无法恢复，也不会进入归档。',
      'dialog.cancel': '取消',
      'dialog.confirm': '永久删除',
      'dialog.pending': '正在删除…',
      'dialog.done': '会话已删除',
      'dialog.failed': '删除失败',
    };
    const EN = {
      'menu.deleteSession': 'Delete session',
      'dialog.title': 'Permanently delete this session?',
      'dialog.desc': '"{title}" will be permanently removed from this machine: its session record, message files, and local projection cache are deleted. This cannot be undone.',
      'dialog.untitled': 'Untitled session',
      'dialog.notice': 'Deleted sessions cannot be restored and are not moved to the archive.',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Delete permanently',
      'dialog.pending': 'Deleting…',
      'dialog.done': 'Session deleted',
      'dialog.failed': 'Delete failed',
    };

    /** 插件上下文（apply 时赋值，供组件读取 locale 快照）。 */
    let pluginCtx;

    /** 当前语言的字典；语言不认识时回落到英文。 */
    function dictionary() {
      let localeId = 'en';
      try {
        localeId = pluginCtx?.locale?.getSnapshot?.()?.id ?? pluginCtx?.locale?.getLocale?.()?.id ?? 'en';
      } catch {
        /* locale 服务缺席或形状变化：用默认字典，绝不因此让组件崩溃 */
      }
      return String(localeId).toLowerCase().startsWith('zh') ? ZH : EN;
    }

    /**
     * 取翻译函数：优先用 slot 注入的 `t`（它跟随宿主 locale 并带参数插值），
     * 没有时用内嵌字典自己插值。
     * @param props - slot 注入的组件 props。
     * @returns `(key, params?) => string`。
     */
    function useT(props) {
      return (key, params) => {
        if (typeof props?.t === 'function') return props.t(key, params);
        const template = dictionary()[key];
        if (typeof template !== 'string') return key;
        if (params === undefined) return template;
        return template.replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])));
      };
    }

    // ── 确认请求 store（菜单/行按钮 → overlay 确认框） ─────────────────────────

    /** 当前待确认的删除请求：`{ sessionId, displayTitle }` 或 null。 */
    let pendingRequest = null;
    const requestListeners = new Set();

    function setPendingRequest(next) {
      pendingRequest = next;
      for (const listener of requestListeners) listener();
    }

    function usePendingRequest() {
      const [value, setValue] = useState(pendingRequest);
      useEffect(() => {
        const listener = () => setValue(pendingRequest);
        requestListeners.add(listener);
        return () => requestListeners.delete(listener);
      }, []);
      return value;
    }

    /** 调用 host 的删除 RPC。 */
    async function deleteSession(sessionId) {
      let response;
      try {
        response = await fetch(RPC_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ method: 'deleteSession', args: { sessionId } }),
          signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
        });
      } catch (cause) {
        if (cause?.name === 'TimeoutError' || cause?.name === 'AbortError') {
          throw new Error(`请求超时（${RPC_TIMEOUT_MS / 1000} 秒未响应）`);
        }
        throw cause;
      }
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error(`RPC 返回了非 JSON（HTTP ${response.status}）`);
      }
      if (payload === null || typeof payload !== 'object' || payload.ok !== true) {
        throw new Error(payload?.error ?? `RPC 失败（HTTP ${response.status}）`);
      }
      return payload.value;
    }

    // ── 图标 ─────────────────────────────────────────────────────────────────

    /**
     * 垃圾桶图标（原创，线条与宿主 16px 图标同粗）。
     * @param props - `{ size? }`。
     * @returns svg 元素。
     */
    function TrashIcon({ size = 14 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('path', { d: 'M2.8 4.2h10.4' }),
        h('path', { d: 'M6.2 4.2V2.9c0-.5.4-.9.9-.9h1.8c.5 0 .9.4.9.9v1.3' }),
        h('path', { d: 'M4 4.2l.6 8.4c.05.8.7 1.4 1.5 1.4h3.8c.8 0 1.45-.6 1.5-1.4l.6-8.4' }),
        h('path', { d: 'M6.6 6.6v4.6' }),
        h('path', { d: 'M9.4 6.6v4.6' }),
      );
    }

    // ── 菜单项 ───────────────────────────────────────────────────────────────

    /**
     * “…” 菜单里的“删除会话”行。
     * @param props - `{ sessionId, displayTitle, useMenuOpenState, t }`。
     * @returns 菜单行按钮。
     */
    /** `useMenuOpenState` 缺席时的占位 hook（hook 必须无条件调用，只能给稳定替身）。 */
    function useNoMenuState() {
      return [false, () => {}];
    }

    function DeleteSessionMenuItem(props) {
      const { sessionId, displayTitle } = props;
      const t = useT(props);
      // owner 通过 slotInject 声明了 menuOpenState 工厂，因此这里通常一定有；替身只兜底。
      const useMenuOpenState = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState : useNoMenuState;
      const [, setMenuOpen] = useMenuOpenState();
      return h(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          className: 'sdel-menu-item',
          title: t('menu.deleteSession'),
          onClick: () => {
            // 菜单的键盘遍历与焦点归还在 owner 侧读 DOM，点击后由注入的 hook 关闭菜单。
            setMenuOpen(false);
            setPendingRequest({ sessionId, displayTitle });
          },
        },
        h(TrashIcon, { size: 14 }),
        h('span', { className: 'sdel-menu-label' }, t('menu.deleteSession')),
      );
    }

    // ── 行内 hover 按钮 ──────────────────────────────────────────────────────

    /**
     * 会话行尾的删除按钮（hover / 菜单打开时显示）。
     * @param props - `{ sessionId, displayTitle, t }`。
     * @returns 图标按钮。
     */
    function DeleteSessionRowButton(props) {
      const { sessionId, displayTitle } = props;
      const t = useT(props);
      return h(
        'button',
        {
          type: 'button',
          className: 'sdel-icon-button',
          'aria-label': t('menu.deleteSession'),
          title: t('menu.deleteSession'),
          onClick: () => setPendingRequest({ sessionId, displayTitle }),
        },
        h(TrashIcon, { size: 14 }),
      );
    }

    // ── 确认框 ───────────────────────────────────────────────────────────────

    /**
     * frame-wide 确认框。常驻渲染 `<style>`，没有待确认请求时只输出样式。
     * @param props - slot 注入的 props（只需要 `t`）。
     * @returns 样式 + 可选的对话框。
     */
    function DeleteSessionDialog(props) {
      const request = usePendingRequest();
      const t = useT(props);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      const cancelRef = useRef(null);

      const close = () => {
        if (busy) return;
        setPendingRequest(null);
        setError(null);
      };

      // 打开时把焦点放到“取消”（破坏性操作的安全默认），并支持 Escape 关闭。
      useEffect(() => {
        if (request === null) return undefined;
        setError(null);
        setBusy(false);
        const timer = setTimeout(() => cancelRef.current?.focus?.(), 0);
        const onKeyDown = (event) => {
          if (event.key === 'Escape' && !busy) {
            event.preventDefault();
            event.stopPropagation();
            setPendingRequest(null);
          }
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
          clearTimeout(timer);
          document.removeEventListener('keydown', onKeyDown, true);
        };
        // 只在打开的那一个请求上绑定；busy 变化不重绑（Escape 在 busy 时由 onKeyDown 自行忽略）。
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [request?.sessionId]);

      const confirm = () => {
        if (request === null || busy) return;
        setBusy(true);
        setError(null);
        deleteSession(request.sessionId)
          .then(() => {
            setBusy(false);
            setPendingRequest(null);
          })
          .catch((reason) => {
            setBusy(false);
            setError(reason instanceof Error ? reason.message : String(reason));
          });
      };

      const styleElement = h('style', {
        // 仅本插件 class 前缀；只引用主题 token。
        dangerouslySetInnerHTML: {
          __html: `
.sdel-menu-item{display:flex;align-items:center;gap:8px;box-sizing:border-box;width:100%;min-height:30px;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:18px;text-align:start;cursor:pointer;outline:none}
.sdel-menu-item:hover,.sdel-menu-item:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}
.sdel-menu-item svg{flex:none;color:var(--dsw-alias-state-error-primary)}
.sdel-menu-label{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sdel-icon-button{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;padding:0;border:0;border-radius:var(--dsw-radius-xs);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;outline:none}
.sdel-icon-button:hover,.sdel-icon-button:focus-visible{color:var(--dsw-alias-state-error-primary)}
.sdel-overlay{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;background:var(--dsw-alias-bg-mask,rgba(0,0,0,.45));pointer-events:auto}
.sdel-dialog{box-sizing:border-box;width:min(440px,calc(100vw - 48px));padding:20px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 16px 48px rgba(0,0,0,.28);font-size:13px;line-height:20px}
.sdel-title{margin:0 0 8px;font-size:16px;line-height:24px;font-weight:600}
.sdel-desc{margin:0 0 8px;color:var(--dsw-alias-label-secondary)}
.sdel-notice{margin:0;color:var(--dsw-alias-state-warn-primary);font-size:12px;line-height:18px}
.sdel-error{margin:10px 0 0;padding:6px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.sdel-status{margin:10px 0 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.sdel-footer{display:flex;justify-content:flex-end;gap:8px;margin-top:20px}
.sdel-button{box-sizing:border-box;height:30px;padding:0 14px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer;outline:none}
.sdel-button:hover{background:var(--dsw-alias-interactive-bg-hover)}
.sdel-button:disabled{cursor:not-allowed;opacity:.55}
.sdel-button-danger{border-color:transparent;background:var(--dsw-alias-state-error-primary);color:#fff}
.sdel-button-danger:hover{background:var(--dsw-alias-state-error-primary);filter:brightness(1.08)}
`,
        },
      });

      if (request === null) return styleElement;

      const title = typeof request.displayTitle === 'string' && request.displayTitle.trim() !== '' ? request.displayTitle : t('dialog.untitled');
      return h(
        React.Fragment,
        null,
        styleElement,
        h(
          'div',
          {
            className: 'sdel-overlay',
            onMouseDown: (event) => {
              if (event.target === event.currentTarget) close();
            },
          },
          h(
            'div',
            {
              className: 'sdel-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': 'sdel-dialog-title',
              onMouseDown: (event) => event.stopPropagation(),
            },
            h('h2', { className: 'sdel-title', id: 'sdel-dialog-title' }, t('dialog.title')),
            h('p', { className: 'sdel-desc' }, t('dialog.desc', { title })),
            h('p', { className: 'sdel-notice' }, t('dialog.notice')),
            busy && h('div', { className: 'sdel-status', role: 'status' }, t('dialog.pending')),
            error !== null && h('div', { className: 'sdel-error', role: 'alert' }, `${t('dialog.failed')}: ${error}`),
            h(
              'div',
              { className: 'sdel-footer' },
              h(
                'button',
                { type: 'button', className: 'sdel-button', ref: cancelRef, disabled: busy, onClick: close },
                t('dialog.cancel'),
              ),
              h(
                'button',
                { type: 'button', className: 'sdel-button sdel-button-danger', disabled: busy, onClick: confirm },
                busy ? t('dialog.pending') : t('dialog.confirm'),
              ),
            ),
          ),
        ),
      );
    }

    // ── 插件入口 ─────────────────────────────────────────────────────────────

    const inject = ['slots', 'locale'];

    /**
     * client 半边入口。
     * @param ctx - client 插件上下文。
     */
    function apply(ctx) {
      pluginCtx = ctx;

      ctx.effect(() => {
        const disposers = [];
        // 重复注册（HMR 新旧实例竞态）会抛错；字典只是锦上添花，组件还有内嵌字典兜底，
        // 所以这里绝不让注册失败打断插件的激活。
        try {
          disposers.push(ctx.locale.register(NS, 'zh', ZH));
          disposers.push(ctx.locale.register(NS, 'en', EN));
        } catch (error) {
          console.warn('session-delete: locale registration skipped:', error);
        }
        return () => {
          for (const dispose of disposers) dispose?.();
        };
      }, 'session-delete: locale');

      // 向未声明的 slot 注册会在加载时抛错，所以一律走 `slots.inject`。
      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.workspaces.session.menu.item', () =>
            ctx.slots.register(
              {
                name: 'sidebar.workspaces.session.menu.item',
                id: 'session-delete',
                order: 500,
                locale: NS,
              },
              DeleteSessionMenuItem,
            ),
          ),
        'session-delete: menu item',
      );

      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.workspaces.session.row.action', () =>
            ctx.slots.register(
              {
                name: 'sidebar.workspaces.session.row.action',
                id: 'session-delete',
                order: 300,
                locale: NS,
              },
              DeleteSessionRowButton,
            ),
          ),
        'session-delete: row action',
      );

      ctx.effect(
        () =>
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register(
              {
                name: 'shell.overlay',
                id: 'session-delete.dialog',
                order: 900,
                locale: NS,
              },
              DeleteSessionDialog,
            ),
          ),
        'session-delete: confirm dialog',
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    /** 供 node 端契约测试使用；浏览器侧无副作用。 */
    exports.__logic = {
      deleteSession,
      dictionary,
      ZH,
      EN,
      setPendingRequest,
      getPendingRequest: () => pendingRequest,
    };
    return module.exports;
  },
});
