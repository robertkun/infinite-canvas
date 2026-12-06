import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { nodeGenerate } from "@infinite-canvas/plugin-sdk/builtin";
import { describePluginError } from "@infinite-canvas/shared/plugins";

export type GroupBatchKind = "image" | "video";

/** 只读取用得到的字段，这样画布快照的深只读类型也能直接传进来。 */
type GroupNodeLike = {
    readonly id: string;
    readonly type: string;
    readonly title?: string | null;
    readonly metadata?: {
        readonly prompt?: string | null;
        readonly status?: string | null;
        readonly content?: string | null;
        readonly storageKey?: string | null;
        readonly primaryImageId?: string | null;
        readonly groupId?: string | null;
        readonly images?: readonly { readonly status?: string | null; readonly content?: string | null; readonly storageKey?: string | null }[] | null;
    } | null;
};

type ConnectionLike = { readonly fromNodeId: string; readonly toNodeId: string };

export type GroupBatchPlan = {
    /** 组里这类节点的总数（含已经出好的）。 */
    total: number;
    /** 已经出好、这次要跳过的数量。 */
    done: number;
    targets: readonly { id: string; title: string; prompt: string }[];
    /** 因为首帧还没出图而跳过的视频节点标题。 */
    blocked: readonly string[];
};

function hasResult(node: GroupNodeLike) {
    if (node.metadata?.status === "success" && (node.metadata?.content || node.metadata?.storageKey)) return true;
    return (node.metadata?.images ?? []).some((image) => image.status === "success" && (image.content || image.storageKey));
}

/**
 * 算出一个分组这次要跑哪些节点。
 *
 * 视频必须等首帧图出来：画布的 `frames` 模式是把上游图片节点按顺序塞进
 * first_frame / last_frame，上游还没出图就等于没有首帧，照样会花钱生成一段
 * 跟前面镜头对不上的片子。所以首帧没就绪的视频节点直接跳过并单独报出来。
 */
export function groupBatchPlan(
    nodes: readonly GroupNodeLike[],
    connections: readonly ConnectionLike[],
    groupId: string,
    kind: GroupBatchKind,
): GroupBatchPlan {
    const members = nodes.filter((node) => node.type === kind && node.metadata?.groupId === groupId);
    const pending = members.filter((node) => !hasResult(node));
    const done = members.length - pending.length;
    if (kind === "image") {
        return {
            total: members.length,
            done,
            targets: pending.map((node) => ({ id: node.id, title: node.title || node.id, prompt: node.metadata?.prompt ?? "" })),
            blocked: [],
        };
    }
    const blocked: string[] = [];
    const targets: { id: string; title: string; prompt: string }[] = [];
    for (const node of pending) {
        const upstream = connections
            .filter((edge) => edge.toNodeId === node.id)
            .map((edge) => nodes.find((candidate) => candidate.id === edge.fromNodeId))
            .filter((candidate): candidate is GroupNodeLike => Boolean(candidate));
        if (!upstream.some((candidate) => candidate.type === "image" && hasResult(candidate))) {
            blocked.push(node.title || node.id);
            continue;
        }
        targets.push({ id: node.id, title: node.title || node.id, prompt: node.metadata?.prompt ?? "" });
    }
    return { total: members.length, done, targets, blocked };
}

export type GroupBatchProgress = {
    /** 已经出完的个数（成功 + 失败），不是「正在跑第几个」。 */
    index: number;
    total: number;
    title: string;
    /** 此刻还在跑的个数，用来在提示里说明并发。 */
    active: number;
};

/** 分组批量出图的并发数：4 张一起跑。 */
export const GROUP_IMAGE_CONCURRENCY = 4;
/** 视频逐条串行：一条本身就是一次长时间提交，并发没收益还容易撞上限。 */
export const GROUP_VIDEO_CONCURRENCY = 1;

export const groupBatchConcurrency = (kind: GroupBatchKind) =>
    kind === "image" ? GROUP_IMAGE_CONCURRENCY : GROUP_VIDEO_CONCURRENCY;

/**
 * 跑完一个分组里这类节点中还没生成的那些。
 *
 * 图片 4 张并发：一张要等十几秒到一分钟，串行跑十张就是一炷香。
 * 并发是安全的——`nodeGenerate` 的请求状态按**节点 id** 记账（`generationRequestsRef`
 * 是 Map，taskId 是 crypto.randomUUID()），本来就能同时跑多个节点，自己手点也一样。
 *
 * 视频仍然串行：一条就是一次长时间提交，并发没有收益。
 *
 * 停止的语义是「不再开新的」：正在跑的那几张等它出完再收手，
 * 半路掐断会留下一个状态不明、可能已经计费的节点。
 */
export async function runGroupBatch(
    ctx: CanvasNodeContext,
    plan: GroupBatchPlan,
    kind: GroupBatchKind,
    options: {
        onProgress?: (progress: GroupBatchProgress) => void;
        shouldStop?: () => boolean;
        /** 覆盖默认并发数，主要给测试用。 */
        concurrency?: number;
    } = {},
) {
    const total = plan.targets.length;
    const failed: string[] = [];
    // 失败原因也要带回来：只报「失败 3 个」而不说为什么，用户只能干瞪眼。
    let firstError = "";
    let done = 0;
    let active = 0;
    let stopped = false;
    let aborted = false;
    let cursor = 0;
    if (!total) return { done: 0, failed, total, blocked: plan.blocked, stopped: false };
    const workers = Math.min(Math.max(1, options.concurrency ?? groupBatchConcurrency(kind)), total);

    const worker = async () => {
        // 一个 worker 一旦拿到 abort，其余 worker 也立刻收手，不再领新任务
        while (!aborted) {
            ctx.scope.signal.throwIfAborted();
            if (options.shouldStop?.()) {
                stopped = true;
                return;
            }
            const target = plan.targets[cursor];
            if (!target) return;
            cursor += 1;
            active += 1;
            try {
                await ctx.commands.execute(nodeGenerate, { nodeId: target.id, mode: kind, prompt: target.prompt }, { scope: ctx.scope });
                done += 1;
            } catch (error) {
                if (ctx.scope.signal.aborted) {
                    aborted = true;
                    throw error;
                }
                console.error("[canvas] group batch failed", target.title, error);
                failed.push(target.title);
                if (!firstError) firstError = describePluginError(error);
            } finally {
                active -= 1;
            }
            options.onProgress?.({ index: done + failed.length, total, title: target.title, active });
        }
    };

    await Promise.all(Array.from({ length: workers }, () => worker()));
    return { done, failed, firstError, total, blocked: plan.blocked, stopped };
}
