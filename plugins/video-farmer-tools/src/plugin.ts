import { createElement } from "react";
import { contribute, definePlugin } from "@infinite-canvas/plugin-sdk";
import { menus, nodeTools } from "@infinite-canvas/plugin-sdk/builtin";
import type { CanvasNodeContext, NodeToolContribution, PluginContext } from "@infinite-canvas/plugin-sdk";
import {
  captureFrame,
  deepDecompose,
  desubtitle,
  downloadVideo,
  extractAudio,
  fullscreenVideo,
  motionExtract,
  restyle,
  saveAsset,
  segmentRedraw,
  superres,
} from "./actions";
import { ensureDefaultImageSettings, ensureNodeBorderStyle } from "./appearance";
import { bridgeLog } from "./bridge";
import { watchCanvasRoute } from "./canvas-route";
import { bindImageRecovery, recover, stopImageRecovery } from "./image-recovery";
import { debugState, dbg, formatError, logError } from "./log";
import { pickAndAddReference, type SourceKey } from "./reference-gallery";
import { bindDecomposeResume, isDecomposeResumeBound, stopDecomposeResume } from "./resume";
import { toast } from "./toast";

type Run = (ctx: CanvasNodeContext) => void | Promise<void>;

/** 工具失败要有人看见：写日志 + 弹一条错误提示。 */
function wrap(run: Run, meta: { id: string; label: string }): Run {
  return async (ctx) => {
    const startedAt = Date.now();
    try {
      await run(ctx);
      dbg("info", "tool run ok", { tool: meta.id, ms: Date.now() - startedAt });
    } catch (error) {
      debugState.lastRun = { tool: meta, ms: Date.now() - startedAt, ok: false, error: formatError(error) };
      logError(`工具失败 ${meta.label}`, error, { tool: meta.id });
      toast(formatError(error), "error");
    }
  };
}

/** 视频工具栏只看文案就够；用文字当图标会和 label 叠成「高清 高清」。 */
function textOnlyIcon() {
  return createElement("span", {
    "aria-hidden": true,
    style: { display: "none", width: 0, height: 0, overflow: "hidden" },
  });
}

function videoTool(id: string, title: string, label: string, run: Run): NodeToolContribution {
  return {
    resolve(ctx) {
      if (ctx.node.type !== "video") return null;
      if (!ctx.node.metadata?.storageKey && !ctx.node.metadata?.url) return null;
      return { title, label, icon: textOnlyIcon(), run: () => wrap(run, { id, label })(ctx) };
    },
  };
}

function referenceIcon(paths: string[]) {
  return createElement(
    "svg",
    {
      className: "size-4",
      width: 16,
      height: 16,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 2,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    },
    paths.map((d, index) => createElement("path", { key: index, d })),
  );
}

/** 图片节点：从姿势 / 服装 / 人像三库挑一张参考图接到当前节点上游。 */
function imageReferenceTool(id: string, title: string, label: string, paths: string[], source: SourceKey): NodeToolContribution {
  return {
    resolve(ctx) {
      if (ctx.node.type !== "image") return null;
      return {
        title,
        label,
        icon: referenceIcon(paths),
        run: () => wrap((node) => pickAndAddReference(node, source), { id, label })(ctx),
      };
    },
  };
}

export default definePlugin({
  async setup(ctx: PluginContext) {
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
  },
  contributions: [
    contribute(nodeTools, {
      id: "video-farmer-tools:superres",
      value: videoTool("superres", "视频超分高清", "高清", superres),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:restyle",
      value: videoTool("restyle", "风格转绘", "转绘", restyle),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:segment",
      value: videoTool("segment", "按片段重绘", "片段重绘", segmentRedraw),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:deep",
      value: videoTool("deep", "深度拆解成全片拆解简报", "深度拆解", deepDecompose),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:desub",
      value: videoTool("desub", "去除字幕", "去字幕", desubtitle),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:audio",
      value: videoTool("audio", "提取音轨", "提取音频", extractAudio),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:motion",
      value: videoTool("motion", "提取动作白模", "动作提取", motionExtract),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:frame",
      value: videoTool("frame", "截取当前帧", "选帧", captureFrame),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:download",
      value: videoTool("download", "下载视频", "下载", downloadVideo),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:fullscreen",
      value: videoTool("fullscreen", "全屏播放", "全屏", fullscreenVideo),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:asset",
      value: videoTool("asset", "加入我的资产", "资产", saveAsset),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:pose-ref",
      value: imageReferenceTool(
        "pose-ref",
        "选一个姿势作为参考图",
        "姿势",
        ["M12 5a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z", "M12 8v6", "M12 14l-3 7", "M12 14l3 7", "M6 10l6-1 6 1"],
        "pose",
      ),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:outfit-ref",
      value: imageReferenceTool(
        "outfit-ref",
        "选一套服装作为参考图",
        "服装",
        ["M4 7l4-3 4 3 4-3 4 3-2 4v9H6v-9z", "M9 12h6"],
        "works",
      ),
    }),
    contribute(nodeTools, {
      id: "video-farmer-tools:portrait-ref",
      value: imageReferenceTool(
        "portrait-ref",
        "选一张人像作为参考图",
        "人像",
        ["M12 2a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z", "M4 22a8 8 0 0 1 16 0"],
        "portraits",
      ),
    }),
    // 生图任务完成但节点仍 loading 时补写结果：宿主靠菜单扩展把画布实例交给插件。
    contribute(menus, {
      id: "video-farmer-tools:image-task-recovery",
      value: {
        id: "video-farmer-tools:image-task-recovery",
        locations: ["canvas.extensions", "canvas.toolbar"],
        transform({ canvas, items }) {
          try {
            bindImageRecovery(canvas);
          } catch {
            /* 画布实例不可用时下次菜单打开再试 */
          }
          return items;
        },
      },
    }),
  ],
});
