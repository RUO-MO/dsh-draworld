/**
 * 独立窗口的引导层。
 *
 * client.js 是给 DSH 客户端写的：它把自己注册成「右栏标签页 + 左栏面板 + 整页」三处内容。
 * 桌面版没有 DSH 的槽位系统，所以这里伪造一个够用的 ctx：
 *   - locale / effect / sidebarRightTabs 收下就完事；
 *   - slots.register('main', ...) 把整页组件截下来，直接铺满窗口。
 *
 * 之所以走"截获整页组件"而不是抄一份 UI：抄了就会和插件版分叉，
 * 以后每加一个功能都要改两遍。
 */
(function boot() {
  const React = window.React;
  const ReactDOM = window.ReactDOM;
  const { modules, dicts } = window.__xenra;

  const fail = (err) => {
    const box = document.getElementById('boot-error');
    box.style.display = 'block';
    box.textContent += '[boot] ' + (err && err.message ? err.message : err) + '\n' + ((err && err.stack) || '') + '\n';
  };

  if (!React || !ReactDOM) return fail(new Error('React 没加载上'));

  const entry = Object.values(modules)[0];
  if (typeof entry !== 'function') return fail(new Error('client.js 没注册模块'));

  let mod;
  try {
    mod = entry(window.__xenra.require);
  } catch (err) {
    return fail(err);
  }

  // ---- 语言包 -------------------------------------------------------------
  const render = (str, vars) => {
    if (!vars || typeof vars !== 'object') return str;
    return String(str).replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined ? m : String(vars[k])));
  };
  const locale = {
    register(ns, dict) {
      dicts.set(ns, dict);
      return () => {};
    },
    bind(ns) {
      const dict = dicts.get(ns) || {};
      const table = dict.zh || dict;
      return (key, vars) => render(table[key] === undefined ? key : table[key], vars);
    },
    t: (ns, key, vars) => {
      const dict = dicts.get(ns) || {};
      const table = dict.zh || dict;
      return render(table[key] === undefined ? key : table[key], vars);
    },
  };

  // ---- 槽位系统（只认 main）----------------------------------------------
  // client.js 的调用形式是 slots.register({ name, key, ... }, Component)
  let pageComp = null;
  const slots = {
    register(opts, comp) {
      const name = opts && typeof opts === "object" ? opts.name : opts;
      if (name === "main" && typeof comp === "function") pageComp = comp;
      return () => {};
    },
    inject(_name, fn) {
      try {
        fn();
      } catch (err) {
        console.warn("[boot] slot inject", err);
      }
      return () => {};
    },
  };

  const ctx = {
    effect(fn) {
      try {
        const d = fn();
        return typeof d === 'function' ? d : () => {};
      } catch (err) {
        console.warn('[boot] effect', err);
        return () => {};
      }
    },
    locale,
    slots,
    sidebarRightTabs: { register: () => () => {} },
    layout: { selectPanel: () => {} },
    sidebarRight: { openTab: () => {} },
  };

  try {
    if (typeof mod.apply === 'function') mod.apply(ctx);
    else if (typeof mod === 'function') mod(ctx);
  } catch (err) {
    return fail(err);
  }

  if (!pageComp) return fail(new Error('没有拿到整页组件（slots main 未注册）'));

  // 独立窗口就是一整页，不需要「返回对话 / 右栏画布」这两个按钮：
  // 这里刻意不传 onBack / onOpenTab，WorkspacePage 会自动把按钮藏掉。
  const t = locale.bind('xenraDraworld');
  const root = ReactDOM.createRoot(document.getElementById('root'));
  root.render(React.createElement(pageComp, { t }));

  // 方便调试：控制台能摸到插件暴露的纯算法
  window.__xenra.raw = mod;
  window.__xenra.ready = true;
})();
