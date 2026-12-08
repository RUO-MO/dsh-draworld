/**
 * 宿主模拟器：让 index.js（DSH 插件）在不装 DSH 的情况下跑起来。
 *
 * 独立版和插件版共用同一份后端代码，靠的就是这一层：
 *   - index.js 要 ctx.get/inject/on、tools.register、webServer.register，
 *     这里全部给一个最小实现，行为对齐 DSH（服务永远“已就绪”，注册立即生效）。
 *   - webServer.register 收到的 prefix 路由被存下来，交给 server.mjs 挂到
 *     真实的 http.Server 上，于是插件里的 /canvas-api/* 原样可用。
 *
 * 这样做的意义：不用把 4600 行的 index.js 拆成两份。
 * 插件发版和桌面版走的永远是同一套文档存储、同一套复刻管线、同一套图层规则。
 */

export function createHost({ dir, log = () => {}, originRef = { value: "http://127.0.0.1:0" } } = {}) {
  const routes = [];
  const tools = new Map();
  const cleanups = [];

  const systemPrompt = {
    // DSH 用它往系统提示里插一段；独立版没有模型，收下就扔
    section(_name, _fn) {
      return () => {};
    },
    register() {
      return () => {};
    },
  };

  const agents = {
    list: () => [],
    get: () => null,
    has: () => false,
    current: null,
  };

  const toolsSvc = {
    register(def) {
      if (!def || !def.name) throw new Error("tool 需要 name 字段");
      tools.set(def.name, def);
      log(`注册工具 ${def.name}`);
      return () => tools.delete(def.name);
    },
    get: (name) => tools.get(name),
    list: () => [...tools.values()],
  };

  const webServer = {
    // 插件的 mount() 第一件事就是 getOrigin()，拿不到就直接放弃注册路由
    getOrigin: () => originRef.value,
    register(opt) {
      if (!opt || !opt.path || typeof opt.handler !== "function") {
        throw new Error("webServer.register 需要 { path, handler }");
      }
      routes.push(opt);
      log(`注册路由 ${opt.path}`);
      return () => {
        const i = routes.indexOf(opt);
        if (i >= 0) routes.splice(i, 1);
      };
    },
  };

  const services = { tools: toolsSvc, systemPrompt, agents, webServer };

  const ctx = {
    // DSH 的 cordis 容器按需注入；这里所有服务都已存在
    get: (name) => services[name],
    inject(_names, cb) {
      try {
        cb(services);
      } catch (err) {
        console.error("[host] inject 回调抛错：", err);
      }
      return () => {};
    },
    on() {
      return () => {};
    },
    effect(fn) {
      try {
        const d = fn();
        if (typeof d === "function") cleanups.push(d);
        return typeof d === "function" ? d : () => {};
      } catch (err) {
        console.error("[host] effect 抛错：", err);
        return () => {};
      }
    },
    pluginManager: { get: () => null, list: () => [] },
    ...services,
  };

  return {
    ctx,
    routes,
    tools,
    dir,
    dispose() {
      for (const fn of cleanups.splice(0)) {
        try {
          fn();
        } catch {
          /* ignore */
        }
      }
      routes.length = 0;
      tools.clear();
    },
  };
}

/**
 * 把插件注册的 prefix 路由拼成一个分发函数。
 * 返回 null 表示没有路由匹配。
 */
export function matchRoute(routes, req) {
  const url = new URL(req.url, "http://127.0.0.1");
  for (const r of routes) {
    if (r.kind === "exact") {
      if (url.pathname === r.path) return r;
      continue;
    }
    // prefix（默认）：路径等于前缀或在其下
    if (url.pathname === r.path || url.pathname.startsWith(`${r.path}/`)) return r;
  }
  return null;
}
