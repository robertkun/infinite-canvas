import assert from "node:assert/strict";
import { test } from "node:test";
import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { groupBatchConcurrency, runGroupBatch, type GroupBatchKind, type GroupBatchPlan } from "../src/lib/canvas/group-batch";

/** 造一份「全都是待生成」的计划。 */
const planOf = (count: number): GroupBatchPlan => ({
    total: count,
    done: 0,
    blocked: [],
    targets: Array.from({ length: count }, (_, index) => ({ id: `n${index}`, title: `镜${index}`, prompt: "p" })),
});

/**
 * 假 ctx：只实现 `runGroupBatch` 真正用到的两样东西（scope.signal 与 commands.execute）。
 * execute 里记并发峰值——这是「4 并发」唯一能证明的地方。
 */
function fakeCtx(options: { delay?: number; fail?: ReadonlySet<string>; signal?: AbortSignal } = {}) {
    const state = { inFlight: 0, peak: 0, started: [] as string[], finished: [] as string[] };
    const ctx = {
        scope: { signal: options.signal ?? new AbortController().signal },
        commands: {
            execute: async (_command: unknown, input: { nodeId: string }) => {
                state.inFlight += 1;
                state.peak = Math.max(state.peak, state.inFlight);
                state.started.push(input.nodeId);
                await new Promise((resolve) => setTimeout(resolve, options.delay ?? 5));
                state.inFlight -= 1;
                if (options.fail?.has(input.nodeId)) throw new Error(`boom:${input.nodeId}`);
                state.finished.push(input.nodeId);
                return {};
            },
        },
    } as unknown as CanvasNodeContext;
    return { ctx, state };
}

test("图片分组默认 4 张并发，不串行也不一次全发", async () => {
    const { ctx, state } = fakeCtx({ delay: 20 });
    const result = await runGroupBatch(ctx, planOf(10), "image");
    assert.equal(groupBatchConcurrency("image"), 4);
    assert.equal(state.peak, 4, "同时在跑的应该正好 4 张");
    assert.equal(result.done, 10);
    assert.deepEqual(result.failed, []);
    assert.equal(result.stopped, false);
});

test("视频分组仍然串行（一次一条）", async () => {
    const { ctx, state } = fakeCtx({ delay: 5 });
    const result = await runGroupBatch(ctx, planOf(5), "video");
    assert.equal(groupBatchConcurrency("video"), 1);
    assert.equal(state.peak, 1);
    assert.equal(result.done, 5);
});

test("总数少于并发数时不会多开", async () => {
    const { ctx, state } = fakeCtx({ delay: 5 });
    const result = await runGroupBatch(ctx, planOf(2), "image");
    assert.equal(state.peak, 2);
    assert.equal(result.done, 2);
});

test("停止：不再开新的，但在跑的那几张会跑完", async () => {
    const { ctx, state } = fakeCtx({ delay: 20 });
    let stop = false;
    const progress: number[] = [];
    const result = await runGroupBatch(ctx, planOf(10), "image", {
        shouldStop: () => stop,
        onProgress: (item) => {
            progress.push(item.index);
            // 出完 4 张就点停止
            if (item.index >= 4) stop = true;
        },
    });
    assert.equal(result.stopped, true);
    assert.ok(result.done >= 4, `至少跑完触发的 4 张，实际 ${result.done}`);
    assert.ok(result.done < 10, `不该把 10 张全跑完，实际 ${result.done}`);
    assert.equal(state.started.length, result.done, "停了之后不能再开新的");
});

test("单张失败不拖垮整批，失败名单单独汇总", async () => {
    const { ctx } = fakeCtx({ delay: 5, fail: new Set(["n3"]) });
    const result = await runGroupBatch(ctx, planOf(6), "image");
    assert.equal(result.done, 5);
    assert.deepEqual(result.failed, ["镜3"]);
    assert.equal(result.stopped, false);
});

test("abort 信号会立刻结束整批，不再领新任务", async () => {
    const controller = new AbortController();
    const { ctx, state } = fakeCtx({ delay: 15, signal: controller.signal });
    const running = runGroupBatch(ctx, planOf(10), "image");
    setTimeout(() => controller.abort(new DOMException("task-stop", "AbortError")), 20);
    await assert.rejects(running);
    assert.ok(state.started.length < 10, `abort 后不该再开新任务，实际开了 ${state.started.length}`);
});
