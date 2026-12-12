import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

export const openaiScripts: CallScript[] = [
    {
        id: "openai-image",
        name: "Images 协议生图",
        description: "生图：POST /v1/images/generations\n编辑：POST /v1/images/edits",
        logo: "/icons/openai.svg",
        invertInDark: true,
        capability: "image",
        source: createCallScriptSource("image", String.raw`const { model, prompt, images, apiKey, options, utils } = params;
// 图片生成与编辑；参考图存在时使用编辑请求。
const { size, count } = options;
const quality = ["low", "medium", "high", "xhigh", "max"].includes(options.quality) ? options.quality : undefined;
const background = options.background === "transparent" ? "transparent" : undefined;
// 沿用此调用方式原有的尺寸约束，其他脚本自行决定支持的尺寸。
if (size) {
    const [width, height] = size.split("x").map(Number);
    if (
        !Number.isInteger(width) ||
        !Number.isInteger(height) ||
        width <= 0 ||
        height <= 0 ||
        width % 16 ||
        height % 16 ||
        Math.max(width, height) > 3840 ||
        Math.max(width, height) / Math.min(width, height) > 3 ||
        width * height < 655360 ||
        width * height > 8294400
    ) {
        throw new Error("unsupported image size");
    }
}
const fields = {
    model,
    prompt,
    n: count,
    output_format: "png",
};
if (size) {
    fields.size = size;
}
if (quality) {
    fields.quality = quality;
}
if (background) {
    fields.background = background;
}
if (!model.includes("gpt-image")) {
    fields.response_format = "b64_json";
}
let data;
if (images.length) {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) {
        form.set(key, String(value));
    }
    const field = images.length > 1 ? "image[]" : "image";
    for (const image of images) {
        form.append(field, await utils.toBlob(image), "ref.png");
    }
    data = await utils.request({
        method: "post",
        url: utils.http.url("/images/edits"),
        headers: { Authorization: "Bearer " + apiKey },
        data: form,
        timeout: 60000,
    });
} else {
    data = await utils.request({
        method: "post",
        url: utils.http.url("/images/generations"),
        headers: { Authorization: "Bearer " + apiKey },
        data: fields,
        timeout: 60000,
    });
}
if (data.error || (data.code !== undefined && data.code !== 0)) {
    const detail = typeof data.error === "string" ? data.error : data.error?.message || data.message;
    throw new Error(detail ? "image request failed: " + detail : "image request failed");
}
return data.data || data.images || data.results;`),
    },
    {
        id: "gt-async-image",
        name: "GT 异步生图（提交即返回，轮询进度）",
        description: "参考图先 /v1/files 换公网 URL\nPOST /api/v1/model-runtime/invoke 拿 task_id\nGET /v1/tasks/{id} 轮询进度（120 秒封顶）",
        logo: "/icons/openai.svg",
        invertInDark: true,
        capability: "image",
        source: createCallScriptSource("image", String.raw`const { model, prompt, images, apiKey, baseUrl, options, utils } = params;
// 生图统一走异步任务：提交即拿 task_id，再轮询 GET /v1/tasks/{id} 读真实进度。
// 参考图先经 /v1/files 换成公网地址（异步入口只收 URL）；上传不成功就回退到
// 同步的 /v1/images/edits，保证没有 files 权限的 key 也能出图。
const { size, count, quality, background } = options;
const base = String(baseUrl || "").replace(/\/+$/, "");
if (!base) throw new Error("渠道没配置 baseUrl");
// baseUrl 允许写成 …/v1（和 buildModelApiUrl 的约定一致），这里拼的是站点根路径。
const root = base.replace(/\/v1$/i, "");
const auth = { Authorization: "Bearer " + apiKey };
// axios 的原文是「timeout of 60000ms exceeded」，换成能看懂的秒数
// 并且把错误码带回给上层：不带 code 的话，toModelError 认不出这是超时，
// 会被兜底成 MODEL_FAILED，界面上只剩「本次生成未完成，请检查模型配置」，
// 明明等了 4 分钟却说是配置问题。
const friendly = (error, seconds) => {
    const message = error instanceof Error ? error.message : String(error);
    if (/timeout of \d+ms exceeded/i.test(message)) {
        const timeout = new Error("上游 " + seconds + " 秒没有响应，已中止（可重试）");
        timeout.code = "ECONNABORTED";
        return timeout;
    }
    return error;
};
// 超时与断网是「这条线路传不动」，换一个同样大的请求重试没有意义。
const transportFailed = (error) =>
    !!error && (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT" || error.code === "ERR_NETWORK");
if (size) {
    const [width, height] = size.split("x").map(Number);
    if (
        !Number.isInteger(width) ||
        !Number.isInteger(height) ||
        width <= 0 ||
        height <= 0 ||
        width % 16 ||
        height % 16 ||
        Math.max(width, height) > 3840 ||
        Math.max(width, height) / Math.min(width, height) > 3 ||
        width * height < 655360 ||
        width * height > 8294400
    ) {
        throw new Error("unsupported image size");
    }
}
// 网关的多模型入口要求 params 里也带 model（只给 model_id 在 edit 时报「缺少 model 字段」）
const params0 = { model, prompt, n: count, output_format: "png" };
if (size) params0.size = size;
if (quality) params0.quality = quality;
if (background) params0.background = background;

// 1) 参考图 → 公网 URL。失败返回空数组，交给同步编辑兜底。
const uploadRefs = async () => {
    const urls = [];
    for (const image of images) {
        const form = new FormData();
        form.append("file", await utils.toBlob(image), "ref.png");
        form.append("purpose", "reference");
        // 参考图上传是这条链路最慢的一步：实测皮皮虾AI 的上行卡在约 115KB/s，
        // 3MB 的参考图光上传就要 26 秒。原来给 120 秒，一张图能卡两分钟。
        let uploaded;
        try {
            uploaded = await utils.request({ method: "post", url: root + "/v1/files", headers: auth, data: form, timeout: 60000 });
        } catch (error) {
            throw friendly(error, 60);
        }
        const url = uploaded?.url || uploaded?.data?.url || uploaded?.URL || "";
        if (!url) throw new Error("参考图上传没拿到 url：" + JSON.stringify(uploaded).slice(0, 160));
        urls.push(url);
    }
    return urls;
};
let attachments = [];
let uploadNote = "";
let uploadError = null;
if (images.length) {
    try {
        attachments = await uploadRefs();
    } catch (error) {
        uploadNote = error instanceof Error ? error.message : String(error);
        uploadError = error;
    }
}

// 2) 上传失败兜底：同步编辑，直接把参考图 multipart 发过去
//    仅限「上传接口存在但不给用」的情况（401/403/404 这类有状态码的快速失败）。
//    如果是超时或断网，说明这条线路压根传不动 3MB 的 body，再用同样大的请求
//    走一次同步编辑只会白等第二个超时（实测 120 + 120 = 4 分钟），直接报上去。
if (images.length && !attachments.length) {
    if (transportFailed(uploadError)) throw uploadError;
    const form = new FormData();
    for (const [key, value] of Object.entries(params0)) form.set(key, String(value));
    const field = images.length > 1 ? "image[]" : "image";
    for (const image of images) form.append(field, await utils.toBlob(image), "ref.png");
    let data;
    try {
        // 这条预算要装两件事：把参考图传上去（实测 3MB 要 27 秒）＋ 模型出图（常见 60~90 秒）。
        // 用户口径是「图片最长等待 60 秒，之后中断」——所以这里和生图请求统一 60 秒。
        // 代价要说清楚：参考图偏大时，上传就吃掉一半预算，剩下的时间只够模型出一张快的图；
        // 真撞了超时会明确提示「上游 60 秒没有响应，已中止」，不会静默转圈。
        data = await utils.request({ method: "post", url: utils.http.url("/images/edits"), headers: auth, data: form, timeout: 60000 });
    } catch (error) {
        throw friendly(error, 60);
    }
    if (data?.error || (data?.code !== undefined && data.code !== 0)) {
        const detail = typeof data.error === "string" ? data.error : data.error?.message || data.message;
        throw new Error(detail ? "image edit failed: " + detail : "image edit failed");
    }
    const list = data?.data || data?.images || data?.results || [];
    const urls = list.map((item) => (typeof item === "string" ? item : item && (item.url || (item.b64_json ? "data:image/png;base64," + item.b64_json : "")))).filter(Boolean);
    if (!urls.length) throw new Error("编辑接口没有返回图片");
    utils.onDelta?.("走同步编辑（参考图上传不可用：" + uploadNote.slice(0, 60) + "）");
    return urls.map((url) => ({ url }));
}

// 3) 异步提交
let submit;
try {
    submit = await utils.request({
        method: "post",
        url: root + "/api/v1/model-runtime/invoke",
        headers: auth,
        data: {
            model_id: model,
            modality: "image",
            operation: attachments.length ? "edit" : "generate",
            params: params0,
            ...(attachments.length ? { attachments } : {}),
        },
        timeout: 30000,
    });
} catch (error) {
    throw friendly(error, 30);
}
if (submit?.error || (submit?.code !== undefined && submit.code !== 0)) {
    const detail = typeof submit.error === "string" ? submit.error : submit.error?.message || submit.message;
    throw new Error(detail ? "image request failed: " + detail : "image request failed");
}
const taskId = submit?.task_id || submit?.taskId || submit?.data?.task_id || submit?.id || "";
if (!taskId) throw new Error("提交后没拿到 task_id：" + JSON.stringify(submit).slice(0, 200));

// 4) 轮询进度（写进任务快照，画布上能看到）
let done;
try {
done = await utils.poll(
    () => utils.request({ url: root + "/v1/tasks/" + encodeURIComponent(taskId), headers: auth, timeout: 15000 }),
    (task) => {
        if (!task) return null;
        if (task.status === "failed") throw new Error("生图失败：" + (task.error || task.error_code || "unknown"));
        if (task.is_final) return task;
        // 上游跑的时候 progress 常为 null，只有 stage 有意义，别显示成「?%」
        const stageZh = { queued: "排队中", pending: "排队中", processing: "生成中", reviewing: "审核中", delivered: "已交付" };
        const pct = task.progress === null || task.progress === undefined || task.progress === "" ? "" : String(task.progress) + "% · ";
        utils.onDelta?.("上游：" + pct + (stageZh[task.stage] || task.stage || "处理中"));
        return null;
    },
    { intervalMs: 2500, timeoutMs: 120000 },
);
} catch (error) {
    throw friendly(error, 60);
}
const urls = (done.data || []).map((item) => (typeof item === "string" ? item : item && item.url)).filter(Boolean);
if (!urls.length && done.result_url) urls.push(done.result_url);
if (!urls.length) throw new Error("任务完成但没有图片地址");
return urls.map((url) => ({ url }));`),
    },
    {
        id: "openai-text",
        name: "Responses 协议文本",
        description: "POST /v1/responses",
        logo: "/icons/openai.svg",
        invertInDark: true,
        capability: "text",
        source: createCallScriptSource("text", String.raw`if (params.tools) {
    const reasoningModel = params.reasoningEffort !== "auto";
    return params.utils.runTextAgent("responses", {
        providerOptions: {
            openai: {
                store: false,
                // 只有用户明确选择思考层级时才按推理模型发送 reasoning，避免不支持的网关直接拒绝请求。
                ...(reasoningModel ? { forceReasoning: true, systemMessageMode: "system", reasoningEffort: params.reasoningEffort, reasoningSummary: "detailed" } : {}),
            },
        },
    });
}

const { model, messages, apiKey, reasoningEffort, utils } = params;
// Responses 流式文本；onDelta 接收截至目前的完整文本。
const input = messages.map(({ role, content }) => ({
    role,
    content: Array.isArray(content)
        ? content.map((part) =>
              part.type === "text"
                  ? {
                        type: "input_text",
                        text: part.text,
                    }
                  : {
                        type: "input_image",
                        image_url: part.image_url.url,
                    },
          )
        : content,
}));
let text = "";
await utils.stream(
    {
        url: utils.http.url("/responses"),
        headers: { Authorization: "Bearer " + apiKey },
        data: {
            model,
            input,
            stream: true,
            ...(reasoningEffort === "auto" ? {} : { reasoning: { effort: reasoningEffort } }),
        },
    },
    (event) => {
        if (
            event.error ||
            event.type === "error" ||
            event.type === "response.failed" ||
            event.type === "response.incomplete"
        ) {
            throw new Error("text request failed");
        }
        if (event.type === "response.output_text.delta") {
            text += event.delta;
        }
        if (!text && event.type === "response.output_text.done") {
            text = event.text;
        }
        const response = event.response || event;
        if (response.error) {
            throw new Error("text request failed");
        }
        if (!text && response.output) {
            text = response.output
                .flatMap((item) => (item.type === "message" ? item.content : []))
                .filter((part) => part.type === "output_text")
                .map((part) => part.text)
                .join("");
        }
        if (text) {
            utils.onDelta(text);
        }
    },
);
return text;`),
    },
    {
        id: "openai-video",
        name: "Videos 协议视频",
        description: "POST /v1/videos\n文生 / 单张参考图；查询与下载：/{id}、/{id}/content。",
        logo: "/icons/openai.svg",
        invertInDark: true,
        capability: "video",
        source: createCallScriptSource("video", String.raw`const { model, prompt, images, videos, audios, taskId, options, utils } = params;
// taskId 为空时创建任务；有值时查询一次，应用负责持续查询与恢复。
function unwrap(payload) {
    if (taskId && (payload.status === "failed" || payload.status === "cancelled")) {
        return payload;
    }
    if (
        payload.error ||
        (payload.code !== undefined && payload.code !== 0 && payload.code !== "0")
    ) {
        throw new Error("video request failed");
    }
    return payload.code !== undefined ? payload.data : payload;
}
if (taskId) {
    const state = unwrap(await utils.http.get("/videos/" + encodeURIComponent(taskId)));
    if (state.status === "failed" || state.status === "cancelled") {
        return { status: "failed" };
    }
    const url =
        state.video_url ||
        state.result_url ||
        state.url ||
        state.content?.video_url ||
        state.content?.url;
    if (url) {
        return {
            status: "completed",
            result: { url },
        };
    }
    if (state.status === "completed") {
        return {
            status: "completed",
            result: await utils.http.get("/videos/" + encodeURIComponent(taskId) + "/content", {
                responseType: "blob",
            }),
        };
    }
    return { status: "pending" };
}
// 标准 Videos 仅上传一个 input_reference 文件；多素材请选对应协议。
if (images.length > 1 || videos.length || audios.length) {
    throw new Error("SCRIPT_VIDEO_REFERENCES_UNSUPPORTED");
}
const form = new FormData();
form.set("model", model);
form.set("prompt", prompt);
form.set("seconds", options.seconds);
if (options.size) {
    form.set("size", options.size);
}
if (images.length) {
    form.append("input_reference", await utils.toBlob(images[0]), "reference.png");
}
const created = unwrap(await utils.http.post("/videos", form));
return { id: created.id };`),
    },
    {
        id: "openai-multimodal-video",
        name: "Videos 扩展协议视频",
        description: "POST /v1/videos\n需支持 first_frame、image[]、video[]、audio[] 扩展字段。",
        logo: "/icons/openai.svg",
        invertInDark: true,
        capability: "video",
        source: createCallScriptSource("video", String.raw`const { model, prompt, images, videos, audios, taskId, options, utils } = params;
// taskId 为空时创建任务；有值时查询一次，应用负责持续查询与恢复。
function unwrap(payload) {
    if (taskId && (payload.status === "failed" || payload.status === "cancelled")) {
        return payload;
    }
    if (
        payload.error ||
        (payload.code !== undefined && payload.code !== 0 && payload.code !== "0")
    ) {
        throw new Error("video request failed");
    }
    return payload.code !== undefined ? payload.data : payload;
}
if (taskId) {
    const state = unwrap(await utils.http.get("/videos/" + encodeURIComponent(taskId)));
    if (state.status === "failed" || state.status === "cancelled") {
        return { status: "failed" };
    }
    const url =
        state.video_url ||
        state.result_url ||
        state.url ||
        state.content?.video_url ||
        state.content?.url;
    if (url) {
        return {
            status: "completed",
            result: { url },
        };
    }
    if (state.status === "completed") {
        return {
            status: "completed",
            result: await utils.http.get("/videos/" + encodeURIComponent(taskId) + "/content", {
                responseType: "blob",
            }),
        };
    }
    return { status: "pending" };
}
const { seconds, size, resolution, ratio, generateAudio, watermark, mode } = options;
const form = new FormData();
for (const [key, value] of Object.entries({
    model,
    prompt,
    seconds,
    size: size || "1280x720",
    resolution_name: resolution,
    generate_audio: generateAudio,
    watermark,
    mode,
})) {
    form.set(key, String(value));
}
if (ratio && ratio !== "auto") {
    form.set("ratio", ratio);
}
for (let i = 0; i < images.length; i++) {
    const blob = await utils.toBlob(images[i]);
    const field = mode === "frames" ? (i === 0 ? "first_frame" : "last_frame") : "image[]";
    form.append(field, blob, "ref.png");
    form.append("images", blob, "ref.png");
}
for (const url of videos) {
    form.append("video[]", await utils.toBlob(url), "ref.mp4");
}
for (const url of audios) {
    form.append("audio[]", await utils.toBlob(url), "ref.mp3");
}
const created = unwrap(await utils.http.post("/videos", form));
return { id: created.id };`),
    },
    {
        id: "openai-audio",
        name: "Speech 协议音频",
        description: "POST /v1/audio/speech",
        logo: "/icons/openai.svg",
        invertInDark: true,
        capability: "audio",
        source: createCallScriptSource("audio", String.raw`const { model, prompt, options, utils } = params;
const { instructions } = options;
const voices = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse", "marin", "cedar"];
const formats = ["mp3", "wav", "opus", "aac", "flac", "pcm"];
const voice = voices.includes(options.voice) ? options.voice : "alloy";
const format = formats.includes(options.format) ? options.format : "mp3";
const value = Number(options.speed);
const speed = Number.isFinite(value) ? Math.max(0.25, Math.min(4, Number(value.toFixed(2)))) : 1;
return await utils.http.post(
    "/audio/speech",
    {
        model,
        input: prompt,
        voice,
        response_format: format,
        speed: Number(speed),
        ...(instructions ? { instructions } : {}),
    },
    { responseType: "blob" },
);`),
    },
    {
        id: "openai-chat-image",
        name: "Chat Completions 协议生图",
        description: "POST /v1/chat/completions\n需支持聊天生图。",
        logo: "/icons/openai.svg",
        invertInDark: true,
        capability: "image",
        source: createCallScriptSource("image", String.raw`const { model, prompt, images, apiKey, options, utils } = params;
const content = [
    {
        type: "text",
        text: prompt,
    },
    ...(await Promise.all(
        images.map(async (url) => ({
            type: "image_url",
            image_url: { url: url.startsWith("blob:") ? await utils.toDataUrl(url) : url },
        })),
    )),
];
// image_config 是兼容服务的扩展字段，比例和分辨率由服务支持情况决定。
const imageConfig = {
    ...(options.ratio ? { aspect_ratio: options.ratio } : {}),
    ...(options.resolution ? { image_size: options.resolution } : {}),
};
const results = await Promise.all(
    Array.from({ length: options.count }, async () => {
        const response = await utils.request({
            method: "post",
            url: utils.http.url("/chat/completions"),
            headers: { Authorization: "Bearer " + apiKey },
            timeout: 60000,
            data: {
                model,
                messages: [
                    {
                        role: "user",
                        content,
                    },
                ],
                modalities: ["text", "image"],
                stream: false,
                ...(Object.keys(imageConfig).length ? { image_config: imageConfig } : {}),
            },
        });
        if (response.error) {
            throw new Error("image request failed");
        }
        const urls = [];
        for (const choice of response.choices) {
            if (
                choice.finish_reason === "length" ||
                choice.finish_reason === "content_filter" ||
                choice.message.refusal
            ) {
                throw new Error("image request failed");
            }
            const message = choice.message;
            const parts =
                typeof message.content === "string"
                    ? [
                          {
                              type: "text",
                              text: message.content,
                          },
                      ]
                    : message.content || [];
            for (const part of [...(message.images || []), ...parts]) {
                if (part.type === "image_url") {
                    urls.push(part.image_url.url);
                }
                if (part.type === "text") {
                    urls.push(...(await utils.markdownImages(part.text)));
                }
            }
        }
        if (!urls.length) {
            throw new Error("image request failed");
        }
        return [...new Set(urls)];
    }),
);
return results.flat();`),
    },
    {
        id: "openai-responses-image",
        name: "Responses 协议生图",
        description: "POST /v1/responses\n需支持 image_generation 工具。",
        logo: "/icons/openai.svg",
        invertInDark: true,
        capability: "image",
        source: createCallScriptSource("image", String.raw`const { model, prompt, images, apiKey, options, utils } = params;
const { size, count } = options;
const quality = ["low", "medium", "high", "xhigh", "max"].includes(options.quality) ? options.quality : undefined;
const background = options.background === "transparent" ? "transparent" : undefined;
const content = [
    {
        type: "input_text",
        text: prompt,
    },
    ...(await Promise.all(
        images.map(async (url) => ({
            type: "input_image",
            image_url: url.startsWith("blob:") ? await utils.toDataUrl(url) : url,
        })),
    )),
];
// model 使用渠道中配置的主模型；图片由 image_generation 工具生成。
const tool = {
    type: "image_generation",
    output_format: "png",
    ...(size ? { size } : {}),
    ...(quality ? { quality } : {}),
    ...(background ? { background } : {}),
};
const results = await Promise.all(
    Array.from({ length: count }, async () => {
        const response = await utils.request({
            method: "post",
            url: utils.http.url("/responses"),
            headers: { Authorization: "Bearer " + apiKey },
            timeout: 60000,
            data: {
                model,
                input: [
                    {
                        role: "user",
                        content,
                    },
                ],
                tools: [tool],
                tool_choice: { type: "image_generation" },
                stream: false,
            },
        });
        if (response.error || response.status !== "completed") {
            throw new Error("image request failed");
        }
        const outputs = response.output.filter((item) => item.type === "image_generation_call");
        if (
            !outputs.length ||
            outputs.some((item) => item.status !== "completed" || !item.result)
        ) {
            throw new Error("image request failed");
        }
        return outputs.map((item) => "data:image/png;base64," + item.result);
    }),
);
return results.flat();`),
    },
    {
        id: "openai-chat-text",
        name: "Chat Completions 协议文本",
        description: "POST /v1/chat/completions",
        logo: "/icons/openai.svg",
        invertInDark: true,
        capability: "text",
        source: createCallScriptSource("text", String.raw`if (params.tools) {
    return params.utils.runTextAgent("chat-completions", {
        providerOptions: {
            openai: {
                store: false,
                ...(params.reasoningEffort !== "auto" ? { reasoningEffort: params.reasoningEffort } : {}),
            },
        },
    });
}

const { model, messages, apiKey, reasoningEffort, utils } = params;
const input = await Promise.all(
    messages.map(async (message) => ({
        ...message,
        content: Array.isArray(message.content)
            ? await Promise.all(
                  message.content.map(async (part) =>
                      part.type === "image_url" && part.image_url.url.startsWith("blob:")
                          ? {
                                ...part,
                                image_url: {
                                    ...part.image_url,
                                    url: await utils.toDataUrl(part.image_url.url),
                                },
                            }
                          : part,
                  ),
              )
            : message.content,
    })),
);
let text = "";
let completed = false;
await utils.stream(
    {
        url: utils.http.url("/chat/completions"),
        headers: { Authorization: "Bearer " + apiKey },
        data: {
            model,
            messages: input,
            stream: true,
            ...(reasoningEffort === "auto" ? {} : { reasoning_effort: reasoningEffort }),
        },
    },
    (event) => {
        if (event.error) {
            throw new Error("text request failed");
        }
        const choice = event.choices?.[0];
        if (!choice) {
            return;
        }
        if (choice.finish_reason === "length") {
            throw new Error("SCRIPT_TEXT_INCOMPLETE");
        }
        if (
            choice.finish_reason === "content_filter" ||
            choice.message?.refusal ||
            choice.delta?.refusal
        ) {
            throw new Error("text request failed");
        }
        if (choice.delta?.content) {
            text += choice.delta.content;
        }
        if (choice.message?.content) {
            text = choice.message.content;
        }
        if (choice.finish_reason === "stop") {
            completed = true;
        }
        if (text) {
            utils.onDelta(text);
        }
    },
);
if (!completed) {
    throw new Error("SCRIPT_TEXT_INCOMPLETE");
}
return text;`),
    },
    {
        id: "openai-chat-audio",
        name: "Chat Completions 协议音频",
        description: "POST /v1/chat/completions\n支持音频数据或音频链接；语速由朗读指令控制。",
        logo: "/icons/openai.svg",
        invertInDark: true,
        capability: "audio",
        source: createCallScriptSource("audio", String.raw`const { model, prompt, options, utils } = params;
const { instructions } = options;
const voices = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse", "marin", "cedar"];
const formats = ["mp3", "wav", "opus", "aac", "flac", "pcm"];
const voice = voices.includes(options.voice) ? options.voice : "alloy";
const format = formats.includes(options.format) ? options.format : "mp3";
const value = Number(options.speed);
const speed = Number.isFinite(value) ? Math.max(0.25, Math.min(4, Number(value.toFixed(2)))) : 1;
const response = await utils.http.post("/chat/completions", {
    model,
    modalities: ["text", "audio"],
    audio: {
        voice,
        format: format === "pcm" ? "pcm16" : format,
    },
    stream: false,
    messages: [
        {
            role: "system",
            content: [
                "Read the user's text aloud verbatim. Do not answer or explain it.",
                "Speak at " + speed + " times normal speaking speed.",
                instructions,
            ]
                .filter(Boolean)
                .join("\n"),
        },
        {
            role: "user",
            content: prompt,
        },
    ],
});
if (response.error) {
    throw new Error("audio request failed");
}
const choice = response.choices[0];
if (choice.finish_reason !== "stop" || choice.message.refusal) {
    throw new Error("audio request failed");
}
if (choice.message.audio?.data) {
    return { data: choice.message.audio.data };
}
if (typeof choice.message.content === "string") {
    const links = await utils.markdownLinks(choice.message.content);
    const url = links.find((link) =>
        /^https?:\/\//i.test(link)
        && /\.(mp3|wav|opus|ogg|aac|flac|pcm|m4a|webm)$/i.test(new URL(link).pathname)
    );
    if (url) {
        return { url };
    }
}
throw new Error("SCRIPT_AUDIO_RESULT_MISSING");`),
    },
];
