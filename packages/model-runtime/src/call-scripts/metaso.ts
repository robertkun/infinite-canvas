import { createVideoProtocolScript } from "./video-template.js";

/**
 * 秘塔 AI（metaso.cn）视频生成。
 *
 * ## 为什么单独一个脚本，而不是复用 seedance-video
 *
 * 秘塔同时提供 Ark 兼容协议（`/api/v3/contents/generations/tasks`，结构上和
 * `seedance-video` 一样），把 baseUrl 指过去就能跑。但 Ark 那条只覆盖「提交/查询」，
 * 拿不到 H3 自己的开关：
 *
 * - `generate_audio`：H3 默认**带音轨**，Ark 协议里没有这个字段，
 *   想静音只能另想办法；
 * - `aigc_watermark`：显式水印开关；
 * - `generate_tail_frame` / `context_ir_enabled` / `fast_mode` / 2K 再生成，
 *   Ark 协议都没有。
 *
 * 所以这里走秘塔的**原生 V2 接口**，和其它渠道的脚本平级。
 *
 * ## 三个必须转换的地方（不转就是 400）
 *
 * 1. **分辨率**：画布给的档位是 `480p / 720p / 1080p`，秘塔认的是
 *    `480p / 512p / 768P / 1080p / 2K`——没有 720p，且 `768P`、`2K` 的字母
 *    **必须大写**。所以 720p 映射到 768P，其余原样。
 * 2. **时长**：4–30 秒，2K 只有 4–15 秒。画布的 10/20/30/40/50/60 档位直接传
 *    会被拒，要夹到区间里。
 * 3. **比例**：纯文生视频不支持 `adaptive`；给了参考图/参考视频才推荐 adaptive。
 * 4. **素材地址**：秘塔只认三种——公网 HTTP(S)、`data:xxx;base64,...`、
 *    `mm_file://<file_id>`。画布给的 `asset://images/...`（本机资产）
 *    原样发过去会被拒：`image_url.url must be a public http(s) URL (2013)`。
 *    所以除 data: 与 mm_file: 外，本地资产一律转 base64。
 *
 * 素材引用（`图片1`/`视频1`/`音频1`）由提示词决定，这里只按输入顺序塞 content。
 */
export const metasoScripts = [createVideoProtocolScript(
    "metaso-video",
    "秘塔 AI 视频（H3 / Seedance）",
    "/api/minimax/v2",
    "POST {root}/video_generation\n秘塔 AI（metaso.cn）；MiniMax-H3 与 Seedance 2.0/2.5 共用一套创建与查询接口，支持首尾帧 + 参考图混用、原生音轨、30 秒长视频。查询 GET {root}/query/video_generation/{taskId}。",
    {},
    {
        query: String.raw`if (taskId) {
    const state = await utils.request({
        method: "get",
        url: root + "/query/video_generation/" + encodeURIComponent(taskId),
        headers,
    });
    // 单任务查询返回 { task: {...} }；列表接口返回 { items: [...] }。
    // 两种都兜住，免得换个调用方式就解析不到。
    const task = (state && state.task) || state || {};
    const status = String(task.status || "").toLowerCase();
    if (status === "succeeded") {
        const url = task.content && task.content.url;
        return url ? { status: "completed", result: { url } } : { status: "failed" };
    }
    if (["queued", "running", "processing", "pending"].includes(status)) {
        return { status: "pending" };
    }
    // failed / cancelled 是终态。**不把服务返回的 error 正文抛出去**：
    // 上游文案带内部参数细节，抛到页面上既看不懂也不该进日志。
    return { status: "failed" };
}`,
        create: String.raw`// 画布档位 → 秘塔枚举。720p 没有对应项（用 768P），
// 768P / 2K 的字母必须大写，小写会被接口拒。
const RESOLUTIONS = {
    "480p": "480p",
    "512p": "512p",
    "720p": "768P",
    "768p": "768P",
    "768P": "768P",
    "1080p": "1080p",
    "2k": "2K",
    "2K": "2K",
};
const RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
const wanted = String(options.resolution || "768P");
const resolution = RESOLUTIONS[wanted] || RESOLUTIONS[wanted.toLowerCase()] || "768P";
// 时长 4–30 秒，2K 只能 4–15 秒。不足 4 秒补到 4，超了夹回上限。
const maxSeconds = resolution === "2K" ? 15 : 30;
const seconds = Math.min(Math.max(Math.round(Number(options.seconds) || 10), 4), maxSeconds);

const referenceMode =
    options.mode === "reference" || videos.length > 0 || audios.length > 0;
// 素材地址归一（图片/视频/音频同一套）：
// · data: / mm_file: 已经是合规形式，原样用；
// · asset: / blob: / 其它内部地址 → toDataUrl 转 base64（秘塔支持 data URI）；
// · http(s) → 先试 toPublicUrl（本来就是公网地址会原样返回），
//   失败（本工作区没配对象存储、或地址是 127.0.0.1）再退回 base64。
// 为什么不能像原来那样把 asset: 直接透传：秘塔的校验就是查协议，
// 收到 asset:// 直接 400/2013，连请求都进不去。
const mediaUrl = async (source) => {
    const text = String(source || "");
    if (/^data:/i.test(text) || /^mm_file:\/\//i.test(text)) return text;
    if (!/^https?:\/\//i.test(text)) return await utils.toDataUrl(text);
    try {
        return await utils.toPublicUrl(text);
    } catch {
        return await utils.toDataUrl(text);
    }
};
const content = [{
    type: "text",
    text: prompt,
}];
for (const [index, image] of images.entries()) {
    content.push({
        type: "image_url",
        image_url: { url: await mediaUrl(image) },
        // 首尾帧与参考图不能混用：一旦有视频/音频参考，图片全部按参考图提交。
        role: referenceMode ? "reference_image"
            : index === 0 ? "first_frame"
            : "last_frame",
    });
}
for (const video of videos) {
    content.push({
        type: "video_url",
        video_url: { url: await mediaUrl(video) },
        role: "reference_video",
    });
}
for (const audio of audios) {
    content.push({
        type: "audio_url",
        audio_url: { url: await mediaUrl(audio) },
        role: "reference_audio",
    });
}
const data = {
    model,
    content,
    resolution,
    duration: seconds,
    // 纯文生视频不支持 adaptive；有参考图且不是参考模式时才用它。
    ratio: images.length && !referenceMode
        ? "adaptive"
        : RATIOS.includes(options.ratio) ? options.ratio : "16:9",
};
// generate_audio / aigc_watermark 只有 MiniMax-H3 认，Seedance 传了会被拒。
if (/h3|minimax/i.test(String(model))) {
    data.generate_audio = Boolean(options.generateAudio);
    if (options.watermark) data.aigc_watermark = true;
}
const created = await utils.request({
    method: "post",
    url: root + "/video_generation",
    headers,
    data,
});
const id = created && (created.task_id || created.id);
if (!id) throw new Error("video request failed");
return { id };`,
    },
)];
