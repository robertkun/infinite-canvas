import { Images } from "lucide-react";
import { toast } from "sonner";
import { menus } from "@infinite-canvas/plugin-sdk/builtin";
import { getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { builtinPlugin } from "@workbench/lib/plugins/registry";
import { pendingAssetNodes, runAssetImageBatch } from "./asset-batch";
import type { CanvasSession } from "./canvas-session";

/** 正在跑的画布 id，防止连点两下发两份付费请求。 */
let runningProjectId: string | null = null;
/** 已经点过「停止」的画布：当前这张出完就不再开下一张。 */
let stopRequested = false;

const stopAction = {
    label: "停止",
    onClick: () => {
        stopRequested = true;
        toast.info("当前这张出完就停，不会再开下一张。", workbenchMessageOptions.info);
    },
};

async function runBatch(session: CanvasSession) {
    if (runningProjectId) return;
    const total = pendingAssetNodes(session.getSnapshot().nodes).length;
    if (!total) {
        toast.info("资产图都出好了，没有要补的。", workbenchMessageOptions.info);
        return;
    }
    runningProjectId = session.projectId;
    stopRequested = false;
    const toastId = toast.loading(`正在出资产图 1/${total}`, { className: workbenchMessageOptions.info.className, action: stopAction });
    try {
        const result = await runAssetImageBatch(session, {
            onProgress: (progress) => {
                toast.loading(
                    progress.phase === "start" ? `正在出资产图 ${progress.index}/${progress.total}：${progress.title}` : `已处理 ${progress.index}/${progress.total}：${progress.title}`,
                    { id: toastId, className: workbenchMessageOptions.info.className, action: stopAction },
                );
            },
            shouldStop: () => stopRequested,
        });
        const remaining = result.total - result.done - result.failed.length;
        if (result.stopped) {
            toast.info(`已停止：做完 ${result.done} 张，还剩 ${remaining} 张。再点按钮会从剩下的接着跑。`, { id: toastId, ...workbenchMessageOptions.info });
        } else if (result.failed.length) {
            toast.warning(`资产图 ${result.done}/${result.total} 成功；失败：${result.failed.join("、")}。可以单独点开重试。`, { id: toastId, ...workbenchMessageOptions.warning });
        } else {
            toast.success(`资产图全部出完（${result.done} 张）。接着就可以出分镜图了。`, { id: toastId, ...workbenchMessageOptions.success });
        }
    } catch (error) {
        if (session.signal.aborted) return;
        toast.error(`批量出图中断：${getPluginErrorMessage(error)}`, { id: toastId, ...workbenchMessageOptions.error });
    } finally {
        runningProjectId = null;
        stopRequested = false;
    }
}

/**
 * 底栏「出资产图」按钮：把画布上还没出图的角色卡 / 道具 / 场景资产串行跑一遍。
 * 资产先出图，后面的分镜图才能拿它们当参考图，人物与场景才一致。
 */
export function registerCanvasAssetBatchMenu(session: CanvasSession) {
    return builtinPlugin.extensions.contribute(menus, {
        id: "builtin:manju-asset-batch",
        value: {
            id: "builtin:manju-asset-batch",
            locations: ["canvas.toolbar"],
            transform: ({ canvas, target, items }) => {
                if (target.location !== "canvas.toolbar") return items;
                if (session.signal.aborted || canvas.projectId !== session.projectId) return items;
                const pending = pendingAssetNodes(canvas.getNodes());
                const busy = runningProjectId === session.projectId;
                return [...items, {
                    id: "builtin:manju-asset-batch-run",
                    type: "action",
                    icon: <Images className="size-4" />,
                    title: busy ? "出图中…" : pending.length ? `出资产图 ${pending.length}` : "出资产图",
                    tooltip: pending.length ? `串行生成这 ${pending.length} 张资产图（角色卡 / 道具 / 场景资产）` : "没有待生成的资产图",
                    disabled: busy || !pending.length,
                    run: () => runBatch(session),
                }];
            },
        },
    });
}

/** 供 `?run=assets` 自动开跑：画布从漫剧页带参数打开时直接进批量出图。 */
export function startAssetBatch(session: CanvasSession) {
    return runBatch(session);
}
