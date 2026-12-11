import { createElement } from "react";
import type { CanvasNodeContext, NodeToolContribution } from "@infinite-canvas/plugin-sdk";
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
import { debugState, dbg, formatError, logError } from "./log";
import { pickAndAddReference, type SourceKey } from "./reference-gallery";
import { toast } from "./toast";
import { splitVideoAction } from "./video-split";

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

export const superresTool = videoTool("superres", "视频超分高清", "高清", superres);
export const restyleTool = videoTool("restyle", "风格转绘", "转绘", restyle);
export const segmentTool = videoTool("segment", "按片段重绘", "片段重绘", segmentRedraw);
export const deepTool = videoTool("deep", "深度拆解成全片拆解简报", "深度拆解", deepDecompose);
export const desubTool = videoTool("desub", "去除字幕", "去字幕", desubtitle);
export const audioTool = videoTool("audio", "提取音轨", "提取音频", extractAudio);
export const motionTool = videoTool("motion", "提取动作白模", "动作提取", motionExtract);
export const captureFrameTool = videoTool("frame", "截取当前帧", "选帧", captureFrame);
export const splitTool = videoTool("split", "按固定时长分段（默认 30 秒一段）", "分段", splitVideoAction);
export const downloadTool = videoTool("download", "下载视频", "下载", downloadVideo);
export const fullscreenTool = videoTool("fullscreen", "全屏播放", "全屏", fullscreenVideo);
export const assetTool = videoTool("asset", "加入我的资产", "资产", saveAsset);

export const portraitRefTool = imageReferenceTool(
  "portrait-ref",
  "选一张人物作为参考图",
  "人物",
  ["M12 2a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z", "M4 22a8 8 0 0 1 16 0"],
  "portraits",
);

export const outfitRefTool = imageReferenceTool(
  "outfit-ref",
  "选一套服装作为参考图",
  "服装",
  ["M4 7l4-3 4 3 4-3 4 3-2 4v9H6v-9z", "M9 12h6"],
  "works",
);

export const poseRefTool = imageReferenceTool(
  "pose-ref",
  "选一个姿态作为参考图",
  "姿态",
  ["M12 5a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z", "M12 8v6", "M12 14l-3 7", "M12 14l3 7", "M6 10l6-1 6 1"],
  "pose",
);
