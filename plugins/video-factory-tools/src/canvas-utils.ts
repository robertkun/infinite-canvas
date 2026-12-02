import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { nanoid } from "./bridge";

export function fitSize(width: number, height: number, max = 420) {
  const w = Math.max(1, width || 576);
  const h = Math.max(1, height || 1024);
  const scale = Math.min(1, max / w, max / h);
  return { width: Math.round(w * scale * 100) / 100, height: Math.round(h * scale * 100) / 100 };
}

export function placeRight(
  ctx: { node: { position: { x: number; y: number }; width: number } },
  width: number,
  height: number,
  gap = 48,
) {
  return { x: ctx.node.position.x + ctx.node.width + gap, y: ctx.node.position.y, width, height };
}

/** 参考图这类上游节点放左侧，连线方向与位置一致。 */
export function placeLeft(ctx: CanvasNodeContext, width: number, height: number, gap = 48) {
  return { x: ctx.node.position.x - width - gap, y: ctx.node.position.y, width, height };
}

export type CanvasRect = { x: number; y: number; width: number; height: number };

/** 画布上已有节点占的矩形（分组框本身也是节点，直接算进去）。 */
export function canvasRects(nodes: readonly { position: { x: number; y: number }; width: number; height: number }[]): CanvasRect[] {
  return nodes.map((node) => ({
    x: Number(node.position?.x ?? 0),
    y: Number(node.position?.y ?? 0),
    width: Number(node.width ?? 0),
    height: Number(node.height ?? 0),
  }));
}

function intersects(a: CanvasRect, b: CanvasRect, gap: number) {
  return (
    a.x < b.x + b.width + gap &&
    b.x < a.x + a.width + gap &&
    a.y < b.y + b.height + gap &&
    b.y < a.y + a.height + gap
  );
}

/**
 * 从 (x, y) 往下顺延到不压住任何已有节点为止，横向不动。
 *
 * 拆解结果是一片往下长的卡片，横向挪会让整列错位，所以只纵向让位；
 * 每次挪到命中节点的下沿再重新检查，直到不再相交。
 */
export function placeFree(
  occupied: readonly CanvasRect[],
  x: number,
  width: number,
  height: number,
  y: number,
  gap = 24,
): CanvasRect {
  let top = y;
  for (let guard = 0; guard < 500; guard += 1) {
    const candidate = { x, y: top, width, height };
    let next = top;
    for (const item of occupied) {
      if (!intersects(candidate, item, gap)) continue;
      const below = item.y + item.height + gap;
      if (below > next) next = below;
    }
    if (next === top) return candidate;
    top = next;
  }
  return { x, y: top, width, height };
}

/** 分组框把成员包进去时的留白，和宿主的 getGroupWrapRect 保持一致，不然组框会算错。 */
export const GROUP_PAD_X = 24;
export const GROUP_PAD_TOP = 52;
export const GROUP_PAD_BOTTOM = 24;

/** 图片节点的 metadata 要带 images 数组与 primaryImageId，宿主才认得出图；统一在这里拼。 */
export function imageNodeMetadata(
  stored: { storageKey: string; mimeType: string; bytes: number; width: number; height: number },
  extra: Record<string, unknown> = {},
) {
  const imageId = `img-${nanoid(6)}`;
  return {
    status: "success" as const,
    storageKey: stored.storageKey,
    mimeType: stored.mimeType,
    bytes: stored.bytes,
    naturalWidth: stored.width,
    naturalHeight: stored.height,
    content: "",
    images: [
      {
        id: imageId,
        status: "success" as const,
        content: "",
        storageKey: stored.storageKey,
        naturalWidth: stored.width,
        naturalHeight: stored.height,
        bytes: stored.bytes,
        mimeType: stored.mimeType,
      },
    ],
    primaryImageId: imageId,
    ...extra,
  };
}

export function findNodeVideo(nodeId: string): HTMLVideoElement | undefined {
  const videos = Array.from(document.querySelectorAll("video"));
  return (
    videos.find((video) => {
      const root = video.closest("[data-node-id], [data-node]");
      const id = root?.getAttribute("data-node-id") || root?.getAttribute("data-node");
      return id === nodeId;
    }) || videos[0]
  );
}

export async function captureVideoFrame(video: HTMLVideoElement): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth || 576;
  canvas.height = video.videoHeight || 1024;
  const painter = canvas.getContext("2d");
  if (!painter) throw new Error("无法截帧");
  painter.drawImage(video, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("截帧失败"))), "image/png"),
  );
}
