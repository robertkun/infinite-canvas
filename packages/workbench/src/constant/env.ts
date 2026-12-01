// 构建时由 Vite 注入；Node 测试等没有注入的环境按 dev 处理。
export const APP_VERSION = typeof __APP_VERSION__ === "undefined" ? "dev" : __APP_VERSION__;

export const DOCS_URL = import.meta.env?.VITE_DOC_URL || "https://docs.canvas.best";
