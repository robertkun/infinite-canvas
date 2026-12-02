import { bridgeLog } from "./bridge";

type Level = "debug" | "info" | "warn" | "error";

const history: Array<Record<string, unknown>> = [];

/** 浏览器控制台里可查的状态：`__vfToolsDebug.lastError` / `.history`。 */
export const debugState = ((globalThis as any).__vfToolsDebug = (globalThis as any).__vfToolsDebug || {
  enabled: true,
  lastRun: null,
  lastError: null,
  history,
});

function stamp(): string {
  return new Date().toISOString().slice(11, 23);
}

/** 截断长字符串和超深对象，避免把整份 spec 或 Blob 塞进日志。 */
function safe(value: unknown, depth = 0): unknown {
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return value.length > 800 ? `${value.slice(0, 800)}…(+${value.length - 800})` : value;
  if (typeof value === "function") return `[Function ${(value as Function).name || "anonymous"}]`;
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack, cause: value.cause ? safe(value.cause, depth + 1) : undefined };
  }
  if (value instanceof Blob) return { blob: true, size: value.size, type: value.type };
  if (Array.isArray(value)) return depth > 3 ? `[Array(${value.length})]` : value.slice(0, 40).map((item) => safe(item, depth + 1));
  if (typeof value === "object") {
    if (depth > 3) return "[Object]";
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).slice(0, 60)) {
      try {
        out[key] = safe((value as any)[key], depth + 1);
      } catch (error) {
        out[key] = `[throw ${error}]`;
      }
    }
    return out;
  }
  return String(value);
}

export function dbg(level: Level, message: string, data?: unknown): void {
  if (!debugState.enabled && level === "debug") return;
  const payload = data === undefined ? undefined : safe(data);
  const line = `[video-factory-tools ${stamp()}] ${message}`;
  if (level === "error") console.error(line, payload ?? "");
  else if (level === "warn") console.warn(line, payload ?? "");
  else if (level === "info") console.info(line, payload ?? "");
  else console.debug(line, payload ?? "");
  debugState.history.push({ t: Date.now(), level, message, data: payload });
  if (debugState.history.length > 200) debugState.history.shift();
  bridgeLog(level, message, payload);
}

/** 展开 Error.cause 链（含嵌套的 PLUGIN_OPERATION_FAILED）。 */
function errorChain(error: unknown): Array<{ name: string; message: string; stack: string }> {
  const chain: Array<{ name: string; message: string; stack: string }> = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let i = 0; i < 8 && current != null; i++) {
    if (seen.has(current)) break;
    seen.add(current);
    if (current instanceof Error) {
      chain.push({ name: current.name || "Error", message: current.message || String(current), stack: current.stack || "" });
      current = current.cause;
    } else {
      chain.push({ name: typeof current, message: String(current), stack: "" });
      break;
    }
  }
  return chain;
}

/** 优先展示最内层的真实原因：外层「插件操作未完成」没有信息量。 */
export function formatError(error: unknown): string {
  const chain = errorChain(error);
  if (!chain.length) return String(error);
  const inner = [...chain].reverse().find((item) => item.message && !/插件操作未完成|PLUGIN_OPERATION_FAILED/i.test(item.message));
  const outer = chain[0];
  if (inner && outer && inner.message !== outer.message) return `${inner.message} ← ${outer.message}`;
  return (inner || outer)!.message || String(error);
}

export function logError(label: string, error: unknown, extra?: unknown): void {
  const detail = {
    label,
    summary: formatError(error),
    time: stamp(),
    extra: safe(extra),
    chain: errorChain(error),
    raw: safe(error),
    recentHistory: debugState.history.slice(-30),
  };
  debugState.lastError = detail;
  console.group(`%c[video-factory-tools] ERROR ${label}: ${detail.summary}`, "color:#f87171;font-weight:bold");
  console.error("detail:", detail);
  for (const [index, item] of detail.chain.entries()) {
    console.error(`#${index} ${item.name}: ${item.message}`);
    if (item.stack) console.error(item.stack);
  }
  console.error("tip: 查看 window.__vfToolsDebug.lastError / .history / .lastRun");
  console.groupEnd();
  dbg("error", label, detail);
}
