import type { PluginCanvas } from "@infinite-canvas/plugin-sdk";
import { nanoid } from "./bridge";
import { fitSize } from "./canvas-utils";
import { dbg, formatError } from "./log";
import { toast } from "./toast";

/**
 * 生图任务在服务端已 completed，画布节点却还停在 loading。
 * 常见原因是参考图/面板的 AbortSignal 与完成竞态，宿主没把结果写回节点。
 * 这里轮询补写，省得用户只能手动刷新。
 */
let canvas: PluginCanvas | null = null;
let timer = 0;
let busy = false;
const applied = new Set<string>();

type LoadingNode = {
  id: string;
  type?: string;
  width?: number;
  height?: number;
  position?: { x: number; y: number };
  metadata?: {
    status?: string;
    tasks?: Array<{ taskId?: string; slotId?: string }>;
    primaryImageId?: string;
    images?: Array<{ id: string }>;
  };
};

export function bindImageRecovery(target: PluginCanvas): void {
  if (!target || target.signal.aborted) return;
  canvas = target;
  if (timer) return;
  timer = window.setInterval(() => void recover(), 2000);
  void recover();
}

export function stopImageRecovery(): void {
  if (timer) window.clearInterval(timer);
  timer = 0;
  canvas = null;
}

async function taskSnapshot(taskId: string) {
  const response = await fetch(`/api/models/task/${encodeURIComponent(taskId)}`);
  if (!response.ok) return null;
  return response.json();
}

async function imageMeta(storageKey: string) {
  const response = await fetch(`/api/assets/images/${encodeURIComponent(storageKey)}`);
  if (!response.ok) throw new Error(`读取生成图失败 HTTP ${response.status}`);
  const blob = await response.blob();
  const size = await new Promise<{ width: number; height: number }>((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      resolve({ width: img.naturalWidth || 0, height: img.naturalHeight || 0 });
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("读取图片失败"));
    };
    img.src = url;
  });
  return { storageKey, mimeType: blob.type || "image/png", bytes: blob.size, ...size };
}

export async function recover(): Promise<void> {
  const target = canvas;
  if (!target || target.signal.aborted || busy) return;
  let nodes: readonly LoadingNode[] = [];
  try {
    nodes = (target.getNodes?.() || target.getSnapshot?.()?.nodes || []) as readonly LoadingNode[];
  } catch {
    return;
  }
  const pending = nodes.filter(
    (node) =>
      node?.type === "image" &&
      node.metadata?.status === "loading" &&
      Array.isArray(node.metadata?.tasks) &&
      node.metadata.tasks.length > 0,
  );
  if (!pending.length) return;

  busy = true;
  try {
    for (const node of pending) {
      for (const binding of node.metadata?.tasks || []) {
        const taskId = String(binding?.taskId || "").trim();
        if (!taskId || applied.has(taskId)) continue;

        let snapshot: any = null;
        try {
          snapshot = await taskSnapshot(taskId);
        } catch (error) {
          dbg("warn", "image task poll failed", { taskId, error: formatError(error) });
          continue;
        }
        if (snapshot?.status !== "completed") continue;
        const asset = Array.isArray(snapshot.result) ? snapshot.result[0] : null;
        const storageKey = String(asset?.key || "").trim();
        if (!storageKey || asset?.collection !== "images") continue;

        let meta;
        try {
          meta = await imageMeta(storageKey);
        } catch (error) {
          dbg("warn", "image task asset meta failed", { taskId, storageKey, error: formatError(error) });
          continue;
        }

        const imageId = binding.slotId || node.metadata?.primaryImageId || node.metadata?.images?.[0]?.id || `img-${nanoid(6)}`;
        const fitted = fitSize(meta.width, meta.height, Math.max(120, Number(node.width) || 220));
        const item = {
          id: imageId,
          status: "success",
          content: "",
          storageKey: meta.storageKey,
          naturalWidth: meta.width,
          naturalHeight: meta.height,
          bytes: meta.bytes,
          mimeType: meta.mimeType,
        };
        const images = node.metadata?.images?.length
          ? node.metadata.images.map((image) => (image.id === imageId ? item : image))
          : [item];
        const center = {
          x: Number(node.position?.x || 0) + Number(node.width || fitted.width) / 2,
          y: Number(node.position?.y || 0) + Number(node.height || fitted.height) / 2,
        };
        try {
          await target.transact([
            {
              type: "update_node",
              id: node.id,
              patch: {
                width: fitted.width,
                height: fitted.height,
                position: { x: center.x - fitted.width / 2, y: center.y - fitted.height / 2 },
              },
              metadata: {
                status: "success",
                errorDetails: undefined,
                tasks: [],
                content: "",
                storageKey: meta.storageKey,
                mimeType: meta.mimeType,
                bytes: meta.bytes,
                naturalWidth: meta.width,
                naturalHeight: meta.height,
                primaryImageId: imageId,
                images,
              },
            } as any,
          ]);
          applied.add(taskId);
          dbg("info", "recovered completed image task → node", { taskId, nodeId: node.id, storageKey });
          toast("图片已生成，已自动刷新节点", "success");
        } catch (error) {
          dbg("warn", "recover image task write failed", { taskId, nodeId: node.id, error: formatError(error) });
        }
      }
    }
  } finally {
    busy = false;
  }
}
