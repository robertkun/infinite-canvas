import { Image as ImageIcon, Video } from "lucide-react";
import { toast } from "sonner";
import type { CanvasNodeContext, ResolvedNodeTool } from "@infinite-canvas/plugin-sdk";
import { nodeTools } from "@infinite-canvas/plugin-sdk/builtin";
import { CanvasNodeType } from "@infinite-canvas/shared/canvas/schema/canvas";
import { describePluginError } from "@infinite-canvas/shared/plugins";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { builtinPlugin } from "@workbench/lib/plugins/registry";
import { groupBatchConcurrency, groupBatchPlan, runGroupBatch, type GroupBatchKind } from "./group-batch";

/** 正在跑的组合（`groupId:kind`），防止连点两下发两份付费请求。 */
const running = new Set<string>();
/** 已经点过「停止」的组合：当前这个出完就不再开下一个。 */
const stopRequests = new Set<string>();

const stopAction = (key: string, name: string, kind: GroupBatchKind) => ({
    label: "停止",
    onClick: () => {
        stopRequests.add(key);
        toast.info(
            // 图片是 4 张并发，说「当前这个」会让人以为只停下 1 张
            kind === "image"
                ? `${name}：已经在跑的那几张出完就停，不会再开新的。`
                : `${name}：当前这个出完就停，不会再开下一个。`,
            workbenchMessageOptions.info,
        );
    },
});

const KIND_LABEL: Record<GroupBatchKind, string> = { image: "图片", video: "视频" };
const KIND_VERB: Record<GroupBatchKind, string> = { image: "出图", video: "出视频" };

async function runWithToast(ctx: CanvasNodeContext, kind: GroupBatchKind) {
    const key = `${ctx.node.id}:${kind}`;
    if (running.has(key)) return;
    const snapshot = ctx.getSnapshot();
    const plan = groupBatchPlan(snapshot.nodes, snapshot.connections, ctx.node.id, kind);
    const name = ctx.node.title || "这个组";
    if (!plan.targets.length) {
        const blockedNote = plan.blocked.length ? `，另有 ${plan.blocked.length} 段视频还在等首帧图` : "";
        toast.info(plan.total ? `${name}的${KIND_LABEL[kind]}都生成过了${blockedNote}。` : `${name}里没有${KIND_LABEL[kind]}节点。`, workbenchMessageOptions.info);
        return;
    }
    running.add(key);
    stopRequests.delete(key);
    const parallel = (active: number) => (active > 1 ? `（${active} 张并发）` : "");
    const workers = Math.min(groupBatchConcurrency(kind), plan.targets.length);
    const toastId = toast.loading(`正在给${name}${KIND_VERB[kind]} 0/${plan.targets.length}${parallel(workers)}`, { className: workbenchMessageOptions.info.className, action: stopAction(key, name, kind) });
    try {
        const result = await runGroupBatch(ctx, plan, kind, {
            onProgress: (progress) => {
                toast.loading(`正在给${name}${KIND_VERB[kind]} ${progress.index}/${progress.total}${parallel(progress.active)}：${progress.title}`, { id: toastId, className: workbenchMessageOptions.info.className, action: stopAction(key, name, kind) });
            },
            shouldStop: () => stopRequests.has(key),
        });
        const blockedNote = result.blocked.length ? `；${result.blocked.length} 段视频因首帧没出图而跳过` : "";
        const remaining = result.total - result.done - result.failed.length;
        if (result.stopped) {
            toast.info(`${name}：已停止，做完 ${result.done} 个，还剩 ${remaining} 个。再点按钮会从剩下的接着跑。`, { id: toastId, ...workbenchMessageOptions.info });
        } else if (result.failed.length) {
            // 失败原因必须写出来：只说「失败 3 个」，用户不知道是参考图读不到、
            // 模型没配、还是被限流，根本没法处理。
            const why = result.firstError ? `：${result.firstError}` : "";
            toast.warning(`${name}：${result.done}/${result.total} 成功，失败 ${result.failed.length} 个${blockedNote}${why}。可以单独点开重试。`, { id: toastId, ...workbenchMessageOptions.warning });
        } else {
            toast.success(`${name}的${KIND_LABEL[kind]}全部生成完（${result.done} 个）${blockedNote}。`, { id: toastId, ...workbenchMessageOptions.success });
        }
    } catch (error) {
        if (ctx.scope.signal.aborted) return;
        toast.error(`${KIND_VERB[kind]}中断：${describePluginError(error)}`, { id: toastId, ...workbenchMessageOptions.error });
    } finally {
        running.delete(key);
        stopRequests.delete(key);
    }
}

/**
 * 分组节点的工具栏按钮：一键生成图片 / 一键生成视频。
 *
 * 只对 group 节点出现，且只在这组真的含这类节点时才出现（资产组没有视频节点，
 * 就不会冒出「一键生成视频」）。已经出好的自动跳过，所以重复点不会重花钱。
 */
export function registerCanvasGroupBatchTools() {
    const disposers = (["image", "video"] as const).map((kind) => builtinPlugin.extensions.contribute(nodeTools, {
        id: `builtin:manju-group-batch-${kind}`,
        value: {
            resolve: (ctx: CanvasNodeContext): ResolvedNodeTool | null => {
                if (ctx.node.type !== CanvasNodeType.Group) return null;
                const snapshot = ctx.getSnapshot();
                const plan = groupBatchPlan(snapshot.nodes, snapshot.connections, ctx.node.id, kind);
                if (!plan.total) return null;
                const busy = running.has(`${ctx.node.id}:${kind}`);
                const ready = plan.targets.length;
                // 全部生成过 ≠ 都在等首帧：后者是「还不能跑」，不能写「已全」。
                const allDone = plan.done === plan.total;
                const waiting = kind === "video" && plan.blocked.length ? `（${plan.blocked.length} 个等首帧）` : "";
                return {
                    title: ready
                        ? `一键生成这组里还没${kind === "image" ? "出图" : "出片"}的 ${ready} 个${KIND_LABEL[kind]}节点${waiting}`
                        : allDone
                            ? `这组的${KIND_LABEL[kind]}已经全部生成过`
                            : `还有 ${plan.blocked.length} 个视频节点在等首帧图，先出上游图片再来`,
                    label: busy ? "生成中…" : ready ? `生成${KIND_LABEL[kind]} ${ready}` : allDone ? `${KIND_LABEL[kind]}已全` : `等首帧 ${plan.blocked.length}`,
                    icon: kind === "image" ? <ImageIcon className="size-4" /> : <Video className="size-4" />,
                    disabled: busy || !ready,
                    run: () => runWithToast(ctx, kind),
                };
            },
        },
    }));
    return () => { for (const dispose of disposers) dispose(); };
}
