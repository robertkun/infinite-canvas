import type { PluginCanvas } from "@infinite-canvas/plugin-sdk";
import { viewForNode } from "./attach-view";
import { attachDecomposeResult, findDecomposeTextNode } from "./actions";
import { fetchJob, findLatestJob } from "./bridge";
import { isClaimed, withAttachLock } from "./job-tracker";
import { dbg, formatError } from "./log";
import { toast } from "./toast";

/**
 * 刷新页面后自动把深度拆解的结果接回画布。
 *
 * 任务在任务台后台跑，刷新只打断了「写回」这一步。这里每隔几秒看一眼：
 * 画布上还有停在「进行中」的拆解卡，它对应的 job 跑完了就直接铺好，
 * 不需要用户再点一次「深度拆解」。
 */
let canvas: PluginCanvas | null = null;
let timer = 0;
let busy = false;
/** 已经确认失败过的 job，别每 4 秒重复报错。 */
const reportedFailed = new Set<string>();
/** 已经接完的 job：哪怕有个别卡片上传失败，也别每轮重试着刷屏。 */
const attached = new Set<string>();
/** 上一轮写进去的进度，内容没变就别再提交一次事务（会进撤销历史）。 */
const lastWritten = new Map<string, string>();

export function bindDecomposeResume(target: PluginCanvas): void {
  if (!target || target.signal.aborted) return;
  // 宿主每次给的绑定对象都是新的，按 projectId 认同一个画布
  const switched = canvas?.projectId !== target.projectId;
  canvas = target;
  if (switched) {
    reportedFailed.clear();
    attached.clear();
    lastWritten.clear();
  }
  if (timer && !switched) return;
  if (timer) window.clearInterval(timer);
  timer = window.setInterval(() => void resumeDecompose(), 4000);
  void resumeDecompose();
}

/** 当前绑着的画布还有效吗？切画布 / 刷新后为 false，需要重新绑定。 */
export function isDecomposeResumeBound(): boolean {
  return Boolean(canvas && !canvas.signal.aborted);
}

export function stopDecomposeResume(): void {
  if (timer) window.clearInterval(timer);
  timer = 0;
  canvas = null;
  reportedFailed.clear();
  attached.clear();
  lastWritten.clear();
}

function jobIdOf(node: any): string {
  return String(node?.metadata?.vfDeepJobId || node?.metadata?.vfDeepAttachedJobId || "").trim();
}

/**
 * 节点上没记 job id 也可能有在跑的拆解：按钮点下去到写回 metadata 之间刷新，
 * 就会剩下一张「进行中」的卡却没有 id。按视频路径问任务台要最近一次任务。
 */
async function lookupJobId(target: PluginCanvas, node: any): Promise<string> {
  const known = jobIdOf(node);
  if (known) return known;
  const path = String(node?.metadata?.vfSourcePath || "").trim();
  if (!path) return "";
  const latest = await findLatestJob("deep_decompose", path);
  const id = String(latest?.id || "").trim();
  if (!id) return "";
  try {
    await viewForNode(target, node.id)?.updateMetadata({ vfDeepJobId: id });
  } catch {
    /* 记不住也没关系，这一轮已经拿到了 */
  }
  return id;
}

/** 这条视频下面那张拆解卡（不论进行中 / 完成 / 失败）；没有就 null。 */
function findCard(target: PluginCanvas, nodeId: string, jobId: string) {
  const view = viewForNode(target, nodeId);
  return view ? findDecomposeTextNode(view, [jobId]) : null;
}

/** 这条视频下面还有一张没写完的拆解卡吗（节点上没记 job id 时也能认出来）。 */
function hasLoadingDecomposeCard(target: PluginCanvas, nodeId: string): boolean {
  const view = viewForNode(target, nodeId);
  if (!view) return false;
  return Boolean(view.getDownstream().some((item: any) => item.type === "text" && /全片拆解|深度拆解/.test(String(item.title || "")) && (item.metadata as any)?.status !== "success"));
}

async function resumeDecompose(): Promise<void> {
  const target = canvas;
  if (!target || target.signal.aborted || busy) return;

  let videoNodes: readonly any[] = [];
  try {
    videoNodes = (target.getNodes?.() || []).filter(
      (node: any) =>
        node?.type === "video" && (jobIdOf(node) || hasLoadingDecomposeCard(target, node.id)),
    );
  } catch {
    return;
  }
  if (!videoNodes.length) return;

  busy = true;
  try {
    for (const node of videoNodes) {
      if (target.signal.aborted) return;
      const jobId = await lookupJobId(target, node);
      // 只接「画布上还停着进行中的拆解卡」的那些视频；已经写好的、已经报过失败的不用管。
      const card = jobId ? findCard(target, node.id, jobId) : null;
      if (reportedFailed.has(jobId) || attached.has(jobId)) continue;
      if (card ? card.status === "success" : String(node.metadata?.vfDeepAttachedJobId || "").trim() === jobId) {
        continue;
      }
      if (!jobId || isClaimed(jobId)) continue;
      const job = await fetchJob(jobId);
      if (!job) continue;
      if (job.status === "running") {
        // running：把最新进度写进那张「进行中」的卡，刷新后也看得到跑到哪了。
        // 卡被人删了就不补——结果到了再新建，别跟用户对着删。
        if (findCard(target, node.id, jobId)) {
          await showProgress(target, node.id, jobId, String(job.message || "").trim());
        }
        continue;
      }
      if (job.status !== "ready" && job.status !== "error") continue;
      if (job.status === "ready") {
        const view = viewForNode(target, node.id);
        if (!view) continue;
        const card = findCard(target, node.id, jobId);
        try {
          await withAttachLock(() =>
            attachDecomposeResult(view, job, card && card.status !== "success" ? card.id : undefined),
          );
          try {
            await view.updateMetadata({ vfDeepAttachedJobId: String(job.id || jobId) });
          } catch {
            /* 元数据写不进去不影响结果 */
          }
          attached.add(jobId);
          dbg("info", "刷新后已自动接回深度拆解结果", { jobId, nodeId: node.id });
        } catch (error) {
          if (target.signal.aborted) return;
          dbg("warn", "刷新后接回深度拆解结果失败，稍后重试", { jobId, error: formatError(error) });
        }
        continue;
      }
      // error：卡在「进行中」但任务已经失败，标出来，别让它一直转
      if (!reportedFailed.has(jobId)) {
        reportedFailed.add(jobId);
        const view = viewForNode(target, node.id);
        const card = view ? findDecomposeTextNode(view, [jobId]) : null;
        if (view && card) {
          const message = String(job.error || job.message || "任务失败");
          // 文本节点在 status=error 时只渲染 errorDetails，正文不显示；
          // 不覆盖它的话，卡片上会一直挂着宿主那句「页面刷新后生成已中断」
          const details = `全片拆解失败：${message}\n\n要重跑就点一次「深度拆解」，选「重新生成」。`;
          try {
            await view.transact([
              {
                type: "update_node",
                id: card.id,
                patch: { title: "全片拆解（失败）" },
                metadata: {
                  content: details,
                  errorDetails: details,
                  status: "error",
                  fontSize: 13,
                } as any,
              },
            ]);
          } catch {
            /* ignore */
          }
          toast(`全片拆解失败：${message}`, "error");
        }
      }
    }
  } finally {
    busy = false;
  }
}

async function showProgress(target: PluginCanvas, nodeId: string, jobId: string, message: string): Promise<void> {
  const view = viewForNode(target, nodeId);
  if (!view) return;
  const card = findDecomposeTextNode(view, [jobId]);
  if (!card || card.status === "success") return;
  // 刷新时宿主会把停在 loading 的卡标成「页面刷新后生成已中断」，
  // 任务其实还在跑——这里把它翻回进行中，免得用户以为要手动重来。
  const content = `全片拆解进行中…\n\n概况 / 视觉基因 / 创作骨架 / 剧情片段\n\n${message || "任务在后台继续，跑完会自动写回这张卡片。"}\n\n任务在任务台后台继续，跑完会自动写回这张卡片，不用再点「深度拆解」。`;
  if (lastWritten.get(jobId) === content) return;
  lastWritten.set(jobId, content);
  try {
    await view.transact([
      {
        type: "update_node",
        id: card.id,
        metadata: {
          content,
          status: "loading",
          // 刷新时宿主把这张卡标成了「页面刷新后生成已中断」，得清掉，
          // 否则文本节点会一直显示那句错误而不是进度
          errorDetails: undefined,
          fontSize: 13,
        } as any,
      },
    ]);
  } catch {
    lastWritten.delete(jobId);
    /* 节点已被删或画布已切走，下一轮再看 */
  }
}
