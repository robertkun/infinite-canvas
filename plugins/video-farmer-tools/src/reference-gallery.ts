import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { BRIDGE, nanoid, putImageAsset } from "./bridge";
import { fitSize, imageNodeMetadata, placeLeft } from "./canvas-utils";
import { logError } from "./log";
import { toast } from "./toast";

/** 姿势 / 服装 / 人像三库都在任务台的 tools/pose-gallery，接口带 CORS。 */
type GalleryKey = "pose" | "costume" | "portrait";

type GalleryItem = {
  id: string;
  title: string;
  tip: string;
  group: string;
  bucket: string;
  keywords: string;
  thumb: string;
  full: string;
};

type GallerySource = {
  label: string;
  catalog: string;
  pageSize: number;
  build: (payload: any) => GalleryItem[];
};

/** 三库字段与分组规则一致，只有 key 和名称不同。 */
function gallerySource(label: string, key: GalleryKey): GallerySource {
  const asset = (path: string, remote: boolean) =>
    remote
      ? `/api/ref-gallery/${key}/remote?url=${encodeURIComponent(path)}`
      : `/api/ref-gallery/${key}/file?path=${encodeURIComponent(path)}`;
  return {
    label,
    catalog: `/api/ref-gallery/${key}/catalog`,
    pageSize: 48,
    build: (payload) =>
      (Array.isArray(payload?.items) ? payload.items : [])
        .filter((item: any) => item?.thumb)
        .map((item: any) => ({
          id: item.id,
          title: item.title || item.id,
          tip: [item.group, item.bucket, item.sub].filter(Boolean).join(" · "),
          group: item.group || "未分类",
          bucket: item.bucket || "未分类",
          keywords: [item.title, item.group, item.bucket, item.sub, item.keywords].filter(Boolean).join(" "),
          thumb: asset(item.thumb, item.remote),
          full: item.full ? asset(item.full, item.remote) : "",
        })),
  };
}

const SOURCES = {
  pose: gallerySource("姿势", "pose"),
  works: gallerySource("服装", "costume"),
  portraits: gallerySource("人像", "portrait"),
} as const;

type SourceKey = keyof typeof SOURCES;

const STYLE_ID = "vf-reference-picker-style";

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    .vf-ref-mask { position: fixed; inset: 0; z-index: 2147483645; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,.55); padding: 24px; }
    .vf-ref-panel { display: flex; flex-direction: column; width: min(1180px, 96vw); height: min(820px, 92vh); border-radius: 14px; overflow: hidden;
      box-shadow: 0 24px 64px rgba(0,0,0,.4); }
    .vf-ref-head { display: flex; align-items: center; gap: 10px; padding: 12px 14px; flex: 0 0 auto; }
    .vf-ref-title { font-size: 14px; font-weight: 600; white-space: nowrap; }
    .vf-ref-count { font-size: 12px; opacity: .6; white-space: nowrap; }
    .vf-ref-search { flex: 1; min-width: 0; padding: 7px 10px; border-radius: 8px; border: 1px solid transparent; font: inherit; font-size: 13px; outline: none; }
    .vf-ref-close { border: 0; background: transparent; cursor: pointer; font: inherit; font-size: 13px; padding: 6px 10px; border-radius: 8px; }
    .vf-ref-tabs { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 14px 10px; flex: 0 0 auto; }
    .vf-ref-tab { border: 1px solid transparent; background: transparent; cursor: pointer; font: inherit; font-size: 12px;
      padding: 5px 11px; border-radius: 999px; opacity: .7; }
    .vf-ref-tab.on { opacity: 1; font-weight: 600; }
    .vf-ref-buckets { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 14px 10px; flex: 0 0 auto; }
    .vf-ref-buckets:empty { display: none; }
    .vf-ref-chip { border: 1px solid transparent; background: transparent; cursor: pointer; font: inherit; font-size: 12px;
      padding: 3px 9px; border-radius: 7px; opacity: .7; }
    .vf-ref-chip.on { opacity: 1; font-weight: 600; }
    .vf-ref-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 0 14px; }
    .vf-ref-grid { display: grid; gap: 12px; padding-bottom: 4px;
      grid-template-columns: repeat(auto-fill, minmax(132px, 1fr)); align-content: start; }
    .vf-ref-card { border: 1px solid transparent; border-radius: 10px; overflow: hidden; cursor: pointer;
      background: transparent; padding: 0; display: flex; flex-direction: column; text-align: left; font: inherit; }
    /* 固定比率容器：grid 在 flex 父级里会把行高算成 0 */
    .vf-ref-thumb { width: 100%; height: 0; padding-bottom: 133.33%; position: relative; overflow: hidden; }
    .vf-ref-thumb img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }
    .vf-ref-card span { font-size: 11px; line-height: 1.35; padding: 6px 4px 2px; opacity: .75;
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .vf-ref-empty { padding: 40px 14px; text-align: center; font-size: 13px; opacity: .6; }
    .vf-ref-foot { display: flex; align-items: center; justify-content: center; gap: 8px; padding: 10px 14px; flex: 0 0 auto; }
    .vf-ref-page { border: 1px solid transparent; background: transparent; cursor: pointer; font: inherit; font-size: 12px;
      padding: 5px 10px; border-radius: 8px; }
    .vf-ref-page:disabled { opacity: .35; cursor: not-allowed; }
    .vf-ref-pageinfo { font-size: 12px; opacity: .65; }
  `;
  document.head.appendChild(style);
}

function pickReference(ctx: CanvasNodeContext, sourceKey: SourceKey): Promise<GalleryItem | null> {
  const source = SOURCES[sourceKey];
  const theme: any = ctx.theme || {};
  const panelBg = theme.node?.panel || "#18181b";
  const textColor = theme.node?.text || "#fafafa";
  const mutedColor = theme.node?.muted || "#a1a1aa";
  const strokeColor = theme.node?.stroke || "rgba(255,255,255,.12)";
  const searchBg = theme.node?.fill || "rgba(255,255,255,.06)";
  const activeBg = theme.toolbar?.activeBg || "rgba(255,255,255,.12)";

  return new Promise((resolve) => {
    ensureStyle();
    const mask = document.createElement("div");
    mask.className = "vf-ref-mask";
    const panel = document.createElement("div");
    panel.className = "vf-ref-panel";
    panel.style.background = panelBg;
    panel.style.color = textColor;
    panel.innerHTML = `
      <div class="vf-ref-head">
        <div class="vf-ref-title">选择${source.label}作为参考图</div>
        <div class="vf-ref-count"></div>
        <input class="vf-ref-search" type="search" placeholder="搜索名称 / 关键词" />
        <button class="vf-ref-close" type="button">关闭</button>
      </div>
      <div class="vf-ref-tabs"></div>
      <div class="vf-ref-buckets"></div>
      <div class="vf-ref-body"><div class="vf-ref-grid"></div></div>
      <div class="vf-ref-empty" hidden></div>
      <div class="vf-ref-foot">
        <button class="vf-ref-page" type="button" data-step="-1">上一页</button>
        <span class="vf-ref-pageinfo"></span>
        <button class="vf-ref-page" type="button" data-step="1">下一页</button>
      </div>
    `;
    const query = <T extends HTMLElement>(selector: string) => panel.querySelector(selector) as T;
    const countEl = query<HTMLElement>(".vf-ref-count");
    const searchEl = query<HTMLInputElement>(".vf-ref-search");
    const tabsEl = query<HTMLElement>(".vf-ref-tabs");
    const bucketsEl = query<HTMLElement>(".vf-ref-buckets");
    const bodyEl = query<HTMLElement>(".vf-ref-body");
    const gridEl = query<HTMLElement>(".vf-ref-grid");
    const emptyEl = query<HTMLElement>(".vf-ref-empty");
    const pageInfoEl = query<HTMLElement>(".vf-ref-pageinfo");
    const pageButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>(".vf-ref-page"));
    searchEl.style.background = searchBg;
    searchEl.style.color = textColor;
    query<HTMLElement>(".vf-ref-close").style.color = textColor;
    mask.appendChild(panel);
    document.body.appendChild(mask);

    let settled = false;
    const finish = (value: GalleryItem | null) => {
      if (settled) return;
      settled = true;
      document.removeEventListener("keydown", onKey, true);
      mask.remove();
      resolve(value);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      finish(null);
    };
    document.addEventListener("keydown", onKey, true);
    mask.addEventListener("mousedown", (event) => {
      if (event.target === mask) finish(null);
    });
    query<HTMLElement>(".vf-ref-close").onclick = () => finish(null);

    const pageSize = source.pageSize;
    let items: GalleryItem[] = [];
    let group = "";
    let bucket = "";
    let keyword = "";
    let page = 0;

    const matches = (item: GalleryItem) => {
      if (group && item.group !== group) return false;
      if (bucket && item.bucket !== bucket) return false;
      if (!keyword) return true;
      return String(item.keywords || item.title || "").toLowerCase().includes(keyword);
    };

    const chipStyle = (element: HTMLElement, active: boolean) => {
      element.style.color = textColor;
      element.style.background = active ? activeBg : "transparent";
      element.style.borderColor = strokeColor;
    };

    /** 一级分区：姿势按体系、服装按一级分类、人像按分区；只有一种时不显示。 */
    const renderGroups = () => {
      const counts = new Map<string, number>();
      for (const item of items) counts.set(item.group, (counts.get(item.group) || 0) + 1);
      const groups = [...counts.keys()].sort((a, b) => a.localeCompare(b, "zh"));
      tabsEl.innerHTML = "";
      if (groups.length <= 1) {
        group = "";
        return;
      }
      const entries: Array<[string, string]> = [["", `全部 ${items.length}`], ...groups.map((name) => [name, `${name} ${counts.get(name)}`] as [string, string])];
      for (const [value, text] of entries) {
        const tab = document.createElement("button");
        tab.type = "button";
        tab.className = "vf-ref-tab" + (group === value ? " on" : "");
        tab.textContent = text;
        chipStyle(tab, group === value);
        tab.onclick = () => {
          group = value;
          bucket = "";
          page = 0;
          renderGroups();
          renderBuckets();
          render();
        };
        tabsEl.appendChild(tab);
      }
    };

    /** 二级筛选：姿势按分类/角度、服装按分类、人像按发长。 */
    const renderBuckets = () => {
      const pool = items.filter((item) => !group || item.group === group);
      const counts = new Map<string, number>();
      for (const item of pool) counts.set(item.bucket, (counts.get(item.bucket) || 0) + 1);
      const keys = [...counts.keys()].sort((a, b) => a.localeCompare(b, "zh"));
      bucketsEl.innerHTML = "";
      if (keys.length <= 1) {
        bucket = "";
        return;
      }
      if (bucket && !counts.has(bucket)) bucket = "";
      const entries: Array<[string, string]> = [["", `全部 ${pool.length}`], ...keys.map((name) => [name, `${name} ${counts.get(name)}`] as [string, string])];
      for (const [value, text] of entries) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "vf-ref-chip" + (bucket === value ? " on" : "");
        chip.textContent = text;
        chipStyle(chip, bucket === value);
        chip.onclick = () => {
          bucket = value;
          page = 0;
          renderBuckets();
          render();
        };
        bucketsEl.appendChild(chip);
      }
    };

    const render = () => {
      const list = items.filter(matches);
      const pages = Math.max(1, Math.ceil(list.length / pageSize));
      page = Math.min(Math.max(0, page), pages - 1);
      gridEl.innerHTML = "";
      countEl.textContent = `${list.length} / ${items.length}`;
      pageInfoEl.textContent = `${page + 1} / ${pages}`;
      pageInfoEl.style.color = mutedColor;
      for (const button of pageButtons) {
        const step = Number(button.dataset.step);
        button.disabled = step < 0 ? page === 0 : page >= pages - 1;
        button.style.borderColor = strokeColor;
        button.style.color = textColor;
      }
      emptyEl.hidden = list.length > 0;
      emptyEl.textContent = items.length ? "没有匹配项" : `没有可用的${source.label}素材`;

      for (const item of list.slice(page * pageSize, (page + 1) * pageSize)) {
        const card = document.createElement("button");
        card.type = "button";
        card.className = "vf-ref-card";
        card.title = item.tip || item.title;
        card.style.borderColor = strokeColor;
        card.onmouseenter = () => (card.style.borderColor = theme.node?.activeStroke || theme.canvas?.selectionStroke || strokeColor);
        card.onmouseleave = () => (card.style.borderColor = strokeColor);
        const thumbBox = document.createElement("div");
        thumbBox.className = "vf-ref-thumb";
        const img = document.createElement("img");
        img.loading = "lazy";
        img.decoding = "async";
        img.src = BRIDGE + item.thumb;
        img.alt = item.tip || item.title;
        thumbBox.appendChild(img);
        const label = document.createElement("span");
        label.textContent = item.title;
        label.style.color = mutedColor;
        card.append(thumbBox, label);
        card.onclick = () => finish(item);
        gridEl.appendChild(card);
      }
      bodyEl.scrollTop = 0;
    };

    for (const button of pageButtons) {
      button.onclick = () => {
        page += Number(button.dataset.step);
        render();
      };
    }

    let timer = 0;
    searchEl.oninput = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        keyword = searchEl.value.trim().toLowerCase();
        page = 0;
        render();
      }, 120);
    };

    void fetch(BRIDGE + source.catalog)
      .then(async (response) => ({ response, data: await response.json().catch(() => ({})) }))
      .then(({ response, data }) => {
        if (!response.ok || data?.ok === false) throw new Error(data?.error || `读取${source.label}库失败 HTTP ${response.status}`);
        items = source.build(data);
        renderGroups();
        renderBuckets();
        render();
        searchEl.focus();
      })
      .catch((error) => {
        items = [];
        gridEl.innerHTML = "";
        emptyEl.hidden = false;
        emptyEl.textContent = `读取${source.label}库失败：${(error as Error)?.message || error}`;
        logError(`读取${source.label}库失败`, error, { catalog: source.catalog });
      });
  });
}

async function fetchReferenceImage(sourceKey: SourceKey, item: GalleryItem) {
  const source = SOURCES[sourceKey];
  let lastError: unknown = null;
  for (const candidate of [item.full, item.thumb].filter(Boolean)) {
    try {
      const response = await fetch(BRIDGE + candidate);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      if (!blob.size) throw new Error("返回内容为空");
      return { url: candidate, blob, fallback: candidate !== item.full };
    } catch (error) {
      lastError = error;
      logError(`取${source.label}素材失败：${candidate}`, error, { sourceKey, id: item.id });
    }
  }
  throw new Error(`下载${source.label}素材失败：${(lastError as Error)?.message || "没有可用地址"}`);
}

/** 参考图在上游：新节点 → 当前节点。 */
export async function addReferenceNode(ctx: CanvasNodeContext, sourceKey: SourceKey, item: GalleryItem) {
  const source = SOURCES[sourceKey];
  toast(`正在取${source.label}素材…`);
  const { url, blob, fallback } = await fetchReferenceImage(sourceKey, item);
  if (fallback) toast(`原图不可用，改用${source.label}预览图`, "warning");
  const mime = String(blob.type || "image/webp");
  const stored = await putImageAsset(blob, mime);
  const fitted = fitSize(stored.width, stored.height, 360);
  const pos = placeLeft(ctx, fitted.width, fitted.height);
  const id = `image-${Date.now()}-${nanoid(5)}`;
  await ctx.transact([
    {
      type: "add_node",
      node: {
        id,
        type: "image",
        title: `${source.label}参考 · ${item.title}`.slice(0, 60),
        position: { x: pos.x, y: pos.y },
        width: fitted.width,
        height: fitted.height,
        metadata: imageNodeMetadata(stored, { vfReference: { kind: sourceKey, id: item.id, url } }),
      },
    },
    { type: "connect_nodes", connection: { id: `conn-${nanoid(8)}`, fromNodeId: id, toNodeId: ctx.node.id } },
  ]);
  toast(`已把${source.label}参考图接到当前节点`, "success");
}

export async function pickAndAddReference(ctx: CanvasNodeContext, sourceKey: SourceKey) {
  const item = await pickReference(ctx, sourceKey);
  if (item) await addReferenceNode(ctx, sourceKey, item);
}

export type { SourceKey };
