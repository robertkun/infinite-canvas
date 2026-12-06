import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

/**
 * 皮皮虾 media 协议：`POST /v1/media/generate` + `GET /v1/tasks/{task_id}`。
 *
 * 和 `openai-video`（`POST /v1/videos` 表单 + `/v1/videos/{id}`）不是一套东西：
 * 这里参数全部塞在 `params` 里，提交只回 `{code, msg, data:{task_id}}`，
 * 结果要轮询 `/v1/tasks/{id}` 拿 `output_url`。
 *
 * 判终态永远看 `is_final`，不要枚举 `status`——文档明确说还有 `needs_review`
 * 这种短暂的第五值，枚举会把它判死。
 */
export const mediaScripts: CallScript[] = [
    {
        id: "media-video",
        name: "Media 协议视频",
        description:
            "POST /v1/media/generate（参数放 params）\n文生视频 / 首帧 / 首尾帧 / 多模态参考；查询 GET /v1/tasks/{task_id}，判终态看 is_final。\n本地素材先用 /v1/files 换公网地址，文件权限不可用时内联 data URL（平台会转存 CDN）。",
        capability: "video",
        source: createCallScriptSource(
            "video",
            String.raw`const { model, prompt, images, videos, audios, taskId, options, utils } = params;
// 皮皮虾 media 协议：参数放 params 里，提交回 task_id，再轮询 /v1/tasks/{id}。
const RATIOS = ["16:9", "9:16", "21:9", "4:3", "1:1", "3:4"];
const RESOLUTIONS = ["480p", "768p", "1080p", "2k"];

// 本地素材先换成公网地址；文件接口不可用时退回 data URL，本次提交不再重试。
let canUpload = true;
async function mediaUrl(source) {
    if (/^https?:/i.test(source)) return source;
    if (canUpload) {
        const blob = await utils.toBlob(source);
        const form = new FormData();
        form.append("file", blob, "reference." + (blob.type.split("/")[1] || "bin"));
        try {
            const uploaded = await utils.http.post("/files", form);
            if (uploaded && typeof uploaded.url === "string") return uploaded.url;
        } catch {
            canUpload = false;
        }
    }
    return utils.toDataUrl(source);
}

// output_url 是文档里的权威字段，其余位置兜底。
function outputUrl(state) {
    for (const key of ["output_url", "result_url", "video_url", "url"]) {
        if (typeof state[key] === "string" && /^https?:/i.test(state[key])) return state[key];
    }
    const items = [];
    const result = state.result || {};
    if (Array.isArray(result.videos)) items.push(...result.videos);
    if (Array.isArray(result.data)) items.push(...result.data);
    for (const item of items) {
        if (typeof item === "string" && /^https?:/i.test(item)) return item;
        if (item && typeof item.url === "string") return item.url;
    }
    return "";
}

if (taskId) {
    const state = await utils.http.get("/tasks/" + encodeURIComponent(taskId));
    const status = String(state.status || "").toLowerCase();
    if (status === "failed") {
        return { status: "failed" };
    }
    if (status === "completed") {
        const url = outputUrl(state);
        return url ? { status: "completed", result: { url } } : { status: "failed" };
    }
    // 判终态只看 is_final：needs_review 之类不是终点，别当失败。
    return state.is_final ? { status: "failed" } : { status: "pending" };
}

const body = {};
// 时长文档是 4~15 秒的整数（极少数线路到 30），按 4~15 夹住，发字符串。
const seconds = Math.round(Number(options.seconds) || 5);
body.duration = String(Math.min(15, Math.max(4, seconds)));
if (RESOLUTIONS.includes(options.resolution)) body.resolution = options.resolution;
if (RATIOS.includes(options.ratio)) body.aspect_ratio = options.ratio;

// 模式按「手上有什么素材」定，不按 UI 的叫法硬套：
// 有参考视频/音频 → 多模态参考；否则按图片张数分首帧 / 首尾帧 / 纯文本。
const hasRefMovie = videos.length > 0 || audios.length > 0;
if (hasRefMovie || (options.mode === "reference" && images.length > 0)) {
    body.mode = "reference";
} else if (images.length >= 2) {
    body.mode = "first-last";
} else if (images.length === 1) {
    body.mode = "first-frame";
} else {
    body.mode = "text-to-video";
}
// 首帧/首尾帧的图按顺序给（第 1 张首帧、第 2 张尾帧），参考模式最多 9 张。
const imageLimit = body.mode === "first-frame" ? 1 : body.mode === "first-last" ? 2 : 9;
if (images.length && body.mode !== "text-to-video") {
    body.images = [];
    for (const image of images.slice(0, imageLimit)) {
        body.images.push(await mediaUrl(image));
    }
}
if (body.mode === "reference") {
    if (videos.length) {
        body.videos = [];
        for (const video of videos.slice(0, 3)) body.videos.push(await mediaUrl(video));
    }
    if (audios.length) {
        body.audios = [];
        for (const audio of audios.slice(0, 3)) body.audios.push(await mediaUrl(audio));
    }
}

const created = await utils.http.post("/media/generate", { model, prompt, params: body });
if (created && created.code !== undefined && Number(created.code) !== 200) {
    throw new Error(created.msg || created.message || "video request failed");
}
const payload = created && created.data !== undefined ? created.data : created;
const id = payload && (payload.task_id || payload.id);
if (!id) {
    throw new Error("video request failed");
}
return { id };`
        ),
    },
];
