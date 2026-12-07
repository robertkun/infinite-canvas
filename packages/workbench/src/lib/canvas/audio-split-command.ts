import { createElement, useLayoutEffect } from "react";
import { toast } from "sonner";
import { nanoid } from "nanoid";
import { Scissors, SplitSquareVertical } from "lucide-react";
import type { CommandContext, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { menus } from "@infinite-canvas/plugin-sdk/builtin";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { describePluginError, PluginError } from "@infinite-canvas/shared/plugins";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { commitHostTransaction } from "@workbench/lib/canvas/host-transaction";
import { bindHostActions, hostActions } from "@workbench/lib/canvas/host-actions";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import { builtinPlugin } from "@workbench/lib/plugins/registry";
import { mediaBlobMetadata, readMediaBlob, uploadMediaFile } from "@workbench/services/file-storage";
import type { CanvasSession } from "./canvas-session";
import { decodeAudio, formatRangeLabel, parseTimePoints, planFixedRanges, planRangesFromLines, planRangesFromPoints, sliceToWav, snapRangesToVoice, type AudioRange } from "./audio-split";
import { requestTimedLines } from "./lyrics-command";

/** 切出来的片段落在原节点右侧，纵向依次排开，和「截取视频帧」保持同一套位置规则。 */
const GAP_X = 96;
const GAP_Y = 24;

/**
 * 画布上「按时间切分音频」。
 *
 * 音频节点原来只能放、试听、调生成参数，没有切分（全库 splitAudio/cutAudio 零命中）。
 * 切分在浏览器里做（服务端没有 ffmpeg），产物统一是 WAV —— 这是明确取舍，
 * 详见 audio-split.ts 顶部。切法两种：等分、按指定时间点。
 */
export function registerAudioSplitCommand(session: CanvasSession) {
    return bindHostActions(session, {
        nodeSplitAudio: async (input, context: CommandContext) => {
            context.signal.throwIfAborted();
            if (session.signal.aborted || context.canvas?.projectId !== session.projectId) throw new PluginError("PLUGIN_PROJECT_CHANGED");
            const node = context.canvas!.getNodes().find((item) => item.id === input.nodeId);
            if (!node || node.type !== CanvasNodeType.Audio) throw new PluginError("PLUGIN_NOT_FOUND");
            const resource = readNodeResource(node, "execute", context.scope);
            if (!resource || !(resource.storageKey || resource.url)) throw new PluginError("PLUGIN_NOT_FOUND");

            const controller = new AbortController();
            const signal = AbortSignal.any([context.signal, session.signal, resource.signal, controller.signal]);
            const source = await readMediaBlob(resource.storageKey, resource.url, { signal });
            signal.throwIfAborted();
            const buffer = await decodeAudio(source);
            signal.throwIfAborted();

            const duration = buffer.duration;
            // 固定时长只是**目标**，实际切点会吸附到人声停顿处：10 秒一刀硬切，
            // 十次有八次落在字中间，切出来的片段开头半句、结尾半句。
            // 按时间点切是用户自己点的位置，尊重原文，不吸附。
            if (input.mode === "sentences") {
                // 按句子切：句子边界来自 ASR，比音量阈值可靠（见 planRangesFromLines）
                const lines = await requestTimedLines(resource.storageKey ?? "", signal);
                const planned = planRangesFromLines(lines, duration);
                if (planned.length < 2) {
                    throw new PluginError("PLUGIN_OPERATION_FAILED", {
                        cause: new Error("这段音频里没有够明显的句子间隔，切不开。可以改用「切分」按时间切"),
                    });
                }
                return await createSplitNodes(context.canvas!, node, buffer, planned, signal);
            }
            const ranges: AudioRange[] = input.mode === "fixed"
                ? snapRangesToVoice(buffer, planFixedRanges(duration, input.seconds), { maxLength: input.seconds })
                : planRangesFromPoints(parseTimePoints(input.points, duration), duration);
            // 切不出两段就不是「切分」：说清楚，别默默建一个和原节点一样的副本
            if (ranges.length < 2) {
                // 说清为什么切不出来：多半是「每段时长」比整段音频还长
                throw new PluginError("PLUGIN_OPERATION_FAILED", {
                    cause: new Error(`切不出两段以上：这段音频只有 ${duration.toFixed(1)} 秒，把每段时长改小一点`),
                });
            }

            return await createSplitNodes(context.canvas!, node, buffer, ranges, signal);
        },
    });
}

/**
 * 把切好的区间做成音频节点并连线。
 *
 * 「按时间切」和「按句子切」共用这一份：两条路的差别只在**区间怎么算**，
 * 落盘、上传、摆位置、连线完全一样，分开写迟早会漂。
 */
async function createSplitNodes(
    canvas: NonNullable<CommandContext["canvas"]>,
    node: ReadonlyCanvasNode,
    buffer: AudioBuffer,
    ranges: AudioRange[],
    signal: AbortSignal,
) {
    const ops: Array<Parameters<typeof commitHostTransaction>[1][number]> = [];
    const ids: string[] = [];
    const baseTitle = (node.title || "音频").replace(/\s+\d+:\d\d\.\d–\d+:\d\d\.\d$/, "");
    let y = node.position.y;
    for (const range of ranges) {
        signal.throwIfAborted();
        const wav = sliceToWav(buffer, range);
        const uploaded = await uploadMediaFile(wav, "audio-split", signal);
        const meta = await mediaBlobMetadata(wav, signal);
        signal.throwIfAborted();
        const id = nanoid();
        ids.push(id);
        const child = {
            id,
            type: CanvasNodeType.Audio,
            title: `${baseTitle} ${formatRangeLabel(range)}`,
            position: { x: node.position.x + node.width + GAP_X, y },
            width: node.width,
            height: node.height,
            metadata: {
                status: "success",
                storageKey: uploaded.storageKey,
                url: uploaded.url,
                mimeType: wav.type || "audio/wav",
                bytes: wav.size,
                durationMs: meta.durationMs ?? Math.round((range.end - range.start) * 1000),
            },
        } as unknown as CanvasNodeData;
        y += node.height + GAP_Y;
        ops.push({ type: "add_node", node: child } as (typeof ops)[number]);
        ops.push({ type: "connect_nodes", connection: { id: nanoid(), fromNodeId: node.id, toNodeId: id } } as (typeof ops)[number]);
    }
    commitHostTransaction(canvas, ops, { selection: { nodeIds: ids, connectionId: null } });
    return canvas.getSnapshot();
}

/**
 * 按句子切：先识别台词拿到句子时间，再在句间断开。
 *
 * 这条线比按时间慢（要跑一遍 ASR，几十秒），所以必须给运行中提示；
 * 失败要把真原因弹出来（`describePluginError` 拆 cause 链），
 * 并且**不往外抛** —— 外层 reportFailure 会再弹一条，同一件事弹两次。
 */
export async function splitBySentences(nodeId: string, signal?: AbortSignal) {
    const toastId = toast.loading("正在按句子切…识别台词要几十秒", { className: workbenchMessageOptions.info.className });
    try {
        const snapshot = await hostActions.nodeSplitAudio({ nodeId, mode: "sentences" }, signal);
        const count = snapshot.selection.nodeIds.length;
        toast.success(`已按句子切成 ${count} 段`, { id: toastId, ...workbenchMessageOptions.success });
        return snapshot;
    } catch (error) {
        toast.error(describePluginError(error), { id: toastId, ...workbenchMessageOptions.error });
        return undefined;
    }
}

/**
 * 问一句就切 —— 工具栏按钮和右键菜单共用。
 *
 * 一个输入框吃两种意图：写 `5` 就是每段 5 秒；写 `0:03, 0:07` 就是按切点切。
 * 判据是「有没有冒号或逗号」：时长不可能带这两种字符，所以不会歧义。
 * 这样工具栏只要一颗按钮，不必先让用户选「你要哪种切法」。
 */
export function askAndSplitAudio(nodeId: string, signal?: AbortSignal) {
    const raw = window.prompt("每段多少秒？会尽量切在人声停顿处（也可直接写切点，如 0:03, 0:07）", "10");
    if (!raw || !raw.trim()) return;
    const text = raw.trim();
    const input = /[:,，、]/.test(text)
        ? { nodeId, mode: "points" as const, points: text }
        : { nodeId, mode: "fixed" as const, seconds: Number(text) };
    if (input.mode === "fixed" && (!Number.isFinite(input.seconds) || input.seconds <= 0)) {
        window.alert("每段秒数要是正数，或者直接写切点");
        return;
    }
    void hostActions.nodeSplitAudio(input, signal);
}

/**
 * 音频节点的右键菜单项。
 *
 * 选择切法用 `prompt` 而不是自绘弹窗：这一步只需要一个数字或几个切点，
 * 走弹窗要多一个受控组件 + 状态，而画布已经有 43 个节点的重渲染压力。
 * 真要精细编辑（拖时间轴）再换成弹窗，那时才值得。
 */
export function registerAudioSplitMenu(session: CanvasSession) {
    return builtinPlugin.extensions.contribute(menus, {
        id: "builtin:audio-split",
        value: {
            id: "builtin:audio-split",
            locations: ["canvas.nodeContext"],
            transform: ({ ctx, canvas, target, items }) => {
                if (target.location !== "canvas.nodeContext" || session.signal.aborted || canvas.projectId !== session.projectId) return items;
                const node = canvas.getNodes().find((item) => item.id === target.nodeId);
                if (!node || node.type !== CanvasNodeType.Audio) return items;
                const resource = readNodeResource(node, "render", ctx.scope);
                if (resource?.kind !== "audio" || !(resource.storageKey || resource.url)) return items;
                return [
                    {
                        id: "builtin:audio-split:equal",
                        type: "action" as const,
                        title: "按固定时长切分音频…",
                        icon: createElement(SplitSquareVertical),
                        run: () => {
                            const raw = window.prompt("每段多少秒？会尽量切在人声停顿处", "10");
                            if (!raw) return;
                            const seconds = Number(raw.trim());
                            if (!Number.isFinite(seconds) || seconds <= 0) {
                                window.alert("每段秒数要是正数");
                                return;
                            }
                            void hostActions.nodeSplitAudio({ nodeId: target.nodeId, mode: "fixed", seconds }, resource.signal);
                        },
                    },
                    {
                        id: "builtin:audio-split:points",
                        type: "action" as const,
                        title: "按时间点切分音频…",
                        icon: createElement(Scissors),
                        run: () => {
                            const raw = window.prompt("在哪些时间点切？可写 3 / 0:03 / 0:03.5，多个用逗号隔开", "0:03, 0:07");
                            if (!raw || !raw.trim()) return;
                            void hostActions.nodeSplitAudio({ nodeId: target.nodeId, mode: "points", points: raw }, resource.signal);
                        },
                    },
                    { id: "builtin:audio-split:separator", type: "separator" as const },
                    ...items,
                ];
            },
        },
    });
}

/** 组件里用：注册命令 + 菜单，卸载时一起撤掉（与 useVideoFrameCapture 同构）。 */
export function useAudioSplit(session: CanvasSession) {
    useLayoutEffect(() => {
        const disposeMenu = registerAudioSplitMenu(session);
        const disposeCommand = registerAudioSplitCommand(session);
        return () => { disposeMenu(); disposeCommand(); };
    }, [session]);
}
