import { useRef, useState } from "react";
import { AlertDialog } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { LoaderCircle, X } from "lucide-react";

import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@workbench/stores/canvas/use-canvas-ui-store";
import { useCanvasProjectActions } from "@workbench/hooks/use-canvas-project-actions";

export function CanvasDeleteProjectsDialog() {
    const ids = useCanvasUiStore((state) => state.deleteProjectIds);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);
    const removeSelectedIds = useCanvasUiStore((state) => state.removeSelectedProjectIds);
    const { deleteProjects } = useCanvasProjectActions(`delete-projects:${JSON.stringify(ids)}`);
    const deletions = useCanvasStore((state) => state.projectDeletions);
    // 「删的正好是全部」和「删几个」不是同一件事，对话框得说实话：
    // 全部删空之后画布列表就空了，用户第一反应会是「东西呢」。
    const totalProjects = useCanvasStore((state) => state.projects.length);
    const isEverything = ids.length > 0 && ids.length >= totalProjects;
    // 全删时多要一次勾选。误点一次确认框不该等于「画布全没了」——
    // 真实发生过：12 个画布点一下就没了（靠删除前的存档才捞回来）。
    const [confirmedAll, setConfirmedAll] = useState(false);
    const deleting = ids.some((id) => deletions[id] === "pending");
    const failed = ids.some((id) => deletions[id] === "error");
    const opener = useRef<HTMLElement | null>(null);
    // 默认只删画布记录：生成的图/视频留在磁盘上，误删还能找回素材。
    const [purgeFiles, setPurgeFiles] = useState(false);
    const close = () => {
        setPurgeFiles(false);
        setConfirmedAll(false);
        setDeleteIds([]);
    };
    const confirm = async () => {
        if (!await deleteProjects(ids, { purgeFiles }) || useCanvasUiStore.getState().deleteProjectIds !== ids) return;
        removeSelectedIds(ids);
        close();
    };

    return (
        <AlertDialog.Root open={ids.length > 0} onOpenChange={(open) => { if (!open) close(); }}>
            <AlertDialog.Portal>
                <AlertDialog.Overlay className="fixed inset-0 z-[1000] bg-black/45" onClick={close} />
                <AlertDialog.Content className="workbench-dialog generation-workspace-controls fixed left-1/2 top-1/2 z-[1000] w-[calc(100%_-_16px)] max-w-[520px] -translate-x-1/2 -translate-y-1/2 rounded-lg bg-(--workbench-elevated-panel) px-6 py-5 text-(--workbench-elevated-text) outline-none"
                    onOpenAutoFocus={() => { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; }}
                    onCloseAutoFocus={(event) => {
                        event.preventDefault();
                        if (opener.current?.isConnected && (document.activeElement === document.body || event.currentTarget instanceof HTMLElement && event.currentTarget.contains(document.activeElement))) opener.current.focus({ preventScroll: true });
                    }}>
                    <button type="button" aria-label="关闭" className="absolute right-3 top-3 grid size-8 cursor-pointer place-items-center rounded text-current/50 hover:bg-muted hover:text-current" onClick={close}>
                        <X aria-hidden className="size-5" strokeWidth={1.7} />
                    </button>
                    <AlertDialog.Title className="mb-2 pr-8 text-base font-semibold leading-6">删除画布？</AlertDialog.Title>
                    <AlertDialog.Description className="text-sm text-stone-500">
                        {failed
                            ? "部分画布尚未删除完成，请重试。"
                            : isEverything
                                ? `这会删掉全部 ${ids.length} 个画布（一个不剩），节点、连线和聊天记录也会一起移除。正在进行的聊天将停止。`
                                : `将删除 ${ids.length} 个画布，节点、连线和聊天记录也会一起移除。正在进行的聊天将停止。`}
                        <span className="mt-2 block text-xs">
                            删除前会在工作区留一份存档（<code>.trash-deleted/projects/</code>），删错了可以用
                            {" "}<code>python3 scripts/canvas_trash.py restore &lt;key&gt;</code> 原样还原。
                        </span>
                    </AlertDialog.Description>
                    <label className="mt-4 flex cursor-pointer items-start gap-2 text-sm">
                        <input type="checkbox" className="mt-[3px] size-4 shrink-0 cursor-pointer accent-(--workbench-message-error)" checked={purgeFiles} onChange={(event) => setPurgeFiles(event.target.checked)} />
                        <span>
                            同时删除本地文件
                            <span className="mt-0.5 block text-xs text-stone-500">
                                勾选后把这个画布引用过的图片、视频、预览一并删掉。被别的画布共用的原件会保留。
                            </span>
                        </span>
                    </label>
                    {isEverything ? (
                        <label className="mt-3 flex cursor-pointer items-start gap-2 text-sm">
                            <input type="checkbox" className="mt-[3px] size-4 shrink-0 cursor-pointer accent-(--workbench-message-error)" checked={confirmedAll} onChange={(event) => setConfirmedAll(event.target.checked)} />
                            <span className="text-(--workbench-message-error)">
                                我确认删掉全部 {ids.length} 个画布
                            </span>
                        </label>
                    ) : null}
                    <footer className="mt-3 flex justify-end gap-2">
                        <AlertDialog.Cancel asChild><Button variant="outline" aria-label={deleting || failed ? "关闭" : "取消"}>{deleting || failed ? "关 闭" : "取 消"}</Button></AlertDialog.Cancel>
                        <Button variant="destructive" className="bg-(--workbench-message-error) enabled:text-white! hover:bg-(--workbench-message-error)" aria-label={failed ? "重试删除" : "删除"} aria-busy={deleting} disabled={deleting || (isEverything && !confirmedAll)} onClick={confirm}>
                            {deleting && <LoaderCircle aria-hidden className="size-4 animate-spin" />}{failed ? "重试删除" : "删 除"}
                        </Button>
                    </footer>
                </AlertDialog.Content>
            </AlertDialog.Portal>
        </AlertDialog.Root>
    );
}
