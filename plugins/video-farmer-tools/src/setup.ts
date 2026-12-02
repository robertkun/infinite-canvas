import type { PluginContext } from "@infinite-canvas/plugin-sdk";
import { ensureDefaultImageSettings, ensureNodeBorderStyle } from "./appearance";
import { bridgeLog } from "./bridge";
import { watchCanvasRoute } from "./canvas-route";
import { recover, stopImageRecovery } from "./image-recovery";
import { debugState, dbg } from "./log";
import { bindDecomposeResume, isDecomposeResumeBound, stopDecomposeResume } from "./resume";

export async function setup(ctx: PluginContext) {
  ensureNodeBorderStyle();
  ensureDefaultImageSettings();
  dbg("info", "plugin loaded — 日志会同步到任务台终端", {
    debug: debugState.enabled,
    tip: "浏览器看 Console；任务台看 python3 scripts/task_console.py 窗口（[plugin/…]）",
  });
  bridgeLog("info", "plugin setup ping → task_console", { href: String(globalThis.location?.href || "") });

  const offRoute = watchCanvasRoute();
  const offFinished = ctx.on("model.call.finished", (event) => {
    if (event?.status === "success" && event?.kind === "image") void recover();
  });
  // 画布实例要等宿主挂上会话才有；刷完页面先等它，再把「自动接回结果」挂上去。
  // 切画布会让旧绑定的 signal 中止，所以这里盯着，失效了就重新绑。
  const bindResume = () => {
    if (isDecomposeResumeBound()) return;
    try {
      bindDecomposeResume(ctx.canvas());
    } catch {
      /* 画布还没挂上，下一轮再试 */
    }
  };
  bindResume();
  const resumeTimer = window.setInterval(bindResume, 1500);
  ctx.onDispose(() => {
    offFinished();
    offRoute();
    window.clearInterval(resumeTimer);
    stopImageRecovery();
    stopDecomposeResume();
  });
}
