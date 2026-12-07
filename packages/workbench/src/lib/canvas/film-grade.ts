/**
 * 出图之后的确定性调色兜底 —— 提示词管不住的亮度分布，用曲线压到位。
 *
 * 为什么必须有这一层：
 *     提示词里已经写了「暗部接近死黑 / 明显暗角 / 胶片粗颗粒 / 高饱和 / 高光强溢光」，
 *     实测模型只照做一半。同一镜（镜01）补完 palette 之后：
 *         暖度 R−B  +10 → +36   （原片该段 +60）
 *         饱和      18% → 36%   （原片该段  69%）
 *         对比     31.8 → 47.8  （原片该段 59.8）
 *         近黑       7% → 3%    （原片该段  21%）←—— 越改越少
 *     亮度分布是像素统计量，模型没有这个测量能力，只有曲线有。
 *
 * 这份是 `scripts/tc_grade.py` 的逐项移植，算子顺序与反推公式**必须保持一致**：
 *     色阶拉伸 → 黑场归零 → 绕本图中位数的对比 → 饱和度 → 暖度偏移
 *     → 高光柔化 → 暗角 → 胶片颗粒
 * 那边是服务端出图（角色卡 / 道具 / 场景资产）用的，这边是画布里出图
 * （分镜首帧 / 分镜板 / 单节点重出）用的 —— 两条路都得有，否则首帧永远是冷的。
 *
 * 关闭方式：localStorage 写 `infinite-canvas.filmGrade = "off"`，或 `window.__filmGradeOff = true`。
 * 注意：当前 `CANVAS_GRADE_READY = false`，默认就是不调的（见 filmGradeEnabled 上方说明）。
 */

/** 移植版本号：改了算子或反推规则就 +1，方便确认浏览器加载的是哪一版。 */
export const FILM_GRADE_VERSION = 1;

/** 原片 72 帧实测的中位数与分段区间（与 tc_grade.TARGET 同源，改要一起改）。 */
export const FILM_TARGET = {
    reb: [60, 85], // 暖度：平均 R − 平均 B
    sat: [69, 75], // 平均饱和度 %
    contrast: [55, 62], // 亮度标准差
    near_black: [12, 21], // 亮度 < 25 的像素占比 %
    dark: [52, 66], // 亮度 < 60 的像素占比 %
} as const satisfies Record<string, readonly [number, number]>;

export type FilmMetrics = {
    reb: number;
    sat: number;
    contrast: number;
    near_black: number;
    dark: number;
};

const GRAIN_SEED = 20261206;
/**
 * 超过这个边长就先在缩略图（384px）上解参数，再一次性套到全分辨率。
 * 为什么不直接在全分辨率上迭代：9 轮闭环做 9 次全图重算，1024² 要卡主线程 1~2 秒；
 * 而解参数只依赖直方图与标准差这类统计量，384² 的样本量（约 15 万像素）完全够。
 */
const PREVIEW_MAX_SIDE = 512;
/** 再大就别在浏览器里逐像素折腾了，跳过（宁可不出效果，也别卡死页面）。 */
const MAX_GRADE_SIDE = 4096;

const STORAGE_KEY = "infinite-canvas.filmGrade";

/**
 * 画布侧调色**暂时停用**。
 *
 * 原因：调色的靶子必须按「这一位导演自己的原片」实测，而画布是纯前端，
 * 拿不到那位导演的原片统计。此前这里用的是 `FILM_TARGET` —— 那是照着
 * **另一部暖调写真**（72 帧）写死的：冷调仙侠片的原片是 暖度 9.3 / 饱和 21% /
 * 近黑 2.2%，却被推向 暖度 60~85 / 饱和 69~75% / 近黑 12~21%，五项里四项反着来。
 * 拿原片自己的一帧过一遍都会变成 暖度 72、饱和 69%。
 *
 * 控制台那条出图链路已经按导演修好了（scripts/tc_grade.py 的 target_for_frames +
 * scripts/tc_manju_assets.py 的 _director_grade_target）。等画布也能拿到
 * 「这位导演的靶子」（随项目带进来），把这里打开即可，届时 `FILM_TARGET`
 * 只能当成字段结构参考，**绝不能**再当默认值。
 */
const CANVAS_GRADE_READY = false;

export function filmGradeEnabled(): boolean {
    // 靶子还带不进来之前，一律不调色：宁可不出效果，也不能把颜色染成别的片子。
    if (!CANVAS_GRADE_READY) return false;
    if (typeof window === "undefined") return false;
    if ((window as unknown as { __filmGradeOff?: boolean }).__filmGradeOff) return false;
    try {
        const flag = (window.localStorage?.getItem(STORAGE_KEY) || "").trim().toLowerCase();
        return !(flag === "0" || flag === "off" || flag === "false" || flag === "no");
    } catch {
        return true; // 隐私模式下 localStorage 可能抛错，按默认开处理
    }
}

// ---------------------------------------------------------------- 量

function luminance(r: number, g: number, b: number) {
    return 0.299 * r + 0.587 * g + 0.114 * b;
}

export function measurePixels(rgb: Float32Array, width: number, height: number): FilmMetrics {
    const total = width * height;
    let sumR = 0;
    let sumB = 0;
    let sumSat = 0;
    let sumLum = 0;
    let sumLum2 = 0;
    let nearBlack = 0;
    let dark = 0;
    for (let i = 0; i < total; i += 1) {
        const r = rgb[i * 3];
        const g = rgb[i * 3 + 1];
        const b = rgb[i * 3 + 2];
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        sumR += r;
        sumB += b;
        sumSat += (max - min) / (max + 1e-6);
        const lum = luminance(r, g, b);
        sumLum += lum;
        sumLum2 += lum * lum;
        if (lum < 25) nearBlack += 1;
        if (lum < 60) dark += 1;
    }
    const mean = sumLum / total;
    return {
        reb: sumR / total - sumB / total,
        sat: (sumSat / total) * 100,
        contrast: Math.sqrt(Math.max(sumLum2 / total - mean * mean, 0)),
        near_black: (nearBlack / total) * 100,
        dark: (dark / total) * 100,
    };
}

function targetError(m: FilmMetrics): number {
    let total = 0;
    for (const key of Object.keys(FILM_TARGET) as (keyof typeof FILM_TARGET)[]) {
        const [lo, hi] = FILM_TARGET[key];
        const v = m[key];
        const span = Math.max(Math.abs(lo), 1);
        if (v < lo) total += (lo - v) / span;
        else if (v > hi) total += (v - hi) / span;
    }
    return total;
}

/**
 * 直方图取分位：比排序整个亮度数组快两个数量级。
 * **桶内要插值**——直接返回桶索引（整数）和 numpy 的线性插值差半个像素值，
 * 而色阶拉伸的 k 会把这个差放大，再经过多轮闭环就漂到 3~5 个单位
 * （实测 t3 的暖度 Python 70.0 / TS 65.0）。插值之后两边就对齐了。
 */
function percentiles(lumValues: Float32Array, count: number, percents: number[]): number[] {
    const hist = new Uint32Array(256);
    for (let i = 0; i < count; i += 1) {
        const v = lumValues[i];
        hist[v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v)] += 1;
    }
    return percents.map((pct) => {
        const want = (Math.min(Math.max(pct, 0), 100) / 100) * count;
        if (want <= 0) return 0;
        if (want >= count) return 255;
        let acc = 0;
        for (let bin = 0; bin < 256; bin += 1) {
            const next = acc + hist[bin];
            if (next >= want) {
                const frac = hist[bin] ? (want - acc) / hist[bin] : 0;
                return Math.min(Math.max(bin - 0.5 + frac, 0), 255);
            }
            acc = next;
        }
        return 255;
    });
}

// ---------------------------------------------------------------- 调

type GradeParams = {
    stretch: number;
    low_pct: number;
    high_pct: number;
    floor: number;
    contrast: number;
    saturate: number;
    warm: number;
    vignette: number;
    grain: number;
    rolloff: number;
    rolloff_k: number;
};

function defaultParams(): GradeParams {
    return {
        stretch: 1,
        low_pct: 1,
        high_pct: 99,
        floor: 6,
        contrast: 1,
        saturate: 1,
        warm: 0,
        vignette: 0.3,
        grain: 4.2,
        rolloff: 232,
        rolloff_k: 0.55,
    };
}

/** mulberry32：固定种子，同一张图永远得到同一颗颗粒。 */
function makeRng(seed: number) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function gaussian(rng: () => number) {
    // Box–Muller
    const u = Math.max(rng(), 1e-9);
    const v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function applyParams(src: Float32Array, width: number, height: number, p: GradeParams): Float32Array {
    const total = width * height;
    const out = new Float32Array(total * 3);
    const lum = new Float32Array(total);
    for (let i = 0; i < total; i += 1) {
        lum[i] = luminance(src[i * 3], src[i * 3 + 1], src[i * 3 + 2]);
    }

    // 1) 色阶拉伸：把直方图的 low_pct~high_pct 拉开到满量程。
    //    这一步才是对比的来源；「围绕中灰乘系数」在暗调图上会连续截断、把方差吃掉。
    const [tLo, tHi] = percentiles(lum, total, [p.low_pct, p.high_pct]);
    if (tHi - tLo > 1) {
        const k = (p.stretch * 255) / (tHi - tLo);
        for (let i = 0; i < total * 3; i += 1) out[i] = Math.min(Math.max((src[i] - tLo) * k, 0), 255);
    } else {
        out.set(src);
    }

    // 2) 黑场归零：只把最暗的一小撮压成真黑（原片近黑 9%~21%，是有真黑的）。
    //    刻意用硬阈值而不是幂次曲线——幂次会把整段暗部一起压软，对比全丢。
    if (p.floor > 0) {
        for (let i = 0; i < total; i += 1) {
            if (luminance(out[i * 3], out[i * 3 + 1], out[i * 3 + 2]) < p.floor) {
                out[i * 3] = 0;
                out[i * 3 + 1] = 0;
                out[i * 3 + 2] = 0;
            }
        }
    }

    // 3) 绕**本图中位数**加强明暗差距（不是固定中灰 118：那会把暗调图整体推向 0 截断）
    if (Math.abs(p.contrast - 1) > 1e-3) {
        for (let i = 0; i < total; i += 1) lum[i] = luminance(out[i * 3], out[i * 3 + 1], out[i * 3 + 2]);
        const [pivot] = percentiles(lum, total, [50]);
        for (let i = 0; i < total * 3; i += 1) out[i] = Math.min(Math.max(pivot + (out[i] - pivot) * p.contrast, 0), 255);
    }

    // 4) 饱和度
    if (Math.abs(p.saturate - 1) > 1e-3) {
        for (let i = 0; i < total; i += 1) {
            const gray = luminance(out[i * 3], out[i * 3 + 1], out[i * 3 + 2]);
            out[i * 3] = gray + (out[i * 3] - gray) * p.saturate;
            out[i * 3 + 1] = gray + (out[i * 3 + 1] - gray) * p.saturate;
            out[i * 3 + 2] = gray + (out[i * 3 + 2] - gray) * p.saturate;
        }
    }

    // 5) 暖度偏移（原片是琥珀暖为底，冷只在局部）
    if (p.warm) {
        const w = p.warm;
        for (let i = 0; i < total; i += 1) {
            out[i * 3] += w;
            out[i * 3 + 2] -= w * 0.85;
        }
    }

    for (let i = 0; i < total * 3; i += 1) out[i] = Math.min(Math.max(out[i], 0), 255);

    // 6) 高光柔化：色阶拉伸会把亮部顶到 255，一片死白就没有层次了（原片高光是「溢」不是「糊」）
    if (p.rolloff < 255) {
        const roll = p.rolloff;
        const k = p.rolloff_k;
        for (let i = 0; i < total * 3; i += 1) {
            if (out[i] > roll) out[i] = roll + (out[i] - roll) * k;
        }
    }

    // 7) 暗角：径向余弦衰减，压住四角、聚焦中心
    if (p.vignette > 0) {
        const norm = 1 / Math.sqrt(2);
        for (let y = 0; y < height; y += 1) {
            const yy = height > 1 ? (y / (height - 1)) * 2 - 1 : 0;
            for (let x = 0; x < width; x += 1) {
                const xx = width > 1 ? (x / (width - 1)) * 2 - 1 : 0;
                const r = Math.min(Math.sqrt(xx * xx + yy * yy) * norm, 1);
                const mask = 1 - p.vignette * Math.pow(r, 2.2);
                const i = (y * width + x) * 3;
                out[i] *= mask;
                out[i + 1] *= mask;
                out[i + 2] *= mask;
            }
        }
    }

    // 8) 胶片颗粒（固定种子，同一张图永远得到同一张结果）
    if (p.grain > 0) {
        const rng = makeRng(GRAIN_SEED);
        for (let i = 0; i < total; i += 1) {
            const noise = gaussian(rng) * p.grain;
            out[i * 3] += noise;
            out[i * 3 + 1] += noise;
            out[i * 3 + 2] += noise;
        }
    }

    for (let i = 0; i < total * 3; i += 1) out[i] = Math.min(Math.max(out[i], 0), 255);
    return out;
}

/** 起点：暖度可以一次算准（加 R 减 B 的等效系数约 1.85），对比/饱和交给闭环按测量值反推。 */
function bootstrap(src: Float32Array, width: number, height: number): GradeParams {
    const before = measurePixels(src, width, height);
    const p = defaultParams();
    const midReb = (FILM_TARGET.reb[0] + FILM_TARGET.reb[1]) / 2;
    p.warm = Math.min(Math.max((midReb - before.reb) / 1.85, -24), 32);
    p.stretch = 0.95;
    p.contrast = 1.25;
    return p;
}

/** 按实测值解析反推下一轮系数（这一步与 tc_grade.py 的更新规则逐行对应）。 */
function stepParams(p: GradeParams, m: FilmMetrics) {
    const [cLo, cHi] = FILM_TARGET.contrast;
    if (m.contrast > 1e-3) p.contrast = Math.min(Math.max((p.contrast * ((cLo + cHi) / 2)) / m.contrast, 0.8), 2.6);
    const [dLo, dHi] = FILM_TARGET.dark;
    if (m.dark < dLo) p.stretch = Math.min(Math.max(p.stretch * 0.95, 0.7), 1.3);
    else if (m.dark > dHi) p.stretch = Math.min(Math.max(p.stretch * 1.05, 0.7), 1.3);
    const [sLo, sHi] = FILM_TARGET.sat;
    if (m.sat > 1e-3) p.saturate = Math.min(Math.max((p.saturate * ((sLo + sHi) / 2)) / m.sat, 0.8), 3);
    const [rLo, rHi] = FILM_TARGET.reb;
    if (m.reb < rLo) p.warm += (rLo - m.reb) / 1.85;
    else if (m.reb > rHi) p.warm -= (m.reb - rHi) / 1.85;
    const [nLo, nHi] = FILM_TARGET.near_black;
    if (m.near_black < nLo) p.low_pct = Math.min(p.low_pct + 0.35, 8);
    else if (m.near_black > nHi) {
        p.low_pct = Math.max(p.low_pct - 0.25, 0);
        p.floor = Math.max(p.floor - 1, 0);
    }
}

/**
 * 闭环迭代：每轮从**原图**重算（不累积，所以不会越调越糊），只保留误差最小的一轮。
 * `start` 为空表示从 bootstrap 起步。
 */
function iterate(src: Float32Array, width: number, height: number, rounds: number, start?: GradeParams): GradeParams {
    const p = start ? { ...start } : bootstrap(src, width, height);
    let best = { err: Number.POSITIVE_INFINITY, params: { ...p } };
    for (let round = 0; round < rounds; round += 1) {
        const m = measurePixels(applyParams(src, width, height, p), width, height);
        const err = targetError(m);
        if (err < best.err) best = { err, params: { ...p } };
        if (err <= 0) break;
        stepParams(p, m);
    }
    return best.params;
}

// ---------------------------------------------------------------- 入口

type Canvas2D = {
    canvas: HTMLCanvasElement | OffscreenCanvas;
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
};

function makeCanvas(width: number, height: number): Canvas2D {
    if (typeof OffscreenCanvas !== "undefined") {
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (ctx) return { canvas, ctx: ctx as OffscreenCanvasRenderingContext2D };
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("画布 2D 上下文创建失败");
    return { canvas, ctx };
}

async function loadBitmap(input: string | Blob, signal?: AbortSignal): Promise<ImageBitmap | HTMLImageElement> {
    const blob = input instanceof Blob ? input : await (await fetch(input, { signal })).blob();
    signal?.throwIfAborted?.();
    if (typeof createImageBitmap === "function") return await createImageBitmap(blob);
    const url = URL.createObjectURL(blob);
    try {
        const img = new Image();
        img.src = url;
        await img.decode();
        return img;
    } finally {
        URL.revokeObjectURL(url);
    }
}

function drawTo(bitmap: ImageBitmap | HTMLImageElement, width: number, height: number) {
    const c = makeCanvas(width, height);
    c.ctx.imageSmoothingEnabled = true;
    c.ctx.imageSmoothingQuality = "high";
    c.ctx.drawImage(bitmap as CanvasImageSource, 0, 0, width, height);
    return c;
}

function readPixels(c: Canvas2D, width: number, height: number): Float32Array {
    const { data } = c.ctx.getImageData(0, 0, width, height);
    const out = new Float32Array(width * height * 3);
    for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
        out[j] = data[i];
        out[j + 1] = data[i + 1];
        out[j + 2] = data[i + 2];
    }
    return out;
}

function writePixels(c: Canvas2D, rgb: Float32Array, width: number, height: number) {
    const image = c.ctx.createImageData(width, height);
    const { data } = image;
    for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
        data[i] = rgb[j];
        data[i + 1] = rgb[j + 1];
        data[i + 2] = rgb[j + 2];
        data[i + 3] = 255;
    }
    c.ctx.putImageData(image, 0, 0);
}

async function toBlob(c: Canvas2D, mimeType: string): Promise<Blob> {
    if (typeof OffscreenCanvas !== "undefined" && c.canvas instanceof OffscreenCanvas) {
        return await c.canvas.convertToBlob({ type: mimeType, quality: 0.95 });
    }
    return await new Promise<Blob>((resolve, reject) => {
        (c.canvas as HTMLCanvasElement).toBlob((blob) => (blob ? resolve(blob) : reject(new Error("画布导出失败"))), mimeType, 0.95);
    });
}

/**
 * 把刚生成的图往原片的亮度分布上压。
 *
 * 只挂在**生成**这条路上（`applyImageResult` / 后台任务结果回收），
 * 不挂 `prepareImage` —— 那个还负责用户导入、粘贴、视频抽帧，
 * 把用户自己的素材染色是越界。
 */
export async function gradeGeneratedImage(input: string | Blob, signal?: AbortSignal): Promise<Blob> {
    if (!filmGradeEnabled()) return input instanceof Blob ? input : (await (await fetch(input, { signal })).blob());
    const bitmap = await loadBitmap(input, signal);
    const width = "width" in bitmap ? bitmap.width : 0;
    const height = "height" in bitmap ? bitmap.height : 0;
    if (!width || !height) throw new Error("图片尺寸读不出来");
    if (Math.max(width, height) > MAX_GRADE_SIDE) {
        console.info(`[film-grade] 跳过：${width}×${height} 太大`);
        return input instanceof Blob ? input : (await (await fetch(input, { signal })).blob());
    }

    const full = drawTo(bitmap, width, height);
    const srcFull = readPixels(full, width, height);
    const before = measurePixels(srcFull, width, height);

    // 解参数用缩略图（快两个数量级），但**最后几轮必须回到全分辨率**：
    // 缩略图的直方图与标准差和大图差一点点，参数会差 1~5 个百分点
    // （实测 t2 的暗部 55.0 对全分辨率解的 49.6）。补 3 轮就把这点差值追回来了。
    const maxSide = Math.max(width, height);
    let params: GradeParams;
    if (maxSide <= PREVIEW_MAX_SIDE) {
        params = iterate(srcFull, width, height, 9);
    } else {
        const scale = PREVIEW_MAX_SIDE / maxSide;
        const pw = Math.max(1, Math.round(width * scale));
        const ph = Math.max(1, Math.round(height * scale));
        const preview = drawTo(bitmap, pw, ph);
        const seed = iterate(readPixels(preview, pw, ph), pw, ph, 9);
        params = iterate(srcFull, width, height, 3, seed);
    }

    const graded = applyParams(srcFull, width, height, params);
    writePixels(full, graded, width, height);
    const after = measurePixels(graded, width, height);
    const mimeType = input instanceof Blob && input.type ? input.type : "image/png";
    const blob = await toBlob(full, mimeType.startsWith("image/") ? mimeType : "image/png");

    console.info(
        `[film-grade] ${width}×${height} 暖度 ${before.reb.toFixed(0)}→${after.reb.toFixed(0)}，` +
            `饱和 ${before.sat.toFixed(0)}%→${after.sat.toFixed(0)}%，` +
            `对比 ${before.contrast.toFixed(1)}→${after.contrast.toFixed(1)}，` +
            `近黑 ${before.near_black.toFixed(0)}%→${after.near_black.toFixed(0)}%`,
    );
    return blob;
}
