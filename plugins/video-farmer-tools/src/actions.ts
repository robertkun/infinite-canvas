import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { BRIDGE, fetchResultBlob, nanoid, pollJob, putImageAsset, putMediaAsset, startJob, type JobSegment, type JobStatus } from "./bridge";
import { fitSize, captureVideoFrame, findNodeVideo, imageNodeMetadata, placeRight } from "./canvas-utils";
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
  const upload = await fetch(`${BRIDGE}/api/canvas/video-tools/upload`, {
    method: "POST",
    headers: {
      "Content-Type": blob.type || "video/mp4",
      "X-Filename": encodeURIComponent(ctx.node.title || "video.mp4"),
    },
    body: blob,
    signal: ctx.scope.signal,
  });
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

export async function attachTextResult(ctx: CanvasNodeContext, job: JobStatus, title: string, existingId?: string) {
  const text = String(job.result_text || "").trim() || "（无内容）";
  const height = Math.min(720, 240 + Math.ceil(text.length / 40) * 18);
  if (existingId) {
    await ctx.transact([
      { type: "update_node", id: existingId, patch: { height, title }, metadata: { content: text, status: "success", fontSize: 13 } },
    ]);
    toast("全片拆解已写入画布", "success");
    return existingId;
  }
  const id = `text-${Date.now()}-${nanoid(5)}`;
  const size = placeRight(ctx, 420, height);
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
        metadata: { content: text, status: "success", fontSize: 13 },
      },
    },
    { type: "connect_nodes", connection: { id: `conn-${nanoid(8)}`, fromNodeId: ctx.node.id, toNodeId: id } },
  ]);
  toast("全片拆解已写入画布", "success");
  return id;
}

export async function attachMediaResult(
  ctx: CanvasNodeContext,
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

export async function createLoadingTextNode(ctx: CanvasNodeContext, title: string): Promise<string> {
  const id = `text-${Date.now()}-${nanoid(5)}`;
  const size = placeRight(ctx, 420, 280);
  const content = `${title}进行中…\n\n将输出：概况 · 一句话剧情 · 视觉基因 · 创作骨架 · 剧情片段。\n正在用视频理解模型看完整段视频，通常需要 1～5 分钟。\n请保持任务台与画布页面打开。`;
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

/** 把全片拆解里的角色 / 场景资产铺成卡片并建组。 */
export async function attachCastSceneGroup(ctx: CanvasNodeContext, job: JobStatus, decomposeNodeId: string) {
  const fromJob = Array.isArray(job.result_assets) && job.result_assets.length > 0;
  const assets = normalizeAssets(fromJob ? job.result_assets : parseAssetsFromText(job.result_text || "")).slice(0, 12);
  if (!assets.length) {
    toast("未解析到角色/场景资产，仅写入了全片拆解", "info");
    return;
  }

  const origin = ctx.getNode?.(decomposeNodeId) || ctx.node;
  const baseX = Number(origin?.position?.x ?? ctx.node.position.x) + Number(origin?.width ?? 420) + 48;
  const baseY = Number(origin?.position?.y ?? ctx.node.position.y) + Number(origin?.height ?? 280) + 48;
  const cardW = 220;
  const gap = 24;
  const columns = Math.min(4, Math.max(2, assets.length));
  const memberIds: string[] = [];
  let framedCount = 0;

  for (const [index, asset] of assets.entries()) {
    const id = `cast-${Date.now()}-${nanoid(5)}-${index}`;
    const position = {
      x: baseX + (index % columns) * (cardW + gap),
      y: baseY + Math.floor(index / columns) * (cardW + gap),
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
          metadata: imageNodeMetadata(stored, { prompt: asset.prompt || title }),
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
        metadata: { content: `${title}${timeLabel}\n\n${asset.prompt || asset.name}`, status: "success", fontSize: 13 },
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
 */
export async function attachSegmentGroups(ctx: CanvasNodeContext, job: JobStatus, decomposeNodeId: string) {
  const segments = normalizeSegments(job.result_segments);
  if (!segments.length) return;
  const origin = ctx.getNode?.(decomposeNodeId) || ctx.node;
  const baseX = Number(origin?.position?.x ?? ctx.node.position.x) + Number(origin?.width ?? 420) + 96;
  const baseY = Number(origin?.position?.y ?? ctx.node.position.y);
  const promptW = 360;
  const gap = 40;
  const cardGap = 26;
  const naturalW = Number(ctx.node.metadata?.naturalWidth || 576);
  const naturalH = Number(ctx.node.metadata?.naturalHeight || 1024);
  const media = fitSize(naturalW, naturalH, 300);
  const rowH = Math.max(media.height, 360) + gap;

  let made = 0;
  for (const [row, seg] of segments.entries()) {
    const y = baseY + row * rowH;
    const memberIds: string[] = [];
    const stamp = `${Date.now()}-${nanoid(5)}-${seg.index}`;

    const promptText = seg.prompt || `片段${seg.index}：${seg.start.toFixed(1)}–${seg.end.toFixed(1)}s（提示词生成失败，可点工具栏重跑）`;
    const promptId = `seg-prompt-${stamp}`;
    const promptH = Math.min(620, 180 + Math.ceil(promptText.length / 34) * 17);
    const promptNode = {
      id: promptId,
      type: "text",
      title: `片段${seg.index}提示词`,
      position: { x: baseX, y },
      width: promptW,
      height: promptH,
      metadata: { content: promptText, status: "success", fontSize: 13 },
    };

    const cards: Array<Record<string, unknown>> = [promptNode];
    let x = baseX + promptW + cardGap;

    if (seg.frame_path) {
      try {
        const blob = await fetchResultBlob(seg.frame_path);
        const stored = await putImageAsset(blob, "image/jpeg");
        const fitted = fitSize(stored.width || 768, stored.height || 768, 300);
        cards.push({
          id: `seg-frame-${stamp}`,
          type: "image",
          title: `镜${seg.index}关键帧`,
          position: { x, y },
          width: fitted.width,
          height: fitted.height,
          metadata: imageNodeMetadata(stored, { prompt: promptText }),
        });
        x += fitted.width + cardGap;
      } catch (error) {
        logError("片段关键帧上传失败", error, { index: seg.index, frame_path: seg.frame_path });
      }
    }

    if (seg.clip_path) {
      try {
        const blob = await fetchResultBlob(seg.clip_path);
        const typed = blob.type ? blob : new Blob([blob], { type: "video/mp4" });
        const storageKey = await putMediaAsset(typed, "video/mp4");
        cards.push({
          id: `seg-clip-${stamp}`,
          type: "video",
          title: `镜${seg.index}视频`,
          position: { x, y },
          width: media.width,
          height: media.height,
          metadata: {
            status: "success",
            storageKey,
            mimeType: "video/mp4",
            bytes: typed.size,
            naturalWidth: naturalW,
            naturalHeight: naturalH,
          },
        });
        x += media.width + cardGap;
      } catch (error) {
        logError("片段视频上传失败", error, { index: seg.index, clip_path: seg.clip_path });
      }
    }

    const shotText = seg.shot_prompt || `分镜 ${seg.index} · ${seg.start.toFixed(1)}-${seg.end.toFixed(1)}s\n（分镜提示词生成失败，可点工具栏重跑）`;
    const shotH = Math.min(620, 160 + Math.ceil(shotText.length / 34) * 17);
    cards.push({
      id: `seg-shot-${stamp}`,
      type: "text",
      title: `镜${seg.index}分镜`,
      position: { x, y },
      width: promptW,
      height: shotH,
      metadata: { content: shotText, status: "success", fontSize: 13 },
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
    memberIds.push(...cards.map((node) => String(node.id)));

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
    made += 1;
  }
  toast(`已生成 ${made} 个片段分组（每组：提示词 / 关键帧 / 视频 / 分镜）`, "success");
}

export async function deepDecompose(ctx: CanvasNodeContext) {
  const loadingId = await createLoadingTextNode(ctx, "全片拆解");
  toast("全片拆解已开始：右侧会出现「进行中」节点（通常 1～5 分钟）");
  try {
    const path = await ensureSourcePath(ctx);
    const started = await startJob({ action: "deep_decompose", path, title: ctx.node.title || "", params: {} });
    let lastMessage = "";
    const job = await pollJob(started.job_id, async (status) => {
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
              content: `全片拆解进行中…\n\n概况 / 视觉基因 / 创作骨架 / 剧情片段\n\n${message}\n\n请保持任务台与画布页面打开。`,
              status: "loading",
              fontSize: 13,
            },
          },
        ]);
      } catch {
        /* 节点已被删则忽略进度回写 */
      }
    });
    const decomposeId = await attachTextResult(ctx, job, String(job.result_title || "全片拆解"), loadingId);
    await attachCastSceneGroup(ctx, job, decomposeId);
    await attachSegmentGroups(ctx, job, decomposeId);
  } catch (error) {
    try {
      await ctx.transact([
        {
          type: "update_node",
          id: loadingId,
          patch: { title: "全片拆解（失败）" },
          metadata: {
            content: `全片拆解失败：\n${(error as Error)?.message || error}\n\n（完整堆栈见浏览器控制台 [video-farmer-tools]）`,
            status: "error",
            fontSize: 13,
          },
        },
      ]);
    } catch {
      /* ignore */
    }
    logError("全片拆解失败", error, { loadingId, path: sourcePath(ctx) });
    throw error;
  }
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
