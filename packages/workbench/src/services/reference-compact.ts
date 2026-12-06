/**
 * 参考图瘦身：只重编码，**不动分辨率**。
 *
 * 为什么要做：出图前的参考图是画布里存的原始产物（PNG，2048×1152 这种能到 3.8MB），
 * 而模型那条链路的上行只有约 100KB/s。4 张参考图 = 10MB = 100 秒纯上传，
 * 网络稍抖就撞超时（实测 240 秒两次超时、386 秒才侥幸完成）。
 *
 * 但 10MB 里绝大部分是 PNG 的无损冗余，不是真实信息：同一批图转成 JPEG q92，
 * 尺寸一个像素不动，体积掉到 14%（10.1MB → 1.46MB），上传从 103 秒变成 15 秒。
 * 所以这里**不缩放、只重编码**——脸部的像素数完全不变，只是把无损压缩换成有损压缩。
 *
 * 三条保守规则（宁可返回原图，也不冒险毁掉参考图）：
 *   1. 小于 300KB 的不动，没必要
 *   2. **带透明通道的不动**：JPEG 没有 alpha，道具抠图转过去会变黑底
 *   3. 压完不够小（≥ 原来的 90%）就作废
 *
 * 压缩结果按内容 sha256 命名，同一张图永远落到同一个 key，不会越用越多。
 */

import { readImageBlob } from "@workbench/services/image-storage";
import { storage } from "@workbench/services/storage/runtime";

/** 低于这个大小就不折腾了。 */
const MIN_BYTES = 300_000;
/** 有损档位：0.92 是肉眼几乎无差别的保守值。 */
const QUALITY = 0.92;
/** 透明检测的采样边长。 */
const ALPHA_PROBE = 64;

/** 源 key → 压缩后的 key（同一次会话里重复出图不用再压一遍）。 */
const compacted = new Map<string, string>();

/** 关掉的办法：localStorage["infinite-canvas.referenceCompact"] = "off" */
const STORAGE_KEY = "infinite-canvas.referenceCompact";

export function referenceCompactEnabled() {
    try {
        if (globalThis.localStorage?.getItem(STORAGE_KEY) === "off") return false;
    } catch { /* 隐私模式读不到 localStorage 就当开着 */ }
    return !(globalThis as { __referenceCompactOff?: boolean }).__referenceCompactOff;
}

function hex(bytes: ArrayBuffer) {
    return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hasAlpha(bitmap: ImageBitmap | HTMLImageElement): Promise<boolean> {
    const width = Math.max(1, Math.min(ALPHA_PROBE, bitmap.width));
    const height = Math.max(1, Math.min(ALPHA_PROBE, bitmap.height));
    const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(width, height) : Object.assign(document.createElement("canvas"), { width, height });
    const ctx = (canvas as OffscreenCanvas).getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null;
    if (!ctx) return true; // 拿不到上下文就当作有透明，走保守路线
    ctx.drawImage(bitmap as CanvasImageSource, 0, 0, width, height);
    const { data } = ctx.getImageData(0, 0, width, height);
    for (let i = 3; i < data.length; i += 4) if (data[i] < 250) return true;
    return false;
}

async function reencode(blob: Blob): Promise<Blob | null> {
    const bitmap = typeof createImageBitmap === "function" ? await createImageBitmap(blob) : null;
    if (!bitmap) return null;
    try {
        if (await hasAlpha(bitmap)) return null;
        const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(bitmap.width, bitmap.height) : Object.assign(document.createElement("canvas"), { width: bitmap.width, height: bitmap.height });
        const ctx = (canvas as OffscreenCanvas).getContext("2d") as CanvasRenderingContext2D | null;
        if (!ctx) return null;
        ctx.drawImage(bitmap as CanvasImageSource, 0, 0);
        const out = "convertToBlob" in canvas
            ? await (canvas as OffscreenCanvas).convertToBlob({ type: "image/jpeg", quality: QUALITY })
            : await new Promise<Blob | null>((resolve) => (canvas as HTMLCanvasElement).toBlob((b) => resolve(b), "image/jpeg", QUALITY));
        // 尺寸没动（bitmap 原尺寸画进去的），只是换了压缩方式
        return out && out.size < blob.size * 0.9 ? out : null;
    } finally {
        if (typeof bitmap.close === "function") bitmap.close();
    }
}

/**
 * 把一张参考图换成「同尺寸的 JPEG 版本」并返回新的 storageKey。
 * 任何一步不满足条件就原样返回传入的 key，调用方不需要判断。
 */
export async function compactImageKey(storageKey: string, collection: "images" | "media", signal?: AbortSignal): Promise<string> {
    // readImageBlob 只认 images 集合，别的集合一律不碰
    if (collection !== "images" || !referenceCompactEnabled()) return storageKey;
    const cached = compacted.get(storageKey);
    if (cached) return cached;
    try {
        signal?.throwIfAborted();
        const blob = await readImageBlob(storageKey, undefined, { signal });
        if (!blob.size || blob.size < MIN_BYTES || !blob.type.startsWith("image/")) return storageKey;
        const smaller = await reencode(blob);
        signal?.throwIfAborted();
        if (!smaller) return storageKey;
        const key = `${collection}:compact:${hex(await crypto.subtle.digest("SHA-256", await smaller.arrayBuffer()))}`;
        await storage[collection].setItem(key, smaller);
        compacted.set(storageKey, key);
        console.info(`[reference] 参考图瘦身 ${Math.round(blob.size / 1024)}KB → ${Math.round(smaller.size / 1024)}KB（尺寸不变）`);
        return key;
    } catch (error) {
        // 瘦身是优化，失败就用原图，绝不能把出图搞挂
        console.warn("[reference] 瘦身跳过，使用原图：", error);
        return storageKey;
    }
}
