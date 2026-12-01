import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

export const muVideoScripts: CallScript[] = [
    {
        id: "mu-video",
        name: "MU Video 协议视频",
        description: "POST /v1/videos/generations\nMU Video；按参考素材选择文生、首帧、首尾帧、多图参考或视频续写；查询 GET /v1/tasks/{task_id}。\n本地素材先用 /v1/files 换成公网地址，文件权限不可用时内联提交。",
        capability: "video",
        source: createCallScriptSource("video", String.raw`const {
    model,
    prompt,
    images,
    videos,
    audios,
    taskId,
    options,
    utils,
} = params;
// 皮皮虾AI 扁平视频入口：参数放顶层，提交后轮询任务直到 is_final。
const RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4"];
const DURATIONS = [5, 10, 20, 30, 40, 50, 60];

// 本地素材先换成公网地址；文件接口不可用时改用 data URL，本次提交不再重试。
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

// 完成态的结果地址：主字段、data、attachments 或 result.videos 任一处出现即可。
function outputUrl(state) {
    for (const key of ["output_url", "result_url", "url", "video_url"]) {
        if (typeof state[key] === "string" && /^https?:/i.test(state[key])) return state[key];
    }
    const items = [];
    if (Array.isArray(state.data)) items.push(...state.data);
    if (Array.isArray(state.attachments)) {
        for (const item of state.attachments) {
            if (!item) continue;
            items.push(item);
            if (Array.isArray(item.urls)) items.push(...item.urls.map((url) => ({ url })));
        }
    }
    if (state.result && Array.isArray(state.result.videos)) items.push(...state.result.videos);
    for (const item of items) {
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
    return state.is_final ? { status: "failed" } : { status: "pending" };
}
// MU 只用一段参考视频做续写，其余模式最多四张图片。
if (
    audios.length ||
    videos.length > 1 ||
    images.length > 4 ||
    (videos.length && images.length > 1)
) {
    throw new Error("SCRIPT_VIDEO_REFERENCES_UNSUPPORTED");
}
let mode = "reference";
if (videos.length) {
    mode = "extend";
} else if (!images.length) {
    mode = "text-to-video";
} else if (images.length === 1) {
    mode = "first-frame";
} else if (images.length === 2 && options.mode !== "reference") {
    mode = "first-last";
}
const data = {
    model,
    prompt,
    mode,
};
// 续写不支持画幅、时长等参数，其余模式按 MU 的枚举取值。
if (mode !== "extend") {
    let duration = DURATIONS[0];
    for (const value of DURATIONS) {
        if (value <= Number(options.seconds || DURATIONS[0])) duration = value;
    }
    data.duration = duration;
    data.resolution = "720p";
    data.aspect_ratio = RATIOS.includes(options.ratio) ? options.ratio : RATIOS[0];
    data.mute_voice = !options.generateAudio;
}
if (images.length) {
    data.images = [];
    for (const image of images) {
        data.images.push(await mediaUrl(image));
    }
}
if (videos.length) {
    data.videos = [await mediaUrl(videos[0])];
}
const created = await utils.http.post("/videos/generations", data);
const id = created.task_id || created.id;
if (!id) {
    throw new Error("video request failed");
}
return { id };`),
    },
];
