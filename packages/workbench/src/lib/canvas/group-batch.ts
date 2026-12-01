import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { nodeGenerate } from "@infinite-canvas/plugin-sdk/builtin";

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

export type GroupBatchProgress = { index: number; total: number; title: string };

/**
 * 串行跑完一个分组里这类节点中还没生成的那些。
 * 串行是因为 nodeGenerate 会等到这一张/这一段真正完成才 resolve，
 * 一次发十几个请求既不礼貌也容易撞模型并发上限。
 */
export async function runGroupBatch(
    ctx: CanvasNodeContext,
    plan: GroupBatchPlan,
    kind: GroupBatchKind,
    options: { onProgress?: (progress: GroupBatchProgress) => void; shouldStop?: () => boolean } = {},
) {
    const failed: string[] = [];
    let done = 0;
    let stopped = false;
    for (const [index, target] of plan.targets.entries()) {
        ctx.scope.signal.throwIfAborted();
        // 只中断「下一个」：正在跑的这一张/这一段等它出完再收手，
        // 半路掐断会留下一个状态不明、可能已经计费的节点。
        if (options.shouldStop?.()) {
            stopped = true;
            break;
        }
        options.onProgress?.({ index: index + 1, total: plan.targets.length, title: target.title });
        try {
            await ctx.commands.execute(nodeGenerate, { nodeId: target.id, mode: kind, prompt: target.prompt }, { scope: ctx.scope });
            done += 1;
        } catch (error) {
            if (ctx.scope.signal.aborted) throw error;
            console.error("[canvas] group batch failed", target.title, error);
            failed.push(target.title);
        }
    }
    return { done, failed, total: plan.targets.length, blocked: plan.blocked, stopped };
}
