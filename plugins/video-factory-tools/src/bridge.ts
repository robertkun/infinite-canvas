/** 与 video-factory 任务台（端口 2022）通信的唯一出口。 */

export const BRIDGE = "http://127.0.0.1:2022/console";
/** 写入画布资产时带的客户端标识，宿主按它区分来源。 */
export const CLIENT = "video-factory-tools";

export type JobClip = { id: string; label?: string; path?: string; duration?: number };

export type JobStatus = {
  ok?: boolean;
  id?: string;
  status?: string;
  progress?: number;
  message?: string;
  error?: string;
  action?: string;
  path?: string;
  reused_job?: boolean;
  found?: boolean;
  result_kind?: "text" | "video" | "audio" | "image";
  result_text?: string;
  result_path?: string;
  result_mime?: string;
  result_title?: string;
  result_assets?: unknown;
  result_segments?: unknown;
  clips?: JobClip[];
};

/** 深度拆解的分段结果：每段四件东西——片段提示词、关键帧、片段视频、分镜提示词。 */
export type JobSegment = {
  index: number;
  start: number;
  end: number;
  duration: number;
  keyframe?: number;
  title?: string;
  prompt?: string;
  shot_prompt?: string;
  frame_path?: string;
  clip_path?: string;
};

export function nanoid(size = 21): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  let out = "";
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  for (let i = 0; i < size; i++) out += alphabet[bytes[i]! % alphabet.length]!;
  return out;
}

/** 取最内层原因，只给网络失败兜个能看懂的文案。 */
export function errorSummary(error: unknown): string {
  let inner: unknown = error;
  for (let i = 0; i < 8 && inner instanceof Error && inner.cause != null; i++) inner = inner.cause;
  return (inner instanceof Error ? inner.message : String(inner)) || "网络不可用";
}

async function readJson(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(text.slice(0, 200) || `HTTP ${response.status}`);
  }
}

export async function startJob(body: Record<string, unknown>): Promise<{ job_id: string } & JobStatus> {
  let response: Response;
  try {
    response = await fetch(`${BRIDGE}/api/canvas/video-tools/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(`无法连接任务台 ${BRIDGE}：${errorSummary(error)}`);
  }
  const data = await readJson(response);
  if (!response.ok || data.ok === false) {
    throw new Error(data.error || data.message || `无法启动任务 HTTP ${response.status}`);
  }
  return { ...data, job_id: String(data.job_id || data.id || "") };
}

/**
 * 这条视频上一次同工具的任务。画布刷新后靠它把已完成的结果认领回来，
 * 不必重新上传、重新跑视频理解和 LLM。
 */
export async function findLatestJob(action: string, sourcePath: string): Promise<JobStatus | null> {
  const query = new URLSearchParams({ action, path: sourcePath });
  let response: Response;
  try {
    response = await fetch(`${BRIDGE}/api/canvas/video-tools/latest?${query.toString()}`);
  } catch {
    return null;
  }
  const data = await readJson(response).catch(() => null);
  if (!response.ok || !data?.ok || !data.found) return null;
  return data as JobStatus;
}

/** 只问一次任务状态，不等它结束。刷新后想先看「上次跑到哪了」时用。 */
export async function fetchJob(jobId: string): Promise<JobStatus | null> {
  if (!jobId) return null;
  try {
    const response = await fetch(`${BRIDGE}/api/canvas/video-tools/jobs/${encodeURIComponent(jobId)}`);
    const data = await readJson(response).catch(() => null);
    if (!response.ok || !data?.ok) return null;
    return data as JobStatus;
  } catch {
    return null;
  }
}

/** 轮询任务直到终态。长任务不要传节点的 scope.signal——工具栏重建会把它 abort 掉。 */
export async function pollJob(
  jobId: string,
  onProgress?: (status: JobStatus) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<JobStatus> {
  for (;;) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    let response: Response;
    try {
      response = await fetch(`${BRIDGE}/api/canvas/video-tools/jobs/${encodeURIComponent(jobId)}`, { signal });
    } catch (error) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      throw new Error(`轮询任务失败（任务台 ${BRIDGE}）：${errorSummary(error)}`);
    }
    const data = await readJson(response);
    if (!response.ok || data.ok === false) {
      throw new Error(data.error || `任务查询失败 HTTP ${response.status}`);
    }
    await onProgress?.(data);
    if (data.status === "ready") return data;
    if (data.status === "error") throw new Error(data.error || data.message || "任务失败");
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
}

export async function fetchResultBlob(resultPath: string, signal?: AbortSignal): Promise<Blob> {
  const response = await fetch(
    `${BRIDGE}/api/canvas/video-tools/result-file?path=${encodeURIComponent(resultPath)}`,
    { signal },
  );
  if (!response.ok) {
    const data = await readJson(response).catch(() => ({}));
    throw new Error(data.error || `下载结果失败 HTTP ${response.status}`);
  }
  return response.blob();
}

export async function putMediaAsset(blob: Blob, mime: string): Promise<string> {
  const key = `media:${nanoid()}`;
  const response = await fetch(`/api/assets/media/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: {
      "Content-Type": mime || blob.type || "application/octet-stream",
      "x-canvas-client-id": CLIENT,
    },
    body: blob,
  });
  if (!response.ok) throw new Error(`写入画布媒体失败 HTTP ${response.status}`);
  return key;
}

/**
 * 直接写入画布 images 资产库，绕开 ctx.images.store。
 * store 内部会 AbortSignal.any([scope.signal, …])，深度拆解结束后 scope 已 abort，
 * 再用它存图只会拿到 AbortError。
 */
export async function putImageAsset(
  blob: Blob,
  mimeHint = "image/jpeg",
): Promise<{ storageKey: string; mimeType: string; bytes: number; width: number; height: number }> {
  const typed =
    blob.type && blob.type.startsWith("image/") ? blob : new Blob([blob], { type: mimeHint || "image/jpeg" });
  const key = `image:${nanoid()}`;
  const response = await fetch(`/api/assets/images/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: { "Content-Type": typed.type || mimeHint || "image/jpeg", "x-canvas-client-id": CLIENT },
    body: typed,
  });
  if (!response.ok) throw new Error(`写入画布图片失败 HTTP ${response.status}`);
  const size = await blobImageSize(typed);
  return {
    storageKey: key,
    mimeType: typed.type || mimeHint || "image/jpeg",
    bytes: typed.size,
    width: size.width,
    height: size.height,
  };
}

/** 量尺寸，不绑节点的 abort 信号。 */
export function blobImageSize(blob: Blob): Promise<{ width: number; height: number }> {
  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const size = { width: img.naturalWidth || 0, height: img.naturalHeight || 0 };
      URL.revokeObjectURL(url);
      if (!size.width || !size.height) reject(new Error("读取图片失败"));
      else resolve(size);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("读取图片失败"));
    };
    img.src = url;
  });
}

/** 把插件日志同步打到任务台终端（python3 scripts/task_console.py 那个窗口）。 */
const logQueue: unknown[] = [];
let flushing = false;

export function bridgeLog(level: string, message: string, data?: unknown): void {
  logQueue.push({ level: level || "info", message: String(message || ""), data, t: Date.now() });
  if (logQueue.length > 120) logQueue.splice(0, logQueue.length - 120);
  void flushLogs();
}

async function flushLogs(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    while (logQueue.length) {
      const entries = logQueue.splice(0, 30);
      try {
        await fetch(`${BRIDGE}/api/canvas/video-tools/log`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ entries }),
          keepalive: true,
        });
      } catch {
        break;
      }
    }
  } finally {
    flushing = false;
    if (logQueue.length) void flushLogs();
  }
}
