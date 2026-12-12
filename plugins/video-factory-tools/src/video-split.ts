import type { CanvasNodeContext, PluginCanvas, PluginMenu, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { BRIDGE, errorSummary, fetchResultBlob, nanoid, putMediaAsset } from "./bridge";
import { logError } from "./log";
import { toast } from "./toast";

/**
 * 视频按固定时长分段：节点工具栏一个按钮（和「片段重绘 / 深度拆解」同一排），
 * 右键菜单里也有一个同名项。
 *
 * 为什么切在服务端（任务台 2022）：画布这边是浏览器，没有视频编码器。
 * 音频那条（`builtin:audio-split`）能纯前端切，是因为 WebAudio 能解码、WAV 能自己写；
 * mp4 要重封装/重编码，只能交给 ffmpeg。所以流程是：
 *   源视频上传 → 任务台按段切 → 每段取回来 putMediaAsset 写进画布 → 新建节点 + 连线。
 *
 * 节点必须有自己的媒体（`storageKey`）：只挂 url 的节点 `hasNodeMedia` 是 false，
 * 会显示成空卡片，悬停预览也出不来。
 */
const GAP_X = 96;
const GAP_Y = 24;
const DEFAULT_SECONDS = "30";
const MAX_SECONDS = 600;

type SplitPart = {
  index: number;
  start: number;
  end: number;
  length: number;
  name: string;
  path: string;
  bytes: number;
};

function metaOf(node: ReadonlyCanvasNode): Record<string, any> {
  return (node.metadata || {}) as Record<string, any>;
}

/** 任务台里的服务端路径：第一次跑工具时上传过一次就记在节点上，后面直接复用。 */
async function ensureConsolePath(ctx: CanvasNodeContext): Promise<string> {
  const cached = String(metaOf(ctx.node).vfSourcePath || "").trim();
  if (cached) return cached;
  const storageKey = String(ctx.node.metadata?.storageKey || "").trim();
  const url = String(metaOf(ctx.node).url || "").trim();
  if (!storageKey && !url) throw new Error("这个视频节点没有可用的素材");
  const blob = await ctx.media.read(storageKey || undefined, url || undefined, ctx.scope.signal);
  let response: Response;
  try {
    response = await fetch(`${BRIDGE}/api/canvas/video-tools/upload`, {
      method: "POST",
      headers: {
        "Content-Type": blob.type || "video/mp4",
        "X-Filename": encodeURIComponent(ctx.node.title || "video.mp4"),
      },
      body: blob,
      signal: ctx.scope.signal,
    });
  } catch (error) {
    if (ctx.scope.signal.aborted) throw error;
    throw new Error(`连不上任务台 ${BRIDGE}（没启动？）：${errorSummary(error)}`);
  }
  const data = await response.json().catch(() => ({} as any));
  if (!response.ok || !data.path) throw new Error(data.error || "上传到任务台失败");
  await ctx.transact([{ type: "update_node", id: ctx.node.id, metadata: { vfSourcePath: data.path } } as any]);
  return String(data.path);
}

/** 段长从用户那儿取：默认 30 秒。取消返回 0。 */
export function askSeconds(): number {
  const raw = window.prompt(`每段多少秒？（默认 ${DEFAULT_SECONDS}；不够一整段的最后一段按剩下的长度出）`, DEFAULT_SECONDS);
  if (raw == null) return 0;
  const value = Number(String(raw).trim() || DEFAULT_SECONDS);
  if (!Number.isFinite(value) || value <= 0) {
    toast("每段秒数要填正数", "error");
    return 0;
  }
  return Math.min(MAX_SECONDS, Math.max(1, value));
}

/**
 * 切一条视频，并把每段挂成新节点（纵向排在源节点右侧）。
 *
 * 最后一段按剩余长度出，这是用户明确的口径，服务端不会把尾巴补齐或拉长。
 */
export async function splitVideoNode(ctx: CanvasNodeContext, seconds: number): Promise<void> {
  const total = Math.round(seconds);
  toast(`正在按 ${total} 秒一段切分…（长片要等一会儿）`, "info");
  const path = await ensureConsolePath(ctx);
  ctx.scope.signal.throwIfAborted();
  const response = await fetch(`${BRIDGE}/api/canvas/video-tools/split`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, seconds: total, title: ctx.node.title || "" }),
    signal: ctx.scope.signal,
  });
  const data = await response.json().catch(() => ({} as any));
  if (!response.ok || !data.ok) throw new Error(data.error || "分段失败");
  const parts: SplitPart[] = Array.isArray(data.parts) ? data.parts : [];
  if (!parts.length) throw new Error("没切出片段");

  // 原节点标题通常带着扩展名（`白蛇初遇.mp4`）。直接往后拼时间码，扩展名就跑到中间去了
  // ——`白蛇初遇.mp4 0.0-30.0s`，看着像另一个格式的文件。所以先把扩展名剥下来，
  // 拼完时间码再放回最后：`白蛇初遇 0.0-30.0s.mp4`。
  const rawTitle = String(ctx.node.title || "视频");
  const extMatch = /\.(mp4|mov|m4v|webm|mkv|avi|flv)$/i.exec(rawTitle.trim());
  const ext = extMatch ? extMatch[1].toLowerCase() : "mp4";
  const base = rawTitle
    .replace(/\.(mp4|mov|m4v|webm|mkv|avi|flv)$/i, "")
    .replace(/\s+\d+(?:\.\d+)?s?[–-]\d+(?:\.\d+)?s?$/, "");
  const width = Number(ctx.node.width) || 220;
  const height = Number(ctx.node.height) || 300;
  const naturalWidth = Number(metaOf(ctx.node).naturalWidth) || undefined;
  const naturalHeight = Number(metaOf(ctx.node).naturalHeight) || undefined;
  const x = ctx.node.position.x + ctx.node.width + GAP_X;
  type Op = Parameters<PluginCanvas["transact"]>[0][number];
  const ops: Op[] = [];
  const failed: string[] = [];
  let y = ctx.node.position.y;

  for (const part of parts) {
    ctx.scope.signal.throwIfAborted();
    let storageKey = "";
    let bytes = 0;
    try {
      const blob = await fetchResultBlob(part.path, ctx.scope.signal);
      const typed = blob.type ? blob : new Blob([blob], { type: "video/mp4" });
      storageKey = await putMediaAsset(typed, "video/mp4");
      bytes = typed.size;
    } catch (error) {
      failed.push(`第 ${part.index} 段`);
      logError("分段上传失败", error, { index: part.index, path: part.path });
      continue;
    }
    const id = `video-${Date.now()}-${nanoid(5)}`;
    ops.push({
      type: "add_node",
      node: {
        id,
        type: "video",
        title: `${base} ${part.start.toFixed(1)}-${part.end.toFixed(1)}s.${ext}`,
        position: { x, y },
        width,
        height,
        metadata: {
          status: "success",
          storageKey,
          mimeType: "video/mp4",
          bytes,
          ...(naturalWidth ? { naturalWidth } : {}),
          ...(naturalHeight ? { naturalHeight } : {}),
          vfSplitFrom: ctx.node.id,
          vfSplitRange: { start: part.start, end: part.end },
        },
      },
    } as any);
    ops.push({
      type: "connect_nodes",
      connection: { id: `conn-${nanoid(8)}`, fromNodeId: ctx.node.id, toNodeId: id },
    } as any);
    y += height + GAP_Y;
  }

  if (ops.length) await ctx.transact(ops);
  if (failed.length) {
    toast(`切了 ${parts.length} 段，其中 ${failed.length} 段没挂上（${failed.slice(0, 3).join("、")}）`, "warning");
  } else {
    toast(`已切成 ${parts.length} 段（每段 ${data.seconds || total} 秒）`, "success");
  }
}

/** 节点工具栏按钮的 run：先问段长，再切。 */
export async function splitVideoAction(ctx: CanvasNodeContext): Promise<void> {
  const seconds = askSeconds();
  if (!seconds) return;
  await splitVideoNode(ctx, seconds);
}

/**
 * 右键菜单项（和工具栏按钮同一个动作）。
 *
 * 选择段长用 `prompt`：这一步只要一个数字，自绘弹窗要多一个受控组件 + 状态，
 * 而画布上一屏几十个节点都在跟着重渲染。
 */
export const videoSplitMenu: PluginMenu = {
  id: "video-factory-tools:video-split",
  locations: ["canvas.nodeContext"],
  transform({ ctx, canvas, target, items }) {
    if (target.location !== "canvas.nodeContext") return items;
    const node = canvas.getNodes().find((item) => item.id === target.nodeId);
    if (!node || node.type !== "video") return items;
    if (!(node.metadata?.storageKey || metaOf(node).url)) return items;
    return [
      {
        id: "video-factory-tools:video-split:fixed",
        type: "action" as const,
        title: "按固定时长分段…",
        description: "填每段多少秒（默认 30），最后一段按剩余长度出",
        run: () => {
          const seconds = askSeconds();
          if (!seconds) return;
          const live = canvas.getNodes().find((item) => item.id === node.id);
          if (!live) {
            toast("这个节点已经不在了", "error");
            return;
          }
          // 菜单里没有 CanvasNodeContext，按工具栏那份的形状拼一个最小的出来
          const shaped = {
            plugin: ctx,
            scope: canvas.scope,
            media: ctx.media,
            images: ctx.images,
            node: live,
            transact: (ops: any) => canvas.transact(ops),
          } as unknown as CanvasNodeContext;
          void splitVideoNode(shaped, seconds).catch((error) => {
            if (canvas.signal.aborted) return;
            toast(`分段失败：${errorSummary(error)}`, "error");
          });
        },
      },
      { id: "video-factory-tools:video-split:separator", type: "separator" as const },
      ...items,
    ];
  },
};
