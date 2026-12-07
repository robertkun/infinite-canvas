/**
 * 画布上「按时间切分音频」的纯逻辑层。
 *
 * 为什么在浏览器里切、不走服务端：
 *   画布的服务端没有任何 ffmpeg（`grep -r ffmpeg packages/server/src` 为空），
 *   而控制台那边的 ffmpeg 只认本机白名单路径，画布里的音频多半是生成物或上传物，
 *   先落盘再切要跨服务、还要来回传文件。Web Audio 在本地解一次就能切片，
 *   切点还能精确到采样点（比 ffmpeg 的 -ss 更准）。
 *
 * 唯一的代价：解码后统一输出 **WAV(PCM)**，体积比原始 mp3/m4a 大 5~10 倍。
 * 这是明确的取舍，不是疏忽 —— 想要保格式就得回到控制台走 ffmpeg。
 *
 * 这个文件只做「算」和「编解码」，不碰 React、不碰节点、不碰上传：
 * 建节点那步在调用方（菜单/Dialog）里做，方便单测和复用。
 */

/** 一个切片的时间范围，单位秒，左闭右开。 */
export type AudioRange = { start: number; end: number };

export const AUDIO_SPLIT_MODE = ["equal", "points"] as const;
export type AudioSplitMode = (typeof AUDIO_SPLIT_MODE)[number];

/** 少于一毫秒的碎片没意义，直接丢掉（避免切出空节点）。 */
const MIN_RANGE = 0.001;

/**
 * 解析「指定时间点」。
 *
 * 认这些写法（逗号、空格、中文逗号、顿号都能当分隔符）：
 *     3        3 秒
 *     0:03     3 秒（分:秒）
 *     01:02.5  62.5 秒
 *     3s / 3秒  3 秒
 *
 * 返回**切点**（不含 0 和总时长），已排序去重、并夹在 (0, duration) 里。
 * 越界或写错的那一项直接忽略，不让它把整次切分搞坏。
 */
export function parseTimePoints(text: string, duration: number): number[] {
    if (!Number.isFinite(duration) || duration <= 0) return [];
    const out: number[] = [];
    for (const raw of String(text || "").split(/[\s,，、;；]+/)) {
        const token = raw.trim();
        if (!token) continue;
        const value = parseOneTime(token);
        if (value === null) continue;
        // 端点本身不是「切点」：0 切不出东西，等于总时长也切不出东西
        if (value <= MIN_RANGE || value >= duration - MIN_RANGE) continue;
        out.push(Math.round(value * 1000) / 1000);
    }
    out.sort((a, b) => a - b);
    return out.filter((value, index) => index === 0 || value !== out[index - 1]);
}

function parseOneTime(token: string): number | null {
    const text = token.replace(/[sS秒]$/, "").trim();
    if (!text) return null;
    if (text.includes(":")) {
        const parts = text.split(":");
        if (parts.length > 3) return null;
        let total = 0;
        for (const part of parts) {
            const n = Number(part);
            if (!Number.isFinite(n) || n < 0) return null;
            total = total * 60 + n;
        }
        return total;
    }
    const n = Number(text);
    return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 每段固定 `seconds` 秒；最后一段是余数（17.5 秒按 5 秒切 = 5/5/5/2.5）。
 *
 * 段长而不是段数：剪音频的人想的是「每 5 秒一段」，不是「切成 4 段」——
 * 后者每段的长度还得自己算，改一下总长又要重算。
 */
export function planFixedRanges(duration: number, seconds: number): AudioRange[] {
    if (!Number.isFinite(duration) || duration <= 0) return [];
    if (!Number.isFinite(seconds) || seconds <= MIN_RANGE) return [];
    const size = Math.min(seconds, duration);
    const ranges: AudioRange[] = [];
    let start = 0;
    while (start < duration - MIN_RANGE) {
        const end = Math.min(start + size, duration);
        if (end - start > MIN_RANGE) ranges.push({ start, end });
        start = end;
    }
    // 尾巴太短就并进前一段：10.05 秒按 5 秒切会剩 0.05 秒 —— 那种碎片
    // 没有意义，只会凭空多一个空节点。阈值取段长的 20% 与 1 秒的较小值。
    const last = ranges[ranges.length - 1];
    if (ranges.length > 1 && last.end - last.start < Math.min(size * 0.2, 1)) {
        ranges.pop();
        const prev = ranges[ranges.length - 1];
        ranges[ranges.length - 1] = { start: prev.start, end: duration };
    }
    return ranges;
}

/** 按切点切成 [0, p1], [p1, p2], ..., [pn, duration]。 */
export function planRangesFromPoints(points: number[], duration: number): AudioRange[] {
    if (!Number.isFinite(duration) || duration <= 0) return [];
    const cuts = [...new Set(points.filter((v) => v > MIN_RANGE && v < duration - MIN_RANGE))].sort(
        (a, b) => a - b,
    );
    const edges = [0, ...cuts, duration];
    const ranges: AudioRange[] = [];
    for (let index = 0; index < edges.length - 1; index += 1) {
        const start = edges[index];
        const end = edges[index + 1];
        if (end - start > MIN_RANGE) ranges.push({ start, end });
    }
    return ranges;
}

/** 把秒写成 `m:ss.s`，给节点标题用。 */
export function formatRangeLabel(range: AudioRange): string {
    const fmt = (seconds: number) => {
        const total = Math.max(0, seconds);
        const m = Math.floor(total / 60);
        const s = total - m * 60;
        return `${m}:${s.toFixed(1).padStart(4, "0")}`;
    };
    return `${fmt(range.start)}–${fmt(range.end)}`;
}

/** 把一个 AudioBuffer 按范围切片，返回 WAV Blob（PCM 16 位）。 */
export function sliceToWav(buffer: AudioBuffer, range: AudioRange): Blob {
    const rate = buffer.sampleRate;
    const start = Math.max(0, Math.min(Math.floor(range.start * rate), buffer.length));
    const end = Math.max(start, Math.min(Math.ceil(range.end * rate), buffer.length));
    const length = end - start;
    const channels = Math.max(1, buffer.numberOfChannels);
    const data: Float32Array[] = [];
    for (let ch = 0; ch < channels; ch += 1) {
        // 用 subarray 视图而不是 copy：这里只读，不必再复制一份几十 MB 的 PCM
        data.push(buffer.getChannelData(ch).subarray(start, start + length));
    }
    return encodeWav(data, rate, length);
}

/**
 * Float32 PCM → 16 位 WAV。
 *
 * 手写而不是找库：WAV 头只有 44 字节，规范稳定；多引一个依赖不划算。
 * 削波用 Math.max(-1, min(1, x))：解码后的浮点可能略微超过 1，直接乘会溢出成爆音。
 */
export function encodeWav(channels: Float32Array[], sampleRate: number, frames: number): Blob {
    const channelCount = Math.max(1, channels.length);
    const bytesPerSample = 2;
    const blockAlign = channelCount * bytesPerSample;
    const dataSize = frames * blockAlign;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    const writeAscii = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
    };

    writeAscii(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    writeAscii(8, "WAVE");
    writeAscii(12, "fmt ");
    view.setUint32(16, 16, true); // fmt 块长度
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, channelCount, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true); // 字节率
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, 16, true); // 位深
    writeAscii(36, "data");
    view.setUint32(40, dataSize, true);

    let offset = 44;
    for (let frame = 0; frame < frames; frame += 1) {
        for (let ch = 0; ch < channelCount; ch += 1) {
            const sample = channels[ch]?.[frame] ?? 0;
            const clamped = Math.max(-1, Math.min(1, sample));
            // 负半轴乘 32768、正半轴乘 32767：对称缩放会在 +1 处溢出成 -32768
            view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
            offset += 2;
        }
    }
    return new Blob([buffer], { type: "audio/wav" });
}

/** 解码任意浏览器支持的音频（mp3/m4a/wav/ogg…）成 AudioBuffer。 */
export async function decodeAudio(blob: Blob): Promise<AudioBuffer> {
    const bytes = await blob.arrayBuffer();
    // 用 OfflineAudioContext 解码：不需要用户手势、不留常驻 AudioContext，
    // 也就不会被浏览器的「自动播放策略」拦下来。
    const Ctor =
        (globalThis as unknown as { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext ??
        (globalThis as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
            .webkitOfflineAudioContext;
    if (!Ctor) throw new Error("这个浏览器不支持 Web Audio，没法在画布里切音频");
    // 参数先给最小合法值：decodeAudioData 不看这里的采样率，只用它建一个解码器
    const context = new Ctor(1, 1, 44100);
    return await context.decodeAudioData(bytes);
}
