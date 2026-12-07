import { useLayoutEffect } from "react";
import { nanoid } from "nanoid";
import { toast } from "sonner";
import type { CommandContext } from "@infinite-canvas/plugin-sdk";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { describePluginError, PluginError } from "@infinite-canvas/shared/plugins";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { commitHostTransaction } from "@workbench/lib/canvas/host-transaction";
import { bindHostActions, hostActions } from "@workbench/lib/canvas/host-actions";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import type { CanvasSession } from "./canvas-session";

/** 台词节点落在原节点右侧，和「切分音频」「截取视频帧」同一套位置规则。 */
const GAP_X = 96;
const TEXT_WIDTH = 420;
const TEXT_HEIGHT = 260;

/**
 * 控制台地址。
 *
 * 台词提取必须在控制台做：ASR 的 Key 在 `scripts/audionotes.env`，画布这层
 * 一个密钥都没有，浏览器直连不了供应商。所以这里是**唯一**一条画布调控制台的线。
 * 留 localStorage 覆盖是为了端口冲突时不用改代码。
 */
const CONSOLE_ORIGIN_KEY = "infinite-canvas.consoleOrigin";
const DEFAULT_CONSOLE_ORIGIN = "http://127.0.0.1:2022";

function consoleOrigin(): string {
    try {
        const raw = window.localStorage.getItem(CONSOLE_ORIGIN_KEY);
        if (raw && /^https?:\/\//.test(raw)) return raw.replace(/\/+$/, "");
    } catch {
        // 隐私模式读不到 localStorage 就用默认值，不该因为这个功能不可用
    }
    return DEFAULT_CONSOLE_ORIGIN;
}

type TimedLine = { start: number; end: number; text: string };
type TimedResult = { ok: boolean; lrc?: string; text?: string; lines?: TimedLine[]; count?: number; message?: string; error?: string };

async function requestLyrics(storageKey: string, signal: AbortSignal): Promise<TimedResult> {
    const response = await fetch(`${consoleOrigin()}/console/api/transcript/timed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storage_key: storageKey }),
        signal,
    });
    // 状态码必须查：控制台出错时也可能回一段 HTML（SPA 兜底），直接 .json() 会炸在解析上
    const text = await response.text();
    let payload: TimedResult | null = null;
    try {
        payload = JSON.parse(text) as TimedResult;
    } catch {
        payload = null;
    }
    if (!payload) {
        throw new PluginError("PLUGIN_OPERATION_FAILED", {
            cause: new Error(`控制台返回了无法解析的内容（HTTP ${response.status}）：${text.slice(0, 160)}`),
        });
    }
    if (!response.ok || !payload.ok) {
        throw new PluginError("PLUGIN_OPERATION_FAILED", {
            cause: new Error(payload.error || `台词提取失败（HTTP ${response.status}）`),
        });
    }
    return payload;
}

/** 只要逐句时间（给「按句子切音频」用）：同一份接口，不建节点。 */
export async function requestTimedLines(storageKey: string, signal: AbortSignal) {
    if (!storageKey) throw new PluginError("PLUGIN_OPERATION_FAILED", { cause: new Error("这个节点还没有可读取的音频文件") });
    const result = await requestLyrics(storageKey, signal);
    const lines = result.lines ?? [];
    if (!lines.length) {
        throw new PluginError("PLUGIN_OPERATION_FAILED", { cause: new Error("没识别出台词（这段可能只有音乐，或者环境太吵）") });
    }
    return lines;
}

/**
 * 「提取台词」：把一段音频/视频转成带时间的台词，落成一个文本节点。
 *
 * 两个刻意的决定：
 * 1. **产物是文本节点，不是字幕文件**。画布上能看、能改、能被别的节点 @ 引用；
 *    真要 LRC 文件，控制台已经顺手存了 `<文件名>.lyrics.lrc`。
 * 2. **按句存时间，不存逐字**。用户要的是歌词那种整句时间；逐字时间只服务
 *    卡拉OK式字幕，收着不用。
 */
export function registerLyricsCommand(session: CanvasSession) {
    return bindHostActions(session, {
        nodeExtractLyrics: async (input, context: CommandContext) => {
            context.signal.throwIfAborted();
            if (session.signal.aborted || context.canvas?.projectId !== session.projectId) throw new PluginError("PLUGIN_PROJECT_CHANGED");
            const canvas = context.canvas!;
            const node = canvas.getNodes().find((item) => item.id === input.nodeId);
            if (!node) throw new PluginError("PLUGIN_NOT_FOUND");
            const resource = readNodeResource(node, "execute", context.scope);
            // 控制台靠 storageKey 反查磁盘文件（画布媒体是内容 sha256 命名，没有路径）
            if (!resource || !resource.storageKey) {
                throw new PluginError("PLUGIN_OPERATION_FAILED", {
                    cause: new Error("这个节点还没有可读取的音频文件"),
                });
            }

            const signal = AbortSignal.any([context.signal, session.signal, resource.signal]);
            const result = await requestLyrics(resource.storageKey, signal);
            signal.throwIfAborted();

            // 用户要的是能读能改的台词，不是字幕：一句一行，不带 `[00:00.20]` 时间码。
            const content = (result.text ?? "").trim();
            if (!content) {
                throw new PluginError("PLUGIN_OPERATION_FAILED", {
                    cause: new Error("没识别出台词（这段可能只有音乐，或者环境太吵）"),
                });
            }

            const textId = nanoid();
            const id = nanoid();
            const child = {
                id,
                type: CanvasNodeType.Text,
                title: `${(node.title || "音频").replace(/\.[a-z0-9]+$/i, "")} 台词`,
                position: { x: node.position.x + node.width + GAP_X, y: node.position.y },
                width: TEXT_WIDTH,
                height: TEXT_HEIGHT,
                metadata: {
                    // `status` 是 schema 必填项（'idle'|'success'|'loading'|'error'）：漏了它
                    // 整个事务会被 zod 拒掉，而报错又只是一句「插件操作未完成」。
                    texts: [{ id: textId, content, status: "success" as const }],
                    primaryTextId: textId,
                    fontSize: 13,
                },
            } as unknown as CanvasNodeData;

            commitHostTransaction(canvas, [
                { type: "add_node", node: child },
                { type: "connect_nodes", connection: { id: nanoid(), fromNodeId: node.id, toNodeId: id } },
            ] as Parameters<typeof commitHostTransaction>[1], { selection: { nodeIds: [id], connectionId: null } });
            return canvas.getSnapshot();
        },
    });
}

/**
 * 工具栏按钮和右键菜单共用：问都不问，直接提取（没有需要用户决定的参数）。
 *
 * **必须把 Promise 交回去**，不能 `void` 掉：工具栏把 run 的返回值交给
 * `Promise.resolve(...).catch(reportFailure)`，这里吞掉就等于失败时一声不吭
 * —— 用户点了按钮什么也没发生，也看不到原因。第一次就是这么错的。
 */
export async function extractLyrics(nodeId: string, signal?: AbortSignal) {
    // 识别本身要几十秒（本地抽音轨 → 分片上传 → 逐片识别），不给提示用户会以为没点上，
    // 然后连点几次去花几份钱。这是和「批量出图」一致的长任务提示写法。
    const toastId = toast.loading("正在提取台词…提取完会生成一个文本节点", { className: workbenchMessageOptions.info.className });
    try {
        const snapshot = await hostActions.nodeExtractLyrics({ nodeId }, signal);
        const created = snapshot.nodes.find((item) => item.id === snapshot.selection.nodeIds[0]);
        const content = created?.metadata?.texts?.[0]?.content || created?.metadata?.content || "";
        const lines = String(content).split("\n").filter((line) => line.trim()).length;
        toast.success(lines ? `台词已生成：${lines} 行，每行都带时间` : "台词已生成", { id: toastId, ...workbenchMessageOptions.success });
        return snapshot;
    } catch (error) {
        // 这里把 loading 直接改成错误、并且**不再往外抛**：外层 `reportFailure`
        // 扔一次会再弹一条，同一件事弹两次。文案取 cause 链最内层，不是「插件操作未完成」。
        toast.error(describePluginError(error), { id: toastId, ...workbenchMessageOptions.error });
        return undefined;
    }
}

/** 组件里用：注册命令，卸载时撤掉（与 useAudioSplit 同构）。 */
export function useLyrics(session: CanvasSession) {
    useLayoutEffect(() => {
        const dispose = registerLyricsCommand(session);
        return () => dispose();
    }, [session]);
}
