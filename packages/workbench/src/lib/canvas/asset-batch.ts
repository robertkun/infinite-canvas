import { nodeGenerate } from "@infinite-canvas/plugin-sdk/builtin";
import { getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { executeCommand } from "@workbench/lib/plugins/commands";
import { workspaceBinding } from "@workbench/lib/plugins/registry";
import type { CanvasSession } from "./canvas-session";

/**
 * 漫剧流水线生成的资产节点标题前缀，与 scripts/tc_manju.py 的 `_asset_nodes` 一一对应。
 * 角色卡 / 场景资产 / 道具都是 image 节点，先出图，再当分镜图的参考图。
 */
export const ASSET_TITLE_PREFIXES = ["角色卡 ·", "场景资产 ·", "道具 ·"] as const;

/** 只读取用得到的字段，这样画布快照的深只读类型和可变节点都能直接传进来。 */
export type AssetNodeLike = {
    readonly id: string;
    readonly type: string;
    readonly title?: string | null;
    readonly metadata?: {
        readonly prompt?: string | null;
        readonly primaryImageId?: string | null;
        readonly images?: readonly { readonly status?: string | null; readonly content?: string | null; readonly storageKey?: string | null }[] | null;
    } | null;
};

export type AssetBatchProgress = { index: number; total: number; title: string; phase: "start" | "done" | "failed" };

function hasImage(node: AssetNodeLike) {
    if ((node.metadata?.images ?? []).some((image) => image.status === "success" && (image.content || image.storageKey))) return true;
    return Boolean(node.metadata?.primaryImageId);
}

/** 资产节点：标题前缀命中且带 prompt。生成时用的就是节点 metadata.prompt。 */
export function isAssetImageNode(node: AssetNodeLike) {
    if (node.type !== "image") return false;
    if (!ASSET_TITLE_PREFIXES.some((prefix) => (node.title ?? "").startsWith(prefix))) return false;
    return Boolean((node.metadata?.prompt ?? "").trim());
}

/** 还要出图的资产节点，按 角色 → 道具 → 场景 排序（人物定妆先出来）。 */
export function pendingAssetNodes(nodes: readonly AssetNodeLike[]) {
    const order = (node: AssetNodeLike) => ASSET_TITLE_PREFIXES.findIndex((prefix) => (node.title ?? "").startsWith(prefix));
    return nodes
        .filter(isAssetImageNode)
        .filter((node) => !hasImage(node))
        .sort((first, second) => order(first) - order(second));
}

/**
 * 串行跑完所有还没出图的资产节点。
 *
 * 必须串行：`nodeGenerate` 会等到这一张出完才 resolve，串起来跑才不会一次性把
 * 十几个付费请求全发出去；单张失败不拖垮整批，最后汇总告诉用户哪几张没成。
 */
export async function runAssetImageBatch(
    session: CanvasSession,
    hooks: { onProgress?: (progress: AssetBatchProgress) => void; shouldStop?: () => boolean } = {},
) {
    const targets = pendingAssetNodes(session.getSnapshot().nodes);
    if (!targets.length) return { total: 0, done: 0, failed: [] as string[], stopped: false };
    const options = {
        session,
        scope: Object.freeze({ ...workspaceBinding, kind: "project" as const, projectId: session.projectId, signal: session.signal }),
        source: { kind: "ui" as const },
    };
    const failed: string[] = [];
    let done = 0;
    let stopped = false;
    for (const [index, node] of targets.entries()) {
        const title = node.title || node.id;
        session.signal.throwIfAborted();
        // 只中断「下一个」：正在出的这张等它出完再收手。
        if (hooks.shouldStop?.()) {
            stopped = true;
            break;
        }
        hooks.onProgress?.({ index: index + 1, total: targets.length, title, phase: "start" });
        try {
            await executeCommand(nodeGenerate, { nodeId: node.id, mode: "image", prompt: node.metadata?.prompt ?? "" }, options);
            done += 1;
            hooks.onProgress?.({ index: index + 1, total: targets.length, title, phase: "done" });
        } catch (error) {
            if (session.signal.aborted) throw error;
            console.error("[canvas] asset batch failed", title, error, getPluginErrorMessage(error));
            failed.push(title);
            hooks.onProgress?.({ index: index + 1, total: targets.length, title, phase: "failed" });
        }
    }
    return { total: targets.length, done, failed, stopped };
}
