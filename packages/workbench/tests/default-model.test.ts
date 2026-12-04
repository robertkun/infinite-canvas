import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryStorage } from "./helpers/storage";
import { initializeStorage } from "../src/services/storage/runtime";
import { initializeChannels } from "../src/services/channels/runtime";

// 默认模型不该由渠道里的排列顺序决定：视频固定优先 mu-video。
// 渠道适配器用内存实现，只验证「还没选过时挑哪个」的逻辑。
//
// 注意：store 模块在导入时就会去读存储，所以必须先 initialize 再动态 import，
// 静态 import 会被提升到 initialize 之前（storage.state 还是 undefined）。

let saved: unknown[] = [];
let loaded: Promise<typeof import("../src/stores/use-config-store")> | null = null;

function store() {
    if (!loaded) {
        initializeStorage(createMemoryStorage());
        initializeChannels({
            async load() {
                return saved as never;
            },
            async save(value) {
                saved = value;
                return value;
            },
            async listModels() {
                return [];
            },
        });
        loaded = import("../src/stores/use-config-store");
    }
    return loaded;
}

function model(name: string, capability: "video" | "image" | "text") {
    return { name, capability, scriptId: capability === "video" ? "mu-video" : "openai-text" };
}

async function apply(videoModels: string[], videoModel: string) {
    const { modelOptionName, updateChannels, useConfigStore } = await store();
    const channel = [{
        id: "c1",
        name: "皮皮虾AI",
        baseUrl: "https://provider.example",
        groups: [{
            id: "g1",
            name: "默认密钥",
            apiKey: "sk-test",
            hasApiKey: true,
            models: [...videoModels.map((name) => model(name, "video")), model("gt-image-2", "image"), model("gemini-3-flash", "text")],
        }],
    }];
    useConfigStore.setState((state) => ({ config: { ...state.config, videoModel } }));
    await updateChannels(channel as never);
    return modelOptionName(useConfigStore.getState().config.videoModel);
}

test("还没选过时，视频默认 mu-video 而不是排在第一个的模型", async () => {
    assert.equal(await apply(["wan-3-0", "mu-video", "seedance-2-5"], ""), "mu-video");
});

test("渠道里没有 mu-video 时退回第一个可用视频模型", async () => {
    assert.equal(await apply(["wan-3-0", "seedance-2-5"], ""), "wan-3-0");
});

test("用户显式选过的视频模型不被默认值覆盖", async () => {
    assert.equal(await apply(["wan-3-0", "mu-video"], "g1::wan-3-0"), "wan-3-0");
});

test("选中的模型已从渠道删掉时保留原值，交给就绪检查报错", async () => {
    assert.equal(await apply(["wan-3-0", "mu-video"], "g1::seedance-2-5"), "seedance-2-5");
});

// 视频节点上存着裸模型名（manju 早期写 "mu-video"）时，选择器不能装作没选。
// 现象：节点明明有模型、渠道里也有，面板却一直显示「请先选择模型」。
test("存着裸模型名时能对上唯一的分组选项", async () => {
    const { matchModelOption } = await store();
    const options = ["pipixia-main::mu-video", "pipixia-main::wan-3-0"];
    assert.equal(matchModelOption("mu-video", options), "pipixia-main::mu-video");
    // 已经是编码形式：原样返回
    assert.equal(matchModelOption("pipixia-main::mu-video", options), "pipixia-main::mu-video");
    // 两个分组都有同名模型：无法确定，不能瞎猜
    assert.equal(matchModelOption("mu-video", ["g1::mu-video", "g2::mu-video"]), "");
    // 渠道里根本没有：保持「请先选择模型」
    assert.equal(matchModelOption("seedance-9", options), "");
    assert.equal(matchModelOption("", options), "");
});
