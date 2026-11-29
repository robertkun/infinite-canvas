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
