/**
 * Node 测试环境补齐浏览器全局，必须在任何 store 模块之前加载：
 * - localStorage：zustand 的 persist 在模块加载时读取存储，缺了会静默退化成只读；
 * - __APP_VERSION__：真实构建由 Vite 注入 VERSION，缺了插件版本校验会把 host 当成 "dev"。
 */
const values = new Map<string, string>();

Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
        get length() { return values.size; },
        key: (index: number) => [...values.keys()][index] ?? null,
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, String(value)); },
        removeItem: (key: string) => { values.delete(key); },
        clear: () => values.clear(),
    },
});

(globalThis as { __APP_VERSION__?: string }).__APP_VERSION__ = "1.0.0";

export {};
