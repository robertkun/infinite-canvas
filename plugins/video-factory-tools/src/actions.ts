import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { BRIDGE, bridgeLog, errorSummary, fetchJob, fetchResultBlob, findLatestJob, nanoid, pollJob, putImageAsset, putMediaAsset, startJob, type JobSegment, type JobStatus } from "./bridge";
import { fitSize, captureVideoFrame, canvasRects, findNodeVideo, GROUP_PAD_BOTTOM, GROUP_PAD_TOP, GROUP_PAD_X, imageNodeMetadata, placeFree, placeRight, type CanvasRect } from "./canvas-utils";
import { confirmRegenerate } from "./dialog";
import { claimJob, releaseJob, withAttachLock } from "./job-tracker";
import type { CanvasView } from "./attach-view";
import { logError } from "./log";
import { toast } from "./toast";

export function sourcePath(ctx: CanvasNodeContext): string {
  return String((ctx.node.metadata as any)?.vfSourcePath || "").trim();
}

/** 视频节点第一次跑工具时，把本地素材上传到任务台并记住路径。 */
export async function ensureSourcePath(ctx: CanvasNodeContext): Promise<string> {
  const existing = sourcePath(ctx);
  if (existing) return existing;
  const storageKey = String(ctx.node.metadata?.storageKey || "").trim();
  const url = String((ctx.node.metadata as any)?.url || "").trim();
  if (!storageKey && !url) throw new Error("这个视频节点没有可处理的本地素材");
  const blob = await ctx.media.read(storageKey || undefined, url || undefined, ctx.scope.signal);
  // 这一步是跨源上传，「网络层失败」多半是任务台没开或预检被拒，
  // 裸的 Failed to fetch 看不出原因，统一换成能看懂的提示。
  let upload: Response;
  try {
    upload = await fetch(`${BRIDGE}/api/canvas/video-tools/upload`, {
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
    throw new Error(`无法连接任务台 ${BRIDGE}：${errorSummary(error)}`);
  }
  const data = await upload.json().catch(() => ({}));
  if (!upload.ok || !data.path) throw new Error(data.error || "上传到任务台失败。请确认任务台已启动。");
  await ctx.updateMetadata({ vfSourcePath: data.path } as any);
  return String(data.path);
}

/**
 * 跑一个任务台动作并等它结束。
 * 刻意不绑 ctx.scope.signal：悬浮工具栏重建时会 abort，长任务会被误杀成「没反应」。
 */
async function runBridgeAction(ctx: CanvasNodeContext, action: string, params: Record<string, unknown>, label: string) {
  const path = await ensureSourcePath(ctx);
  toast(`${label}已开始（可能需要几分钟，请勿关闭画布）`);
  const started = await startJob({ action, path, title: ctx.node.title || "", params });
  let lastMessage = "";
  return pollJob(started.job_id, (status) => {
    const message = String(status.message || "").trim();
    if (message && message !== lastMessage) {
      lastMessage = message;
      toast(`${label}：${message}`);
    }
  });
}

export async function attachTextResult(
  ctx: CanvasView,
  job: JobStatus,
  title: string,
  existingId?: string,
  jobTag = "",
) {
  const text = String(job.result_text || "").trim() || "（无内容）";
  const height = Math.min(720, 240 + Math.ceil(text.length / 40) * 18);
  const tag = jobTag ? { vfJobId: jobTag } : {};
  if (existingId) {
    await ctx.transact([
      {
        type: "update_node",
        id: existingId,
        patch: { height, title },
        // errorDetails 清掉：刷新时宿主会先标成「生成已中断」，结果其实回来了
        metadata: { content: text, status: "success", errorDetails: undefined, fontSize: 13, ...tag },
      },
    ]);
    toast("全片拆解已写入画布", "success");
    return existingId;
  }
  const id = `text-${Date.now()}-${nanoid(5)}`;
  // 重新生成会再铺一张拆解卡，和旧卡同一个位置就会叠在一起；按最终高度先找空位。
  const anchor = placeRight(ctx, 420, height);
  const size = placeFree(occupiedRects(ctx), anchor.x, anchor.width, anchor.height, anchor.y, 32);
  await ctx.transact([
    {
      type: "add_node",
      node: {
        id,
        type: "text",
        title,
        position: { x: size.x, y: size.y },
        width: size.width,
        height: size.height,
        metadata: { content: text, status: "success", fontSize: 13, ...tag },
      },
    },
    { type: "connect_nodes", connection: { id: `conn-${nanoid(8)}`, fromNodeId: ctx.node.id, toNodeId: id } },
  ]);
  toast("全片拆解已写入画布", "success");
  return id;
}

export async function attachMediaResult(
  ctx: CanvasView,
  job: JobStatus,
  kind: "video" | "audio",
  title: string,
) {
  const resultPath = String(job.result_path || "").trim();
  if (!resultPath) throw new Error("任务完成但没有结果文件");
  // 长任务后不要绑 scope.signal，否则下载结果会被 abort
  const blob = await fetchResultBlob(resultPath);
  const mime = String(job.result_mime || blob.type || (kind === "audio" ? "audio/mp4" : "video/mp4"));
  const typed = blob.type ? blob : new Blob([blob], { type: mime });
  const storageKey = await putMediaAsset(typed, mime);
  const id = `${kind}-${Date.now()}-${nanoid(5)}`;
  const naturalW = Number(ctx.node.metadata?.naturalWidth || 576);
  const naturalH = Number(ctx.node.metadata?.naturalHeight || 1024);
  const fitted = kind === "audio" ? { width: 340, height: 120 } : fitSize(naturalW, naturalH);
  const pos = placeRight(ctx, fitted.width, fitted.height);
  await ctx.transact([
    {
      type: "add_node",
      node: {
        id,
        type: kind,
        title: String(job.result_title || title),
        position: { x: pos.x, y: pos.y },
        width: pos.width,
        height: pos.height,
        metadata: {
          status: "success",
          storageKey,
          mimeType: mime,
          bytes: typed.size,
          naturalWidth: kind === "video" ? naturalW : undefined,
          naturalHeight: kind === "video" ? naturalH : undefined,
        },
      },
    },
    { type: "connect_nodes", connection: { id: `conn-${nanoid(8)}`, fromNodeId: ctx.node.id, toNodeId: id } },
  ]);
  toast(`${title}已写入画布`, "success");
}

export async function createLoadingTextNode(ctx: CanvasView, title: string): Promise<string> {
  const id = `text-${Date.now()}-${nanoid(5)}`;
  // 进度卡最后会被结果正文替换、高度跟着变，按结果卡的最大高度占位，免得写完压住下面的卡。
  const anchor = placeRight(ctx, 420, 280);
  const size = placeFree(occupiedRects(ctx), anchor.x, anchor.width, 720, anchor.y, 32);
  const content = `${title}进行中…\n\n将输出：概况 · 一句话剧情 · 视觉基因 · 创作骨架 · 剧情片段。\n正在用视频理解模型看完整段视频，通常需要 1～5 分钟。\n任务在任务台后台跑，跑完会自动写回这张卡片——刷新页面也不用再点「深度拆解」。`;
  await ctx.transact([
    {
      type: "add_node",
      node: {
        id,
        type: "text",
        title: `${title}（进行中）`,
        position: { x: size.x, y: size.y },
        width: size.width,
        height: size.height,
        metadata: { content, status: "loading", fontSize: 13 },
      },
    },
    { type: "connect_nodes", connection: { id: `conn-${nanoid(8)}`, fromNodeId: ctx.node.id, toNodeId: id } },
  ]);
  return id;
}

type CastAsset = { kind: string; name: string; prompt: string; t: number; frame_path: string };

function normalizeAssets(raw: unknown): CastAsset[] {
  return (Array.isArray(raw) ? raw : [])
    .map((item: any) => ({
      kind: String(item?.kind || "其它").trim() || "其它",
      name: String(item?.name || "").trim(),
      prompt: String(item?.prompt || "").trim(),
      t: Number(item?.t ?? item?.time),
      frame_path: String(item?.frame_path || "").trim(),
    }))
    .filter((item) => item.name || item.prompt);
}

/** 结果里没有结构化 assets 时，从正文中抠出 `{"assets": [...]}` 那一段。 */
export function parseAssetsFromText(text: string): CastAsset[] {
  const raw = String(text || "");
  const marker = raw.search(/\{\s*"assets"\s*:/);
  if (marker < 0) return [];
  const source = raw.slice(marker);
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return [];
  try {
    return normalizeAssets(JSON.parse(source.slice(0, end))?.assets);
  } catch {
    return [];
  }
}

/**
 * 画布上现有的所有节点矩形，作为「别压到别人」的已占区。
 * 分组框本身也是节点，所以整组的位置会被算进去，新块不会落到组上。
 */
function occupiedRects(ctx: CanvasView): CanvasRect[] {
  try {
    return canvasRects(typeof ctx.getNodes === "function" ? ctx.getNodes() : []);
  } catch {
    return [];
  }
}

/** 把全片拆解里的角色 / 场景资产铺成卡片并建组。 */
export async function attachCastSceneGroup(
  ctx: CanvasView,
  job: JobStatus,
  decomposeNodeId: string,
  jobTag = "",
) {
  const fromJob = Array.isArray(job.result_assets) && job.result_assets.length > 0;
  const assets = normalizeAssets(fromJob ? job.result_assets : parseAssetsFromText(job.result_text || "")).slice(0, 12);
  if (!assets.length) {
    toast("未解析到角色/场景资产，仅写入了全片拆解", "info");
    return;
  }

  const origin = ctx.getNode?.(decomposeNodeId) || ctx.node;
  const anchorX = Number(origin?.position?.x ?? ctx.node.position.x);
  const anchorY = Number(origin?.position?.y ?? ctx.node.position.y);
  const anchorW = Number(origin?.width ?? 420);
  const anchorH = Number(origin?.height ?? 280);
  const cardW = 220;
  const gap = 24;
  const columns = Math.min(4, Math.max(2, assets.length));
  const memberIds: string[] = [];
  let framedCount = 0;

  // 整块先算好要占多大，再整块找空位，免得同一块里后面的卡压到前面的卡。
  // 占位按「整块 + 分组框留白」算：这块最后会建组，组框比卡片大一圈。
  const slotW = cardW + gap;
  const blockW = columns * slotW - gap;
  const blockH = Math.ceil(assets.length / columns) * slotW - gap;
  const boxW = blockW + GROUP_PAD_X * 2;
  const boxH = blockH + GROUP_PAD_TOP + GROUP_PAD_BOTTOM;
  const occupied = occupiedRects(ctx);
  // 优先放在视频节点正下方（那里本来是空的）；横向和片段列错开，不跟片段抢同一条带。
  // 下面也被占了（比如已经铺过片段）再往下顺延，总能找到不压人的位置。
  const belowY = anchorY + anchorH + 48;
  const box = placeFree(occupied, anchorX, boxW, boxH, belowY, gap);
  const baseX = box.x + GROUP_PAD_X;
  const baseY = box.y + GROUP_PAD_TOP;

  for (const [index, asset] of assets.entries()) {
    const id = `cast-${Date.now()}-${nanoid(5)}-${index}`;
    const position = {
      x: baseX + (index % columns) * slotW,
      y: baseY + Math.floor(index / columns) * slotW,
    };
    const title = `${asset.kind}·${asset.name || asset.kind}`;
    const timeLabel = Number.isFinite(asset.t) ? ` @${asset.t.toFixed(1)}s` : "";

    let node: Record<string, unknown> | null = null;
    if (asset.frame_path) {
      try {
        const blob = await fetchResultBlob(asset.frame_path);
        const stored = await putImageAsset(blob, "image/jpeg");
        const fitted = fitSize(stored.width || 768, stored.height || 768, cardW);
        framedCount += 1;
        node = {
          id,
          type: "image",
          title: `${title}${timeLabel}`,
          position,
          width: fitted.width,
          height: fitted.height,
          metadata: imageNodeMetadata(stored, { prompt: asset.prompt || title, ...(jobTag ? { vfJobId: jobTag } : {}) }),
        };
      } catch (error) {
        logError("关键帧上传失败", error, { title, frame_path: asset.frame_path, index });
        toast(`${title} 关键帧上传失败`, "info");
      }
    }
    if (!node) {
      node = {
        id,
        type: "text",
        title,
        position,
        width: cardW,
        height: 200,
        metadata: {
          content: `${title}${timeLabel}\n\n${asset.prompt || asset.name}`,
          status: "success",
          fontSize: 13,
          ...(jobTag ? { vfJobId: jobTag } : {}),
        },
      };
    }

    // 逐个写入：一次大批量 ops 撞上建组校验会让整组回滚
    try {
      await ctx.transact([
        { type: "add_node", node: node as any },
        { type: "connect_nodes", connection: { id: `conn-${nanoid(8)}`, fromNodeId: ctx.node.id, toNodeId: id } },
      ]);
    } catch (error) {
      logError("写入角色/场景节点失败", error, { index, id });
      throw error;
    }
    memberIds.push(id);
  }

  if (memberIds.length < 2) {
    toast(`已生成角色/场景卡片（${memberIds.length} 项，关键帧 ${framedCount}）`, "success");
    return;
  }
  try {
    await ctx.transact([
      { type: "group_nodes", ids: memberIds, id: `group-cast-${Date.now()}-${nanoid(5)}`, title: "角色与场景" } as any,
    ]);
    toast(`已生成「角色与场景」分组（${memberIds.length} 项，关键帧 ${framedCount}）`, "success");
  } catch (error) {
    logError("建组失败", error, { memberIds });
    toast(`参考图已生成 ${memberIds.length} 张，但分组失败`, "error");
  }
}

export function normalizeSegments(raw: unknown): JobSegment[] {
  return (Array.isArray(raw) ? raw : [])
    .map((item: any) => ({
      index: Number(item?.index || 0),
      start: Number(item?.start || 0),
      end: Number(item?.end || 0),
      duration: Number(item?.duration || 0),
      keyframe: Number(item?.keyframe ?? item?.start ?? 0),
      title: String(item?.title || "").trim(),
      prompt: String(item?.prompt || "").trim(),
      shot_prompt: String(item?.shot_prompt || "").trim(),
      frame_path: String(item?.frame_path || "").trim(),
      clip_path: String(item?.clip_path || "").trim(),
    }))
    .filter((item) => item.index > 0 && item.end > item.start);
}

/**
 * 深度拆解的分段结果：每个片段铺成一个「分组」，组里四张卡——
 * 片段提示词、关键帧图、片段视频、分镜提示词。按时间从上往下排，方便对照原片。
 *
 * 行高按这一行实际最高的卡片算（提示词卡能有 600 多高，写死行距会压住下一行），
 * 每行连分组框一起找空位，所以重新生成、刷新补铺都不会盖到已有内容。
 */
export async function attachSegmentGroups(
  ctx: CanvasView,
  job: JobStatus,
  decomposeNodeId: string,
  skipIndexes: Set<number> = new Set(),
  jobTag = "",
) {
  const segments = normalizeSegments(job.result_segments);
  if (!segments.length) return;
  const origin = ctx.getNode?.(decomposeNodeId) || ctx.node;
  const bandX = Number(origin?.position?.x ?? ctx.node.position.x) + Number(origin?.width ?? 420) + 96;
  const cursor = Number(origin?.position?.y ?? ctx.node.position.y);
  const promptW = 360;
  const cardGap = 26;
  const naturalW = Number(ctx.node.metadata?.naturalWidth || 576);
  const naturalH = Number(ctx.node.metadata?.naturalHeight || 1024);
  const media = fitSize(naturalW, naturalH, 300);
  // 已占区随着铺设增长：先把画布上现有的都算进去，每铺好一行再把这行和组框加进来
  const occupied = occupiedRects(ctx);

  let nextY = cursor;
  let made = 0;
  for (const seg of segments) {
    if (skipIndexes.has(seg.index)) continue;
    const stamp = `${Date.now()}-${nanoid(5)}-${seg.index}`;
    const tag = jobTag ? { vfJobId: jobTag } : {};

    const promptText = seg.prompt || `片段${seg.index}：${seg.start.toFixed(1)}–${seg.end.toFixed(1)}s（提示词生成失败，可点工具栏重跑）`;
    const promptH = Math.min(620, 180 + Math.ceil(promptText.length / 34) * 17);
    const shotText = seg.shot_prompt || `分镜 ${seg.index} · ${seg.start.toFixed(1)}-${seg.end.toFixed(1)}s\n（分镜提示词生成失败，可点工具栏重跑）`;
    const shotH = Math.min(620, 160 + Math.ceil(shotText.length / 34) * 17);

    // 每张卡先按「行首对齐」攒好，宽高确定后再统一算这一行的位置
    type Draft = { node: Record<string, unknown>; width: number; height: number };
    const drafts: Draft[] = [
      {
        node: {
          id: `seg-prompt-${stamp}`,
          type: "text",
          title: `片段${seg.index}提示词`,
          metadata: { content: promptText, status: "success", fontSize: 13, ...tag },
        },
        width: promptW,
        height: promptH,
      },
    ];

    if (seg.frame_path) {
      try {
        const blob = await fetchResultBlob(seg.frame_path);
        const stored = await putImageAsset(blob, "image/jpeg");
        const fitted = fitSize(stored.width || 768, stored.height || 768, 300);
        drafts.push({
          node: {
            id: `seg-frame-${stamp}`,
            type: "image",
            title: `镜${seg.index}关键帧`,
            metadata: imageNodeMetadata(stored, { prompt: promptText, ...tag }),
          },
          width: fitted.width,
          height: fitted.height,
        });
      } catch (error) {
        logError("片段关键帧上传失败", error, { index: seg.index, frame_path: seg.frame_path });
      }
    }

    if (seg.clip_path) {
      try {
        const blob = await fetchResultBlob(seg.clip_path);
        const typed = blob.type ? blob : new Blob([blob], { type: "video/mp4" });
        const storageKey = await putMediaAsset(typed, "video/mp4");
        drafts.push({
          node: {
            id: `seg-clip-${stamp}`,
            type: "video",
            title: `镜${seg.index}视频`,
            metadata: {
              status: "success",
              storageKey,
              mimeType: "video/mp4",
              bytes: typed.size,
              naturalWidth: naturalW,
              naturalHeight: naturalH,
              ...tag,
            },
          },
          width: media.width,
          height: media.height,
        });
      } catch (error) {
        logError("片段视频上传失败", error, { index: seg.index, clip_path: seg.clip_path });
      }
    }

    drafts.push({
      node: {
        id: `seg-shot-${stamp}`,
        type: "text",
        title: `镜${seg.index}分镜`,
        metadata: { content: shotText, status: "success", fontSize: 13, ...tag },
      },
      width: promptW,
      height: shotH,
    });

    const rowW = drafts.reduce((sum, item) => sum + item.width, 0) + cardGap * (drafts.length - 1);
    const rowH = Math.max(...drafts.map((item) => item.height));
    // 连分组框一起找空位：组框比成员大一圈，只看成员会算出重叠
    const box = placeFree(
      occupied,
      bandX - GROUP_PAD_X,
      rowW + GROUP_PAD_X * 2,
      rowH + GROUP_PAD_TOP + GROUP_PAD_BOTTOM,
      nextY,
      cardGap,
    );
    const rowX = box.x + GROUP_PAD_X;
    const rowY = box.y + GROUP_PAD_TOP;

    // 同一行内卡片依次右移；位置在写入前一次算好，落盘后不再改（改位置会多一条撤销记录）
    let offset = rowX;
    const cards = drafts.map((item) => {
      const card = {
        ...item.node,
        position: { x: offset, y: rowY },
        width: item.width,
        height: item.height,
      };
      offset += item.width + cardGap;
      return card;
    });

    try {
      // 一次一批写入：卡片之间相对位置固定，全部落盘后再建组，组框才不会算错
      await ctx.transact(
        cards.map((node) => ({ type: "add_node" as const, node: node as any })),
      );
    } catch (error) {
      logError("写入片段卡片失败", error, { index: seg.index });
      toast(`片段${seg.index}写入失败：${(error as Error)?.message || error}`, "error");
      continue;
    }
    const memberIds = cards.map((node) => String((node as any).id));

    try {
      await ctx.transact([
        {
          type: "group_nodes",
          ids: memberIds,
          id: `group-seg-${stamp}`,
          title: seg.title || `片段${seg.index}`,
        } as any,
      ]);
    } catch (error) {
      logError("片段建组失败", error, { index: seg.index, memberIds });
    }
    // 下一行从这一行下面接着排；组框和成员都算已占，后来的块不会插进来
    occupied.push(box);
    for (const card of cards) {
      occupied.push({
        x: Number((card as any).position.x),
        y: Number((card as any).position.y),
        width: Number((card as any).width),
        height: Number((card as any).height),
      });
    }
    nextY = box.y + box.height + cardGap;
    made += 1;
  }
  if (made > 0) toast(`已生成 ${made} 个片段分组（每组：提示词 / 关键帧 / 视频 / 分镜）`, "success");
  else toast("片段分组画布上已经有了，没有重复生成", "info");
}

const DECOMPOSE_TITLE = /全片拆解|深度拆解/;

/**
 * 挂在视频节点下游、标题像拆解结果的文本卡（进行中 / 已完成 / 失败都算）。
 * 连在下游或带着本节点 job 标记的才算这条视频的，别接错到别的视频上。
 */
export function findDecomposeTextNode(
  ctx: Pick<CanvasView, "getDownstream" | "getNodes">,
  knownJobIds: string[] = [],
): { id: string; status: string; jobId: string } | null {
  const shape = (item: any) => ({
    id: String(item.id),
    status: String((item.metadata as any)?.status || ""),
    jobId: String((item.metadata as any)?.vfJobId || ""),
  });
  try {
    const isDecomposeText = (item: any) => item.type === "text" && DECOMPOSE_TITLE.test(String(item.title || ""));
    // 先只看这条视频的下游，避免画布上多条视频时接到别人的拆解卡上
    const downstream = (typeof ctx.getDownstream === "function" ? ctx.getDownstream() : []).filter(isDecomposeText);
    if (downstream.length) {
      // 优先接上「进行中」那张；没有就取最后创建的（重新生成会保留旧卡，最新那张才是本次的）
      const hit =
        [...downstream].reverse().find((item) => (item.metadata as any)?.status === "loading") ||
        downstream[downstream.length - 1]!;
      return shape(hit);
    }
    // 下游没连上的：只认带着本节点 job 标记的那张，别动别的视频的卡
    const tagged = knownJobIds.filter(Boolean).length
      ? (typeof ctx.getNodes === "function" ? ctx.getNodes() : []).filter(
          (item) => isDecomposeText(item) && knownJobIds.includes(String((item.metadata as any)?.vfJobId || "")),
        )
      : [];
    if (!tagged.length) return null;
    const hit =
      [...tagged].reverse().find((item) => (item.metadata as any)?.status === "loading") || tagged[tagged.length - 1]!;
    return shape(hit);
  } catch {
    return null;
  }
}

/**
 * 画布上已经铺过的部分。刷新重连时只补缺的那几块，
 * 不然角色卡和片段分组会整组再生成一份，用户得手动删两遍。
 *
 * 按 metadata.vfJobId 认领：片段卡片没有连到视频节点上，getDownstream() 看不到它们，
 * 靠 job id 才分得清「这些是本次拆解的」和「别的视频的」。
 */
function canvasArtifacts(
  ctx: CanvasView,
  jobId: string,
): { cast: boolean; segments: Set<number> } {
  const segments = new Set<number>();
  let cast = false;
  let nodes: readonly any[] = [];
  try {
    nodes = typeof ctx.getNodes === "function" ? ctx.getNodes() : [];
  } catch {
    return { cast: false, segments };
  }
  const key = String(jobId || "").trim();
  const tagOf = (node: any) => String((node?.metadata as any)?.vfJobId || "").trim();
  // 整张画布一张带标记的卡都没有：是打标记之前铺的老画布，按标题认，免得整组再来一遍。
  // 只要画布上有标记，说明是新画布，没标记的一律不算（可能是别的视频的旧片段）。
  const legacy = !nodes.some((node) => tagOf(node));
  for (const node of nodes) {
    const tag = tagOf(node);
    if (!tag && !legacy) continue;
    if (tag && tag !== key) continue;
    if (String(node?.id || "").startsWith("cast-")) cast = true;
    const hit = String(node?.title || "").match(/^(?:片段|镜)(\d+)/);
    if (hit) segments.add(Number(hit[1]));
  }
  return { cast, segments };
}

function describeJobTime(job: JobStatus): string {
  const stamp = Number((job as any).updated_at || (job as any).created_at || 0);
  if (!Number.isFinite(stamp) || stamp <= 0) return "上次";
  const date = new Date(stamp * 1000);
  return `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function jobHasResult(job: JobStatus | null): job is JobStatus {
  return Boolean(
    job &&
      job.status === "ready" &&
      (job.result_text || (Array.isArray(job.result_segments) && job.result_segments.length > 0)),
  );
}

function segmentCount(job: JobStatus): number {
  return Array.isArray(job.result_segments) ? job.result_segments.length : 0;
}

function looksCancelled(error: unknown, signal?: AbortSignal): boolean {
  // 插件卸载 / 切画布时 scope 会 abort，这时 fetch 报的不一定是 AbortError
  if (signal?.aborted) return true;
  const text = String((error as Error)?.message || error || "");
  return /插件已停用|PLUGIN_INACTIVE|Abort/i.test(text);
}

/**
 * 连接断掉时报的是 `TypeError: Failed to fetch`，不是 `AbortError`。
 *
 * 页面跳转、插件重载、任务台重启都会这样。它和「任务真的失败」是两件事：
 * 任务在任务台那边照样跑，打断的只是这一次轮询。
 */
function looksNetworkDrop(error: unknown): boolean {
  const text = String((error as Error)?.message || error || "");
  return /Failed to fetch|NetworkError|Load failed|network request failed|net::ERR/i.test(text);
}

/**
 * 深度拆解的入口。
 *
 * 长任务（1～5 分钟）刻意不绑页面生命周期：
 * - job_id 先写进视频节点，页面刷新后按钮再点时能认领上次的结果；
 * - 任务台那边也把状态落盘，节点上的 id 丢了还能按视频路径找回来；
 * - 已有结果时先问一句，避免手一滑又花一遍视频理解和 LLM 的钱。
 *
 * 已有结果时只问「取消 / 重新生成」两个选项：点「取消」永远什么都不做，
 * 不会因为点错一个按钮就重跑几分钟的视频理解；上次的结果还没写进画布就直接写，不再多问一遍。
 */
export async function deepDecompose(ctx: CanvasNodeContext) {
  const path = await ensureSourcePath(ctx);
  const meta = (ctx.node.metadata || {}) as any;
  const rememberedId = String(meta.vfDeepJobId || "").trim();
  const attachedId = String(meta.vfDeepAttachedJobId || "").trim();

  let existing: JobStatus | null = null;
  if (rememberedId) existing = await fetchJob(rememberedId);
  if (!existing) existing = await findLatestJob("deep_decompose", path);

  const onCanvas = findDecomposeTextNode(ctx, [rememberedId, attachedId]);
  // 那张卡已经是 success 且属于这次结果：结果确实在画布上。
  // error / 空状态说明上次没写完，要补
  const alreadyOnCanvas = Boolean(existing && onCanvas && onCanvas.status === "success" && onCanvas.jobId === existing.id);

  let force = false;
  if (jobHasResult(existing)) {
    if (!alreadyOnCanvas) {
      // 任务台有结果、画布上没有：直接铺回来，不花钱也不花时间。
      // 要重新生成的话，铺完之后再点一次「深度拆解」就会出现「取消 / 重新生成」。
      toast("用上次的拆解结果，不重新生成（要重跑请再点一次「深度拆解」）");
      await attachDecomposeResult(
        ctx,
        existing,
        onCanvas && onCanvas.status !== "success" ? onCanvas.id : undefined,
      );
      try {
        await ctx.updateMetadata({ vfDeepAttachedJobId: String(existing.id || "") } as any);
      } catch {
        /* ignore */
      }
      return;
    }
    const count = segmentCount(existing);
    const choice = await confirmRegenerate({
      title: "这条视频已经拆解过了",
      lines: [
        `${describeJobTime(existing)} 已拆解${count ? `，共 ${count} 个片段` : ""}，结果已经在画布上了。`,
        "重新生成会重新看一遍视频、重写全部提示词，通常要几分钟；新结果会另外铺一份，旧卡片保留。",
      ],
    });
    if (choice !== "regenerate") {
      toast("保持现状，没有改动");
      return;
    }
    force = true;
  }

  // 正在跑的任务永远接上，不并排开第二个——两个任务抢同一个输出目录会互相覆盖
  const running = !force && existing && existing.status === "running" ? existing : null;
  // 重新生成要新开一张卡（旧结果留着对照）；已完成的卡也不覆盖，其余情况接在旧卡上改写
  const reuseCard = !force && onCanvas && onCanvas.status !== "success";
  const loadingId = reuseCard ? onCanvas.id : await createLoadingTextNode(ctx, "全片拆解");

  toast(
    running
      ? "接着上次没跑完的拆解继续（结果会写进当前画布）"
      : "全片拆解已开始：右侧会出现「进行中」节点（通常 1～5 分钟）",
  );

  let jobId = String(running?.id || rememberedId || "").trim();
  try {
    if (!running) {
      const started = await startJob({
        action: "deep_decompose",
        path,
        title: ctx.node.title || "",
        params: force ? { force: true } : {},
      });
      jobId = String(started.job_id || "").trim();
      if (started.reused_job) toast("这条视频已经在处理，直接接上进度");
      if (force) toast("已重新生成：新结果会另外铺一份，旧卡片可手动删除");
    }
    if (jobId) {
      // 前台已经有人接了，刷新后的自动接回先让一让
      claimJob(jobId);
      // 记在视频节点上：刷新后不用问任务台也能找回
      try {
        await ctx.updateMetadata({ vfDeepJobId: jobId } as any);
      } catch {
        /* 元数据写不进去也不影响任务本身 */
      }
    }

    let lastMessage = "";
    const job = await pollJob(jobId, async (status) => {
      const message = String(status.message || "").trim();
      if (!message || message === lastMessage) return;
      lastMessage = message;
      toast(`全片拆解：${message}`);
      try {
        await ctx.transact([
          {
            type: "update_node",
            id: loadingId,
            metadata: {
              content: `全片拆解进行中…\n\n概况 / 视觉基因 / 创作骨架 / 剧情片段\n\n${message}\n\n任务在后台继续，跑完会自动写回这张卡片，刷新页面也不用再点按钮。`,
              status: "loading",
              fontSize: 13,
            },
          },
        ]);
      } catch {
        /* 节点已被删或页面已刷新，忽略进度回写 */
      }
    });

    await withAttachLock(() => attachDecomposeResult(ctx, job, loadingId, { skipExisting: !force }));
    try {
      await ctx.updateMetadata({ vfDeepAttachedJobId: String(job.id || jobId) } as any);
    } catch {
      /* ignore */
    }
  } catch (error) {
    if (looksCancelled(error, ctx.scope.signal)) {
      // 页面刷新 / 插件重载导致写回被取消：任务还在任务台跑，刷新后会由 resume 自动接回
      toast("页面刷新打断了写回，任务仍在后台继续；结果跑完会自动写回画布", "info");
      bridgeLog("warn", "全片拆解写回被取消（页面刷新或插件重载）", { jobId, path });
      return;
    }
    if (jobId && looksNetworkDrop(error)) {
      // 连接断了不等于任务失败：先问一句任务台还在不在跑。
      // 只有「问到了、任务确实还活着」才压掉失败卡片；问不到就照实报失败，
      // 不把「连不上任务台」也伪装成「在后台继续」。
      const alive = await fetchJob(jobId);
      if (alive && alive.status === "ready") {
        bridgeLog("warn", "全片拆解连接中断，任务其实已跑完，直接写回", { jobId, path });
        try {
          await withAttachLock(() =>
            attachDecomposeResult(ctx, alive, loadingId, { skipExisting: !force }),
          );
          await ctx.updateMetadata({ vfDeepAttachedJobId: String(alive.id || jobId) } as any);
          toast("连接断了一下，任务其实已经跑完，结果已写回画布", "info");
          return;
        } catch {
          toast("结果已经跑完，但写回时连接又断了；刷新页面会自动接回", "info");
          return;
        }
      }
      if (alive && alive.status === "running") {
        bridgeLog("warn", "全片拆解连接中断，任务仍在任务台后台继续", { jobId, path });
        toast("连接断了一下，任务还在任务台后台跑；跑完会自动写回，刷新也不会丢", "info");
        return;
      }
    }
    const details = `全片拆解失败：${(error as Error)?.message || error}\n\n（完整堆栈见浏览器控制台 [video-factory-tools]）`;
    try {
      await ctx.transact([
        {
          type: "update_node",
          id: loadingId,
          patch: { title: "全片拆解（失败）" },
          metadata: {
            content: details,
            // 文本节点在 error 状态只显示 errorDetails
            errorDetails: details,
            status: "error",
            fontSize: 13,
          } as any,
        },
      ]);
    } catch {
      /* ignore */
    }
    logError("全片拆解失败", error, { loadingId, path });
    throw error;
  } finally {
    // 前台这次已经收尾：刷新后的自动接回可以接手，不会重复写
    if (jobId) releaseJob(jobId);
  }
}

/** 把一次任务的结果铺进画布：正文卡 + 角色与场景分组 + 每片段一个分组。 */
export async function attachDecomposeResult(
  ctx: CanvasView,
  job: JobStatus,
  loadingId?: string,
  { skipExisting = true }: { skipExisting?: boolean } = {},
) {
  const jobTag = String(job.id || "").trim();
  const decomposeId = await attachTextResult(
    ctx,
    job,
    String(job.result_title || "全片拆解"),
    loadingId,
    jobTag,
  );
  if (!skipExisting) {
    // 用户明确要求重新生成：完整铺一份新的，旧卡片留着对照
    await attachCastSceneGroup(ctx, job, decomposeId, jobTag);
    await attachSegmentGroups(ctx, job, decomposeId, new Set(), jobTag);
    return;
  }
  // 刷新重连时画布上可能已经有一半结果：只补缺的，避免整组重复
  const have = canvasArtifacts(ctx, jobTag);
  if (!have.cast) await attachCastSceneGroup(ctx, job, decomposeId, jobTag);
  await attachSegmentGroups(ctx, job, decomposeId, have.segments, jobTag);
}

export async function superres(ctx: CanvasNodeContext) {
  const job = await runBridgeAction(ctx, "superres", {}, "高清");
  await attachMediaResult(ctx, job, "video", "高清");
}

export async function restyle(ctx: CanvasNodeContext) {
  const style = window.prompt("转绘风格：anime / comic / watercolor / 3d / sketch / cyberpunk", "anime");
  if (style == null) return;
  const prompt = window.prompt("补充提示词（可留空）", "") ?? "";
  const job = await runBridgeAction(ctx, "restyle", { style: style.trim() || "anime", prompt }, "转绘");
  await attachMediaResult(ctx, job, "video", "转绘");
}

export async function segmentRedraw(ctx: CanvasNodeContext) {
  const path = await ensureSourcePath(ctx);
  const listed = await startJob({ action: "list_cuts", path });
  const clips = listed.clips || [];
  if (!clips.length) {
    const ok = window.confirm("还没有切割片段。是否按约 5 秒自动切割后再重绘第一段？");
    if (!ok) return;
  }
  let clipId = clips[0]?.id || "";
  if (clips.length > 1) {
    const labels = clips.map((clip, index) => `${index + 1}. ${clip.id} ${clip.label || ""}`).join("\n");
    const pick = window.prompt(`选择片段编号或 id：\n${labels}`, "1");
    if (pick == null) return;
    const number = Number(pick);
    clipId = Number.isFinite(number) && number >= 1 && number <= clips.length ? clips[number - 1]!.id : pick.trim() || clipId;
  }
  const prompt = window.prompt("片段重绘提示词", "保持原镜头运动与主体动作，画面更清晰、风格统一地重绘这一段。") ?? "";
  const job = await runBridgeAction(ctx, "segment_redraw", { clip_id: clipId, prompt, step: 5 }, "片段重绘");
  await attachMediaResult(ctx, job, "video", "片段重绘");
}

export async function desubtitle(ctx: CanvasNodeContext) {
  const job = await runBridgeAction(ctx, "desubtitle", {}, "去字幕");
  await attachMediaResult(ctx, job, "video", "去字幕");
}

export async function extractAudio(ctx: CanvasNodeContext) {
  const job = await runBridgeAction(ctx, "extract_audio", {}, "提取音频");
  await attachMediaResult(ctx, job, "audio", "提取音频");
}

export async function motionExtract(ctx: CanvasNodeContext) {
  const job = await runBridgeAction(ctx, "motion_extract", {}, "动作提取");
  await attachMediaResult(ctx, job, "video", "动作提取");
}

/** 从画布里的播放器截一帧，存成图片节点。 */
export async function captureFrame(ctx: CanvasNodeContext) {
  const video = findNodeVideo(ctx.node.id);
  if (!video) throw new Error("找不到视频播放器");
  const blob = await captureVideoFrame(video);
  const stored = await putImageAsset(blob, "image/png");
  const fitted = fitSize(stored.width || video.videoWidth, stored.height || video.videoHeight, 340);
  const pos = placeRight(ctx, fitted.width, fitted.height);
  const id = `image-${Date.now()}-${nanoid(5)}`;
  await ctx.transact([
    {
      type: "add_node",
      node: {
        id,
        type: "image",
        title: "选帧",
        position: { x: pos.x, y: pos.y },
        width: pos.width,
        height: pos.height,
        metadata: imageNodeMetadata(stored),
      },
    },
    { type: "connect_nodes", connection: { id: `conn-${nanoid(8)}`, fromNodeId: ctx.node.id, toNodeId: id } },
  ]);
  toast("已截取帧", "success");
}

export async function downloadVideo(ctx: CanvasNodeContext) {
  const storageKey = String(ctx.node.metadata?.storageKey || "").trim();
  const url = String((ctx.node.metadata as any)?.url || "").trim();
  const blob = await ctx.media.read(storageKey || undefined, url || undefined, ctx.scope.signal);
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = ctx.node.title || "video.mp4";
  anchor.click();
  URL.revokeObjectURL(href);
}

export async function fullscreenVideo(ctx: CanvasNodeContext) {
  const video = findNodeVideo(ctx.node.id);
  if (!video?.requestFullscreen) throw new Error("找不到可全屏的视频");
  await video.requestFullscreen();
}

export async function saveAsset(ctx: CanvasNodeContext) {
  try {
    await ctx.commands.execute("builtin:save-asset" as any, { nodeId: ctx.node.id } as any, { scope: ctx.scope });
    toast("已加入资产", "success");
  } catch {
    toast("请使用内置「存资产」；若工具栏已有同名按钮可点那个", "info");
  }
}
