import { useLayoutEffect, useRef } from "react";

import type { ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { CanvasNodeType } from "@infinite-canvas/shared/canvas/schema/canvas";
import { defaultAssetFolderId } from "@infinite-canvas/shared/sync-records";
import { ensureAssetFolder, registerMediaAsset, useAssetStore } from "@workbench/stores/use-asset-store";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";

type MediaKey = { kind: "image" | "video" | "audio"; storageKey?: string; url?: string };

/** 这个节点带了哪些媒体文件（一张图一个成功槽位算一个）。 */
function nodeMediaKeys(node: ReadonlyCanvasNode): MediaKey[] {
    if (node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video && node.type !== CanvasNodeType.Audio) return [];
    const metadata = node.metadata;
    if (!metadata) return [];
    const kind = node.type === CanvasNodeType.Image ? "image" as const : node.type === CanvasNodeType.Video ? "video" as const : "audio" as const;
    const keys: MediaKey[] = [{ kind, storageKey: metadata.storageKey, url: metadata.content }];
    if (kind === "image") {
        for (const image of metadata.images ?? []) if (image.status === "success") keys.push({ kind, storageKey: image.storageKey, url: image.content });
    }
    return keys.filter((key) => key.storageKey || key.url);
}

/** 画布节点上的媒体文件进入资产库，删除画布或生成记录后资产仍保留。 */
export async function registerCanvasNodeAsset(node: ReadonlyCanvasNode, source = "画布", folderId?: string) {
    if (node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video && node.type !== CanvasNodeType.Audio) return;
    const metadata = node.metadata;
    if (!metadata?.storageKey && !metadata?.content) return;
    const kind = node.type === CanvasNodeType.Image ? "image" as const : node.type === CanvasNodeType.Video ? "video" as const : "audio" as const;
    const fallbackMime = kind === "image" ? "image/png" : kind === "video" ? "video/mp4" : "audio/mpeg";
    const title = node.title?.trim() || (kind === "image" ? "画布图片" : kind === "video" ? "画布视频" : "画布音频");
    const register = (image?: { storageKey?: string; content?: string; naturalWidth?: number; naturalHeight?: number; bytes?: number; mimeType?: string }) => registerMediaAsset({
        kind,
        storageKey: image ? image.storageKey : metadata.storageKey,
        url: image ? image.content : metadata.content,
        width: image?.naturalWidth ?? metadata.naturalWidth ?? (kind === "audio" ? 0 : node.width),
        height: image?.naturalHeight ?? metadata.naturalHeight ?? (kind === "audio" ? 0 : node.height),
        bytes: image?.bytes ?? metadata.bytes ?? 0,
        mimeType: image?.mimeType || metadata.mimeType || fallbackMime,
        title,
        source,
        ...(folderId && { folderId }),
        metadata: { source: "canvas", nodeId: node.id, ...(metadata.prompt && { prompt: metadata.prompt }) },
    }).catch((error) => console.error("[assets] register canvas media", error));
    await Promise.all([register(), ...(kind === "image" ? (metadata.images ?? []).filter((image) => image.status === "success") : []).map((image) => register(image))]);
}

/** 只登记本次命令新增或替换的媒体节点。 */
export function registerChangedCanvasAssets(before: readonly ReadonlyCanvasNode[], after: readonly ReadonlyCanvasNode[], source = "上传") {
    const known = new Map(before.map((node) => [node.id, node]));
    for (const node of after) if (known.get(node.id) !== node) void registerCanvasNodeAsset(node, source);
}

/** 节点带了哪些媒体（storageKey 串），用来判断「这个节点上的媒体换了没有」。 */
function mediaSignature(node: ReadonlyCanvasNode) {
    return nodeMediaKeys(node).map((key) => key.storageKey || key.url).join("|");
}

/**
 * 把「已经入过库、但还躺在默认素材里」的记录挪到指定文件夹。
 * 用户自己归过档的（已经放进了别的文件夹）一律不动——那是他的整理结果。
 */
function fileIntoFolder(node: ReadonlyCanvasNode, folderId: string) {
    const state = useAssetStore.getState();
    for (const { kind, storageKey, url } of nodeMediaKeys(node)) {
        const asset = state.assets.find((item) => {
            if (storageKey) return item.kind !== "text" && item.kind === kind && item.data.storageKey === storageKey;
            // 没有 storageKey 的（外部地址 / dataURL）按地址认，分支要写死才能让类型收窄
            if (kind === "image") return item.kind === "image" && item.data.dataUrl === url;
            if (kind === "video") return item.kind === "video" && item.data.url === url;
            return item.kind === "audio" && item.data.url === url;
        });
        if (!asset || asset.folderId === folderId) continue;
        if ((asset.folderId ?? defaultAssetFolderId) !== defaultAssetFolderId) continue;
        state.updateAsset(asset.id, { folderId });
    }
}

/**
 * 把资产库里还躺在「默认素材」的画布资产，按它所属的画布项目名归类。
 *
 * 为什么放在这里而不是画布页：画布 store 在启动时就把**所有**项目的文档（含节点）读进内存了，
 * 所以资产页也能拿到完整的 storageKey → 项目名 对照表，不用为这件事再开一个接口。
 * 只动还在默认文件夹里的记录——用户自己归过档的一律不碰。
 */
export async function fileCanvasAssetsIntoProjects(projects: readonly { title?: string; nodes?: readonly unknown[] }[]) {
    const store = useAssetStore.getState();
    if (!store.hydrated || !projects.length) return 0;
    const projectOf = new Map<string, string>();
    for (const project of projects) {
        const name = (project.title || "").trim();
        if (!name) continue;
        for (const node of project.nodes ?? []) {
            for (const key of nodeMediaKeys(node as ReadonlyCanvasNode)) {
                const id = key.storageKey || key.url;
                if (id && !projectOf.has(id)) projectOf.set(id, name);
            }
        }
    }
    if (!projectOf.size) return 0;
    let moved = 0;
    for (const asset of store.assets) {
        if (asset.kind === "text") continue;
        if ((asset.folderId ?? defaultAssetFolderId) !== defaultAssetFolderId) continue;
        const id = asset.data.storageKey || (asset.kind === "image" ? asset.data.dataUrl : asset.data.url);
        const name = id ? projectOf.get(id) : undefined;
        if (!name) continue;
        const folderId = await ensureAssetFolder(name);
        if (!folderId) return moved;
        useAssetStore.getState().updateAsset(asset.id, { folderId });
        moved += 1;
    }
    return moved;
}

/**
 * 画布上出现新媒体的节点自动进资产库，并按项目名归到自己的文件夹。
 *
 * 为什么不能只靠各处手动调 registerCanvasNodeAsset：那是「谁生成谁登记」，只有内置生成那条路会调。
 * 插件（漫剧片段、宫格拼图、导演台、宫格切图）是直接往画布文档里写节点的，压根没人调它——
 * 结果就是「生成的视频在资产里看不到」，而且只漏掉插件产的那批，看着像随机丢。
 * 画布文档才是唯一事实来源，所以改成盯 document.committed：任何来源新增/替换的媒体都补登一次。
 * 挂载时先整体扫一遍，老项目里已经缺的也会被补回来（storageKey 去重，不会重复入库）。
 *
 * 文件夹同理：以前全部堆在「默认素材」，一屏看下去只能靠标题猜是哪个项目的。
 * 这里按画布项目名建一个文件夹（同名复用），打开项目时把它的旧记录也顺手归档。
 */
export function useCanvasAssetRegistration(session: CanvasSession, projectTitle?: string) {
    const seen = useRef(new Map<string, string>());
    useLayoutEffect(() => {
        seen.current = new Map();
        let cancelled = false;
        const folderName = (projectTitle || "").trim();
        const scan = () => {
            const pending = session.getSnapshot().nodes.filter((node) => {
                const signature = mediaSignature(node);
                return Boolean(signature) && seen.current.get(node.id) !== signature;
            });
            if (!pending.length) return;
            for (const node of pending) seen.current.set(node.id, mediaSignature(node));
            void (async () => {
                const folderId = folderName ? await ensureAssetFolder(folderName) : undefined;
                if (cancelled || session.signal.aborted) return;
                for (const node of pending) {
                    await registerCanvasNodeAsset(node, "画布", folderId);
                    if (folderId) fileIntoFolder(node, folderId);
                }
            })();
        };
        scan();
        return session.on("document.committed", scan);
    }, [session, projectTitle]);
}
