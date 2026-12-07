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

/**
 * 切点吸附：不要硬切在人声中间。
 *
 * 难点是**要有背景音乐**。按「音量低」判静音是错的方向：BGM 会把绝对静音填满，
 * 整段都没「静」过，于是每刀都还在唱。这里换成人声频段的**相对包络**：
 *
 * 1. 300~3400Hz 带通 —— 人声基频与共振峰都在这段，贝斯/鼓/高频镲基本被滤掉；
 * 2. 10ms 一帧算 RMS 得包络；
 * 3. 除以本地 1.5 秒窗内的**峰值**，得到 0~1 的「人声活跃度」——
 *    这是关键：不看绝对音量，只看「相对刚才唱得多响」。BGM 抬高的是分母
 *    也抬高了分子，比值不变；人声一停，分子掉下来，谷就出来了；
 * 4. 在搜索窗里找活跃度最低的那段停顿，切在它的中点。
 */
const VOICE_LOW_HZ = 300;
const VOICE_HIGH_HZ = 3400;
const ENV_FRAME_SEC = 0.01;
const VOICE_LOCAL_WINDOW_SEC = 1.5;
/**
 * 活跃度平滑窗。**必须平滑**：人声字与字之间有 10~30ms 的小缝，逐帧比的话
 * 那种缝的活跃度也能掉到 0.04，切在那里听起来就是「切在字中间」——
 * 正是要避免的事。80ms 滑窗能把字缝抹平，而真正的换气停顿（200ms 以上）留得住。
 */
const VOICE_SMOOTH_SEC = 0.08;
/** 活跃度低于本地峰值的这个比例，算「这一刻没在唱」。 */
const VOICE_PAUSE_RATIO = 0.15;
/**
 * 至少安静这么久才算「停顿」。
 *
 * 这是最要紧的一条：人声字与字之间的缝大约 0.1~0.2 秒，活跃度也掉到 0.04，
 * 光看「多安静」会把那种缝隙当成停顿，切出来就是切在字中间。
 * 真正的换气停顿一般在 0.4 秒以上。0.25 秒是两者的分界。
 */
const VOICE_MIN_PAUSE_SEC = 0.25;
/** 一句台词：`start`/`end` 来自 ASR 的逐字时间聚合，单位秒。 */
export type SentenceLine = { start: number; end: number; text: string };

/**
 * 按**句子**切：只在「上一句结束 ~ 下一句开始」的中点下刀。
 *
 * 这是比静音阈值更好的办法，因为「句子」是语义单位，而音量判不出来：
 * 实测同一段人声里，0.17 秒的字缝和 0.2 秒的乐句换气在包络上几乎一样深，
 * 阈值调到能抓后者的程度，就会连前者一起抓。
 *
 * 两条规矩：
 * 1. **两句之间没有间隔（连着唱/连着说）就不切** —— 硬切会把一句话劈成两半；
 * 2. 切完太短的段落（< `minLength`）并进前一段，避免一行一个字变成一个节点。
 */
export function planRangesFromLines(lines: SentenceLine[], duration: number, opts: { minLength?: number } = {}): AudioRange[] {
    const minLength = opts.minLength ?? 2;
    const sorted = lines
        .filter((line) => Number.isFinite(line.start) && Number.isFinite(line.end) && line.end > line.start)
        .sort((a, b) => a.start - b.start);
    if (sorted.length < 2 || !Number.isFinite(duration) || duration <= MIN_RANGE) return [];
    const cuts: number[] = [];
    for (let i = 0; i < sorted.length - 1; i += 1) {
        const gap = sorted[i + 1].start - sorted[i].end;
        if (gap <= 0) continue;
        cuts.push(Math.min(duration - MIN_RANGE, Math.max(MIN_RANGE, (sorted[i].end + sorted[i + 1].start) / 2)));
    }
    if (cuts.length === 0) return [];
    const ranges: AudioRange[] = [];
    let start = 0;
    for (const cut of [...cuts, duration]) {
        if (cut - start > MIN_RANGE) {
            ranges.push({ start, end: cut });
            start = cut;
        }
    }
    // 太短的段落并进前一段（第一段太短就并进后一段）
    const merged: AudioRange[] = [];
    for (const range of ranges) {
        const previous = merged[merged.length - 1];
        const tooShort = range.end - range.start < minLength;
        const previousShort = previous ? previous.end - previous.start < minLength : false;
        if (previous && (tooShort || previousShort)) merged[merged.length - 1] = { start: previous.start, end: range.end };
        else merged.push({ ...range });
    }
    return merged;
}

/**
 * 切点**只往前挪**，最多 3 秒。
 *
 * 不往后延是有意的：往后延会让这一段超过用户要的秒数（要 10 秒变 12 秒）；
 * 往前挪只会让它变短 —— 「宁可短一点，绝不超」。所以每段都保证 ≤ 目标秒数。
 *
 * 3 秒是先测出来的：10 秒的目标切点，唯一的真停顿常在 9 秒多（乐句换气），
 * 1.2 秒够不着就只能退回字缝，听起来正是「切在字中间」。
 */
const SNAP_BACK_SEC = 3;
const SNAP_FORWARD_SEC = 0;

/** RBJ 二阶高通 / 低通，用于把人声频段抠出来。 */
function biquad(input: Float32Array, sampleRate: number, freq: number, q: number, highpass: boolean): Float32Array {
    const w0 = (2 * Math.PI * freq) / sampleRate;
    const cos = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    const b0 = highpass ? (1 + cos) / 2 : (1 - cos) / 2;
    const b1 = highpass ? -(1 + cos) : 1 - cos;
    const b2 = b0;
    const a1 = -2 * cos;
    const a2 = 1 - alpha;
    const out = new Float32Array(input.length);
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    for (let i = 0; i < input.length; i += 1) {
        const x0 = input[i];
        const y0 = (b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
        out[i] = y0;
        x2 = x1;
        x1 = x0;
        y2 = y1;
        y1 = y0;
    }
    return out;
}

/** 取单声道样本（多声道取平均，避免只取左声道漏掉人声）。 */
function monoAt(buffer: AudioBuffer, from: number, to: number): Float32Array {
    const start = Math.max(0, Math.floor(from * buffer.sampleRate));
    const end = Math.min(buffer.length, Math.ceil(to * buffer.sampleRate));
    const size = Math.max(0, end - start);
    const out = new Float32Array(size);
    for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
        const data = buffer.getChannelData(channel);
        for (let i = 0; i < size; i += 1) out[i] += data[start + i] ?? 0;
    }
    if (buffer.numberOfChannels > 1) {
        for (let i = 0; i < size; i += 1) out[i] /= buffer.numberOfChannels;
    }
    return out;
}

/** 人声活跃度曲线：0~1，除以本地峰值；`frameSec` 是每格的秒数。 */
export type VoiceActivity = { from: number; frameSec: number; activity: Float32Array };

export function voiceActivityProfile(buffer: AudioBuffer, from: number, to: number): VoiceActivity {
    const raw = monoAt(buffer, from, to);
    const frameSec = ENV_FRAME_SEC;
    const empty = { from, frameSec, activity: new Float32Array(0) };
    if (raw.length < 32) return empty;
    const voice = biquad(biquad(raw, buffer.sampleRate, VOICE_LOW_HZ, 0.707, true), buffer.sampleRate, VOICE_HIGH_HZ, 0.707, false);
    const frame = Math.max(1, Math.round(frameSec * buffer.sampleRate));
    const frames = Math.floor(voice.length / frame);
    if (frames < 3) return empty;
    const env = new Float32Array(frames);
    for (let f = 0; f < frames; f += 1) {
        let sum = 0;
        for (let i = 0; i < frame; i += 1) {
            const v = voice[f * frame + i];
            sum += v * v;
        }
        env[f] = Math.sqrt(sum / frame);
    }
    const half = Math.max(1, Math.round(VOICE_LOCAL_WINDOW_SEC / frameSec / 2));
    const activity = new Float32Array(frames);
    for (let f = 0; f < frames; f += 1) {
        let peak = 0;
        for (let k = Math.max(0, f - half); k <= Math.min(frames - 1, f + half); k += 1) {
            if (env[k] > peak) peak = env[k];
        }
        activity[f] = peak > 1e-6 ? env[f] / peak : 0;
    }
    // 平滑掉字与字之间的缝隙（见 VOICE_SMOOTH_SEC）
    const smooth = Math.max(1, Math.round(VOICE_SMOOTH_SEC / frameSec));
    if (smooth > 1) {
        const smoothed = new Float32Array(frames);
        for (let f = 0; f < frames; f += 1) {
            let sum = 0;
            let count = 0;
            for (let k = Math.max(0, f - smooth); k <= Math.min(frames - 1, f + smooth); k += 1) {
                sum += activity[k];
                count += 1;
            }
            smoothed[f] = sum / count;
        }
        return { from, frameSec, activity: smoothed };
    }
    return { from, frameSec, activity };
}

/**
 * 在 `[target-back, target+forward]` 里找人声停顿点，返回秒数。
 *
 * 不是「低于某个阈值就算停顿」——实测有混响尾巴和 BGM 时谷不够深，那样会
 * 一个停顿都找不到，然后退回随便切。改成两件事一起打分：
 *
 *     score = 活跃度 + 离目标多远（每秒折 0.12）
 *
 * 于是「安静的、且离目标不太远」的那一帧胜出：真停顿永远比字中间安静得多，
 * 折进去那点距离罚分不会把它挤掉；而没有停顿的时候，自然落在最轻的地方。
 */
export function vocalPausePoint(buffer: AudioBuffer, target: number, back = SNAP_BACK_SEC, forward = SNAP_FORWARD_SEC): number {
    const from = Math.max(0, target - back);
    const to = Math.min(buffer.duration, target + forward);
    if (to - from < ENV_FRAME_SEC * 2) return target;
    const { frameSec, activity } = voiceActivityProfile(buffer, from, to);
    const frames = activity.length;
    if (frames === 0) return target;

    // 第一步：找「够长的安静段」，切在段中点。这才是人声真的停了。
    const minRun = Math.max(2, Math.round(VOICE_MIN_PAUSE_SEC / frameSec));
    let best: { time: number; distance: number; activity: number } | null = null;
    let start = -1;
    for (let f = 0; f <= frames; f += 1) {
        const quiet = f < frames && activity[f] <= VOICE_PAUSE_RATIO;
        if (quiet && start < 0) start = f;
        if (!quiet && start >= 0) {
            const end = f;
            if (end - start >= minRun) {
                const center = (start + end - 1) / 2;
                const time = from + center * frameSec;
                let sum = 0;
                for (let k = start; k < end; k += 1) sum += activity[k];
                const score = { time, distance: Math.abs(time - target), activity: sum / (end - start) };
                if (!best || score.distance < best.distance || (score.distance === best.distance && score.activity < best.activity)) best = score;
            }
            start = -1;
        }
    }
    if (best) return Math.min(to, Math.max(from, best.time));

    // 第二步：整段都在唱，没有够长的停顿 —— 退成「最安静且离目标最近」的一帧，
    // 至少切在气最弱的地方，而不是随手一刀。
    const distancePenalty = 0.12;
    let bestFrame = 0;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let f = 0; f < frames; f += 1) {
        const time = from + f * frameSec;
        const score = activity[f] + distancePenalty * Math.abs(time - target);
        if (score < bestScore) {
            bestScore = score;
            bestFrame = f;
        }
    }
    return Math.min(to, Math.max(from, from + bestFrame * frameSec));
}

/**
 * 按固定时长切出来的硬边界，逐个人声停顿处。
 *
 * 三条硬规矩：
 * 1. 只动**内部边界**：开头永远是 0，结尾永远是整段末尾，不会漏或多出声音；
 * 2. **只往前挪**，所以每段只会比目标短，不会超（`maxLength` 还会兜一层）；
 * 3. 两侧都留 `minLength` 余量，免得吸出 0.1 秒的碎片。
 *
 * 处理顺序是**从后往前**：往前挪会让「后一段」变长，必须先知道后一段的终点，
 * 才能算出这个边界最远能挪到哪（`nextEnd - maxLength` 就是下限）。
 * 正着处理的话，后一段会被前一次的挪动顶成超出目标长度。
 */
export function snapRangesToVoice(buffer: AudioBuffer, ranges: AudioRange[], opts: { minLength?: number; maxLength?: number } = {}): AudioRange[] {
    const minLength = opts.minLength ?? MIN_RANGE;
    const maxLength = opts.maxLength;
    const out = ranges.map((range) => ({ ...range }));
    for (let i = out.length - 2; i >= 0; i -= 1) {
        const start = out[i].start;
        const target = out[i].end;
        const nextEnd = out[i + 1].end;
        let lower = start + minLength;
        if (maxLength) lower = Math.max(lower, nextEnd - maxLength);
        const back = Math.min(SNAP_BACK_SEC, Math.max(0, target - lower));
        if (back < ENV_FRAME_SEC) continue;
        const point = vocalPausePoint(buffer, target, back, SNAP_FORWARD_SEC);
        if (point >= target || point < lower) continue;
        out[i] = { start, end: point };
        out[i + 1] = { start: point, end: nextEnd };
    }
    // 吸附把边界挪走后，`planFixedRanges` 里那次「尾巴太短就并进前一段」已经不算数，
    // 这里再收一次；但并完会超过目标长度就宁可留着小尾巴 ——
    // 「不超过」是硬约束，「不太碎」是软约束。
    while (out.length > 1) {
        const last = out[out.length - 1];
        const previous = out[out.length - 2];
        if (last.end - last.start >= Math.min(previous.end - previous.start, 1)) break;
        if (maxLength && last.end - previous.start > maxLength) break;
        out.pop();
        out[out.length - 1] = { start: previous.start, end: last.end };
    }
    return out;
}
