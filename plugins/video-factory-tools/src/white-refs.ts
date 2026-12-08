import type { PluginCanvas, PluginMenu } from "@infinite-canvas/plugin-sdk";
import { BRIDGE, errorSummary, nanoid, putImageAsset } from "./bridge";
import { fitSize, imageNodeMetadata } from "./canvas-utils";
import { toast } from "./toast";

/**
 * 复刻白模：把每一镜的白模图导入画布，连成该镜首帧的参考图。
 *
 * 为什么要绕 console 一圈：画布的图片存在浏览器 IndexedDB 里（按 storageKey），
 * 只有画布页面自己能写。console 是 Python，跨域写不进去，所以由这里：
 *   取图（console HTTP）→ putImageAsset 写进画布存储 → 建 image 节点 → 连到首帧节点。
 * 连上去之后画布就把它当 referenceImages，生图走 edit 模式，姿态与构图被锁死。
 *
 * 白模只是几何基准：提示词里已经写明「颜色材质按文字来，不要照白模涂成灰白」，
 * 所以这里不做任何风格处理，原样导入。
 */

const WHITE_MAX_W = 220;
const WHITE_GAP_X = 26;
const WHITE_GAP_Y = 16;

function metaOf(node: { metadata?: unknown }): Record<string, unknown> {
  return (node.metadata || {}) as Record<string, unknown>;
}

/**
 * 能挂白模的节点：带 manjuWhite、且**自己不是白模**。
 *
 * 后半个条件不能省：控制台现在会在「上画布」阶段就把白模建好，
 * 那些节点自己也带 `manjuWhite`（为了方便重做时按名字找回）。少了这个判断，
 * 插件会把白模当成新的目标，再给每个白模铺一张白模——实测画布上
 * 7 张变成 14 张，一层套一层。
 */
function isWhiteTarget(node: { type?: string; metadata?: unknown }): boolean {
  if (node.type !== "image") return false;
  const meta = metaOf(node);
  if (String(meta.vfWhiteFor || "").trim()) return false;
  return Boolean(String(meta.manjuWhite || "").trim());
}

export async function importWhiteRefs(
  canvas: PluginCanvas,
  opts: { auto?: boolean } = {},
): Promise<void> {
  const nodes = canvas.getNodes();
  const targets = nodes.filter(isWhiteTarget);
  if (!targets.length) {
    if (!opts.auto) {
      toast("这个画布上没有复刻白模记录：先在导演卡上点「复刻」，再把项目上画布", "info");
    }
    return;
  }
  // 已经导过的同一镜不要重复铺：会用 vfWhiteFor 指着它服务的那个节点
  const done = new Set(
    nodes.map((node) => String(metaOf(node).vfWhiteFor || "")).filter(Boolean),
  );
  const pending = targets.filter((node) => !done.has(node.id));
  if (!pending.length) {
    if (!opts.auto) toast(`${targets.length} 镜的白模都已经挂好了`, "info");
    return;
  }

  type Op = Parameters<PluginCanvas["transact"]>[0][number];
  const ops: Op[] = [];
  const failed: string[] = [];
  let imported = 0;

  for (const [index, target] of pending.entries()) {
    const meta = metaOf(target);
    const name = String(meta.manjuWhite || "").trim();
    const director = String(meta.manjuWhiteDir || "").trim();
    if (!director) {
      // 早先上过的画布没有导演 id：说清楚怎么补，而不是静默跳过
      failed.push(`${target.title || name}（缺导演 id，重新「上画布」一次）`);
      continue;
    }
    const url = `${BRIDGE}/api/manju/director/replica-white?id=${encodeURIComponent(
      director,
    )}&name=${encodeURIComponent(name)}`;
    try {
      // no-store：这些 URL 是稳定键（导演 id + 文件名）。浏览器缓存过一份
      // 「没有 CORS 头」的旧副本之后，后面每次都会失败，日志只说没有 ACAO，
      // 看着像服务端没改，其实是本地缓存。
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`HTTP ${response.status} ${detail.slice(0, 80)}`);
      }
      const blob = await response.blob();
      const stored = await putImageAsset(blob, "image/jpeg");
      const fitted = fitSize(stored.width || 720, stored.height || 1280, WHITE_MAX_W);
      const id = `white-${Date.now()}-${nanoid(6)}-${index}`;
      ops.push({
        type: "add_node",
        node: {
          id,
          type: "image",
          title: `白模 ${String(meta.manjuWhite).replace(/^shot|\.jpg$/g, "")} · ${target.title || ""}`.trim(),
          // 摆在首帧左边：画布取上游是按「谁连到我」，位置只是给人看的阅读顺序
          position: {
            x: target.position.x - fitted.width - WHITE_GAP_X,
            y: target.position.y + WHITE_GAP_Y,
          },
          width: fitted.width,
          height: fitted.height,
          metadata: imageNodeMetadata(stored, { vfWhiteFor: target.id }),
        },
      });
      ops.push({
        type: "connect_nodes",
        connection: {
          id: `conn-white-${nanoid(10)}`,
          fromNodeId: id,
          toNodeId: target.id,
        },
      });
      imported += 1;
    } catch (error) {
      failed.push(`${name}：${errorSummary(error)}`);
    }
  }

  if (ops.length) {
    await canvas.transact(ops);
  }
  if (imported) {
    toast(
      `已挂上 ${imported} 张白模作参考图${failed.length ? `，${failed.length} 张失败` : ""}`,
      "success",
    );
  }
  if (failed.length) {
    toast(`白模导入失败：${failed.slice(0, 3).join("；")}`, "info");
  }
}

let autoBound = new WeakSet<object>();
let autoBusy = false;

/**
 * 画布一打开就把白模挂上。
 *
 * 之前只能靠菜单里手点一下，而「一键生成」是打开画布直接点生成的——
 * 那时候参考图还没接上，出来的图当然没有白模约束。这里在挂载后自己看一遍，
 * 有「带 manjuWhite 但还没 vfWhiteFor」的节点就补，已经挂过的不动。
 */
export function bindWhiteAutoImport(canvas: PluginCanvas): void {
  const key = canvas as unknown as object;
  if (autoBound.has(key)) return;
  autoBound.add(key);
  const run = () => {
    if (autoBusy) return;
    const nodes = canvas.getNodes();
    const targets = nodes.filter(isWhiteTarget);
    if (!targets.length) return;
    const done = new Set(
      nodes.map((node) => String(metaOf(node).vfWhiteFor || "")).filter(Boolean),
    );
    if (!targets.some((node) => !done.has(node.id))) return;
    autoBusy = true;
    void importWhiteRefs(canvas, { auto: true }).finally(() => {
      autoBusy = false;
    });
  };
  // 节点是分批灌进 store 的：早点看一眼，晚点再看一眼
  setTimeout(run, 1500);
  setTimeout(run, 5000);
}

export const whiteRefMenu: PluginMenu = {
  id: "video-factory-tools:white-refs",
  // 工具栏 + 扩展菜单两处都能点到：这个动作是「整张画布一次干完」，不是节点级操作
  locations: ["canvas.toolbar", "canvas.extensions"],
  transform({ canvas, items }) {
    bindWhiteAutoImport(canvas);
    const hasWhite = canvas
      .getNodes()
      .some((node) => String(metaOf(node).manjuWhite || "").trim());
    return [
      ...items,
      {
        type: "action",
        id: "video-factory-tools:white-refs:import",
        title: "挂白模参考",
        description: "把复刻分镜的白模图导进来，连到每一镜首帧当参考图",
        tooltip: hasWhite
          ? "按节点上的白模记录导入并连线"
          : "这张画布上还没有复刻白模（先在导演卡点「复刻」再上画布）",
        disabled: !hasWhite,
        run: () => importWhiteRefs(canvas),
      },
    ];
  },
};
